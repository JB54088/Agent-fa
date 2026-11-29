/**
 * 把已有数据库“基线化”到当前迁移清单，避免补登记迁移后 drizzle-kit 重复执行历史 SQL。
 *
 * 使用场景：
 *   1. 数据库是用 drizzle-kit 迁移出来的，但迁移清单后来补登记了历史文件；
 *   2. 数据库是手工/脚本建起来的（例如旧脚本逐条执行 SQL），从来没有 drizzle 的迁移记录。
 *
 * 用法：
 *   npm run db:baseline                 # 标记为“已应用到最新一条迁移”
 *   npm run db:baseline -- --through 0017_moderation_schema_repair
 *   npm run db:baseline -- --dry-run    # 只打印将要写入的记录
 *
 * drizzle 的 migrator 只比较“最新一条记录的 created_at”和 journal 里的 when，
 * 所以基线化就是写入一条 created_at = 目标迁移 when 的记录。
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Client } from "pg";

type JournalEntry = { idx: number; when: number; tag: string };

const MIGRATIONS_DIR = resolve(process.cwd(), "backend/drizzle");
const JOURNAL_PATH = resolve(MIGRATIONS_DIR, "meta/_journal.json");

function parseArgs(argv: string[]) {
  const dryRun = argv.includes("--dry-run");
  const throughIndex = argv.indexOf("--through");
  const through = throughIndex >= 0 ? argv[throughIndex + 1] : undefined;
  return { dryRun, through };
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required to baseline migrations.");

  const journal = JSON.parse(readFileSync(JOURNAL_PATH, "utf8")) as { entries: JournalEntry[] };
  const entries = [...journal.entries].sort((a, b) => a.idx - b.idx);
  const { dryRun, through } = parseArgs(process.argv.slice(2));
  const target = through ? entries.find((entry) => entry.tag === through) : entries[entries.length - 1];
  if (!target) throw new Error(`未在迁移清单中找到：${through}`);
  if (!through) {
    // 未指定 --through 时，要求迁移文件齐全，避免基线到一条缺文件的记录上。
    for (const entry of entries) {
      readFileSync(resolve(MIGRATIONS_DIR, `${entry.tag}.sql`));
    }
  }

  const sql = readFileSync(resolve(MIGRATIONS_DIR, `${target.tag}.sql`), "utf8");
  const hash = createHash("sha256").update(sql).digest("hex");

  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query("CREATE SCHEMA IF NOT EXISTS drizzle");
    await client.query(`
      CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (
        id SERIAL PRIMARY KEY,
        hash text NOT NULL,
        created_at bigint
      )
    `);
    const latest = await client.query("SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY created_at DESC LIMIT 1");
    const lastCreatedAt = latest.rows[0]?.created_at ? Number(latest.rows[0].created_at) : null;

    if (lastCreatedAt !== null && lastCreatedAt >= target.when) {
      console.log(JSON.stringify({ ok: true, action: "no-op", reason: "数据库迁移记录已不早于目标迁移", lastCreatedAt, target: target.tag, when: target.when }, null, 2));
      return;
    }

    if (dryRun) {
      console.log(JSON.stringify({ ok: true, action: "dry-run", wouldInsert: { hash, created_at: target.when, tag: target.tag } }, null, 2));
      return;
    }

    await client.query("INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)", [hash, target.when]);
    console.log(JSON.stringify({ ok: true, action: "baselined", tag: target.tag, when: target.when, hash }, null, 2));
  } finally {
    await client.end();
  }
}

await main();
