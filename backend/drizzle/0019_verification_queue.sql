-- 信息复核队列：每日复核产出任务，人工处理后才更新招聘信息。
CREATE TABLE IF NOT EXISTS verification_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  opportunity_id uuid NOT NULL REFERENCES opportunities(id),
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'open',
  priority text NOT NULL DEFAULT 'medium',
  batch text,
  due_at timestamptz,
  note text,
  resolved_at timestamptz,
  resolved_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CONSTRAINT verification_tasks_status_check CHECK (status IN ('open', 'in_progress', 'resolved', 'dismissed')),
  CONSTRAINT verification_tasks_reason_check CHECK (reason IN ('DEADLINE_SOON', 'VERIFICATION_OVERDUE', 'LINK_INVALID'))
);

CREATE INDEX IF NOT EXISTS verification_tasks_status_idx
  ON verification_tasks (status, due_at);
CREATE INDEX IF NOT EXISTS verification_tasks_opportunity_idx
  ON verification_tasks (opportunity_id, status);
