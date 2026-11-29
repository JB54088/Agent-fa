import type { SqlClient } from "../../db/index.ts";

/** 定时任务互斥锁：用数据库租约实现，适配 serverless（每次查询都是独立连接，不能用 pg_advisory_lock）。 */

/** 抢锁：表里没有该 key 就插入；已有但租约过期则抢占；否则拿不到锁。 */
export async function acquireJobLock(
  sql: SqlClient,
  key: string,
  ttlSeconds = 900,
): Promise<{ key: string; holder: string; release: () => Promise<void> } | null> {
  const holder = crypto.randomUUID();
  const rows = await sql`
    INSERT INTO job_locks (key, holder, acquired_at, expires_at, updated_at)
    VALUES (${key}, ${holder}, now(), now() + make_interval(secs => ${ttlSeconds}), now())
    ON CONFLICT (key) DO UPDATE
      SET holder = EXCLUDED.holder,
          acquired_at = EXCLUDED.acquired_at,
          expires_at = EXCLUDED.expires_at,
          updated_at = now()
      WHERE job_locks.expires_at < now()
    RETURNING holder::text AS holder
  `;
  const current = rows[0]?.holder;
  if (!current || current !== holder) return null;
  return {
    key,
    holder,
    release: async () => {
      await sql`DELETE FROM job_locks WHERE key = ${key} AND holder = ${holder}`;
    },
  };
}

/** 包一层：拿到锁才执行，执行完释放；拿不到锁返回 null（调用方回 409）。 */
export async function runWithJobLock<T>(
  sql: SqlClient,
  key: string,
  task: () => Promise<T>,
  ttlSeconds = 900,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  const lock = await acquireJobLock(sql, key, ttlSeconds);
  if (!lock) return { acquired: false };
  try {
    return { acquired: true, value: await task() };
  } finally {
    await lock.release().catch(() => undefined);
  }
}
