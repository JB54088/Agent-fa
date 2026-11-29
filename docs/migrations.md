# 数据库迁移说明

## 1. 目录与命令

| 位置 | 用途 |
| --- | --- |
| `backend/drizzle/*.sql` | 正式迁移，按 `backend/drizzle/meta/_journal.json` 的顺序执行 |
| `backend/drizzle/meta/_journal.json` | 迁移清单：**每个 `.sql` 都必须登记**，否则 `drizzle-kit migrate` 会静默跳过 |
| `backend/drizzle/manual/*.sql` | 历史上需要人工执行的脚本；需要自动执行的部分已合并进 `0018_schema_alignment.sql` |
| `backend/drizzle.config.ts` | drizzle-kit 配置（`schema` 指向 `backend/db/schema.ts`） |

```bash
npm run db:migrate     # 应用全部迁移（全新库和已有库都走这条）
npm run db:generate    # 改了 schema.ts 后生成新迁移
npm run db:baseline    # 已有库补迁移记录（见第 4 节）
```

## 2. 本次修复的迁移问题

1. **清单缺登记**：`0009`–`0016` 的 SQL 文件存在但没写进 `_journal.json`，`db:migrate` 会直接跳过它们。
   现在 `0000`–`0018` 全部登记，`idx` 连续，`tests/debug/repo-integrity.test.mjs` 的两条断言已通过。
2. **`0005` 在事务里新增枚举后立刻使用**：PostgreSQL 会报
   `unsafe use of new value "DISCOVERED" of enum type source_discovery_status`。
   修复方式：枚举值 `DISCOVERED` / `VERIFIED` 前移到 `0002` 建类型时一次性建好，`0005` 的 `ADD VALUE IF NOT EXISTS` 变成空操作。
3. **`0010` 依赖运行时才补的列**：索引用到 `organizations.monitoring_enabled`，但没有任何迁移建它。
   现在 `0010` 自己先 `ADD COLUMN IF NOT EXISTS monitoring_*`，全新库也能建索引。
4. **会员表 / 密码重置表只在 manual 里**：新环境跑完迁移仍缺 `activation_codes`、`membership_transactions`、`password_reset_codes`，
   运行时再靠 `ensure*` 代码补建。现在统一进 `0018_schema_alignment.sql`。
5. **来源池导入脚本用了不存在的列**：`import-source-pool.ts` 往 `data_sources.last_verified_at` 写值，该列在 schema 里并不存在
   （正确列是 `pool_last_verified_at`），导致 `npm run source-pool:import` 直接失败。已修正。
6. **`0019_verification_queue.sql`**：新增 `verification_tasks` 表，承载「信息复核」队列（每日复核产出任务，人工处理后才改动招聘信息）。

## 3. 全新数据库

```bash
export DATABASE_URL=postgres://user:pass@host:5432/dbname
npm run db:migrate
```

验证标准：迁移完成后 `backend/db/schema.ts` 里的 71 张表、全部列都存在（本次已用全新库实测：`71 tables / 0 missing columns`，
并跑通了 `npm run source-pool:import` 与 `npm run source-pool:export`）。

## 4. 已有数据库（升级注意）

drizzle 的 migrator 只比较“最新一条迁移记录的 `created_at`”与清单里的 `when`，不会逐条比对内容。
所以给已有库补登记迁移后，必须先补一条基线记录，否则 `db:migrate` 会从头重放历史 SQL 并报“对象已存在”。

```bash
# 只打印将要写入的记录
npm run db:baseline -- --dry-run

# 标记为“已应用到最新一条迁移”（写入 drizzle.__drizzle_migrations 一条记录）
npm run db:baseline

# 指定基线到某一条（例如只确认到 0017）
npm run db:baseline -- --through 0017_moderation_schema_repair
```

之后 `npm run db:migrate` 只会执行基线之后新增的迁移。

## 5. 仍然保留在 manual 里的脚本

| 文件 | 为什么不自动执行 |
| --- | --- |
| `manual/20261010_membership_legacy_trial_backfill.sql` | 依赖 psql 的 `\set` / `\if` 和人工确认的生效时间点，属于一次性数据回填，不是结构变更 |
