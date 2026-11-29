-- 定时任务互斥锁（租约式）：防止多实例部署时同一任务并发重跑。
-- 用租约表而不是 pg_advisory_lock，是因为 Neon HTTP 驱动每次查询都是独立会话，会话级锁无法跨语句持有。

CREATE TABLE IF NOT EXISTS job_locks (
  key text PRIMARY KEY,
  holder text NOT NULL,
  acquired_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS job_locks_expires_idx ON job_locks (expires_at);
