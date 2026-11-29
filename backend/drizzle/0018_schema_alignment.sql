-- 结构对齐：保证全新数据库只跑 drizzle-kit migrate 就能得到代码期望的结构。
--
-- 背景：下列对象此前散落在 drizzle/manual/ 下，需要人工执行（甚至被标注“不要用 drizzle-kit 跑”），
-- 结果新环境跑完迁移仍缺会员表 / 密码重置表，运行时代码还靠 ALTER TABLE 兜底补列。
-- 这里把它们合并成一条可重复执行的迁移（全部 IF NOT EXISTS），运行时的 ensure* 语句变成无害空操作。
--
-- 数据类脚本（20261010_membership_legacy_trial_backfill.sql）依赖 psql 变量和人工确认时间点，不在此列。

-- ============ 1. 结构核对（原 manual/20260911_schema_reconciliation.sql） ============
-- Controlled schema reconciliation for the production schema audit completed
-- on 2026-09-11.  This is intentionally separate from the historical
-- 0009-0017 migrations and must be executed only after a tested branch clone.
-- It contains no data changes, drops, resets, or truncation.
-- 0009: the columns were already present; only these two indexes were absent.
CREATE INDEX IF NOT EXISTS data_sources_incremental_sync_idx
  ON data_sources (incremental_sync_enabled, next_check_at);
CREATE INDEX IF NOT EXISTS admin_tasks_raw_source_item_idx
  ON admin_tasks (raw_source_item_id);

-- 0011: the columns were already present; only these two indexes were absent.
CREATE INDEX IF NOT EXISTS data_sources_recruitment_link_status_idx
  ON data_sources (recruitment_link_status);
CREATE INDEX IF NOT EXISTS opportunities_display_type_idx
  ON opportunities (display_type);

-- 0013: only the four missing organization pool columns.
ALTER TABLE organizations
  ADD COLUMN IF NOT EXISTS pool_aliases jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS pool_subcategory text,
  ADD COLUMN IF NOT EXISTS pool_organization_fingerprint text,
  ADD COLUMN IF NOT EXISTS pool_discovery_query text;

-- 0013: only the four missing data-source pool columns.
ALTER TABLE data_sources
  ADD COLUMN IF NOT EXISTS pool_subcategory text,
  ADD COLUMN IF NOT EXISTS pool_career_url text,
  ADD COLUMN IF NOT EXISTS pool_verification_interval_days integer NOT NULL DEFAULT 30,
  ADD COLUMN IF NOT EXISTS pool_discovery_query text;

-- 0013: missing pool indexes from the audited production schema.
CREATE UNIQUE INDEX IF NOT EXISTS organizations_pool_fingerprint_uidx
  ON organizations (pool_organization_fingerprint)
  WHERE pool_organization_fingerprint IS NOT NULL;
CREATE INDEX IF NOT EXISTS organizations_pool_category_idx
  ON organizations (pool_category);
CREATE UNIQUE INDEX IF NOT EXISTS data_sources_pool_fingerprint_uidx
  ON data_sources (pool_source_fingerprint)
  WHERE pool_source_fingerprint IS NOT NULL;
CREATE INDEX IF NOT EXISTS data_sources_pool_category_idx
  ON data_sources (pool_category);
CREATE INDEX IF NOT EXISTS data_sources_pool_normalized_url_idx
  ON data_sources (pool_normalized_url);

-- 0013: source-pool tables.  All dependencies are existing public tables and
-- columns; the foreign keys are defined here as part of table creation.
CREATE TABLE IF NOT EXISTS discovery_queue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  normalized_name text NOT NULL,
  organization_fingerprint text,
  possible_category text,
  subcategory text,
  parent_organization_id uuid REFERENCES organizations(id),
  parent_organization_name text,
  province text,
  city text,
  discovered_from text NOT NULL,
  discovered_from_url text,
  candidate_url text,
  candidate_normalized_url text,
  queue_fingerprint text NOT NULL,
  discovered_at timestamptz NOT NULL DEFAULT now(),
  priority integer NOT NULL DEFAULT 50,
  status text NOT NULL DEFAULT 'pending',
  retry_count integer NOT NULL DEFAULT 0,
  last_attempt_at timestamptz,
  next_attempt_at timestamptz,
  last_error text,
  verified_organization_id uuid REFERENCES organizations(id),
  verified_source_id uuid REFERENCES data_sources(id),
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS discovery_queue_fingerprint_uidx
  ON discovery_queue (queue_fingerprint);
CREATE INDEX IF NOT EXISTS discovery_queue_status_priority_idx
  ON discovery_queue (status, priority);
CREATE INDEX IF NOT EXISTS discovery_queue_category_region_idx
  ON discovery_queue (possible_category, province);
CREATE INDEX IF NOT EXISTS discovery_queue_next_attempt_idx
  ON discovery_queue (next_attempt_at);

CREATE TABLE IF NOT EXISTS discovery_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trigger_type text NOT NULL DEFAULT 'scheduled',
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  status text NOT NULL DEFAULT 'running',
  max_new_candidates integer NOT NULL DEFAULT 200,
  max_verifications integer NOT NULL DEFAULT 100,
  max_browser_pages integer NOT NULL DEFAULT 100,
  candidates_found integer NOT NULL DEFAULT 0,
  queue_added integer NOT NULL DEFAULT 0,
  verified_sources integer NOT NULL DEFAULT 0,
  new_sources integer NOT NULL DEFAULT 0,
  failed_count integer NOT NULL DEFAULT 0,
  report_path text,
  error_message text,
  details jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS discovery_runs_started_idx
  ON discovery_runs (started_at);
CREATE INDEX IF NOT EXISTS discovery_runs_status_idx
  ON discovery_runs (status);

CREATE TABLE IF NOT EXISTS discovery_queries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  query text NOT NULL,
  category text NOT NULL,
  province text NOT NULL DEFAULT '',
  strategy text NOT NULL,
  priority integer NOT NULL DEFAULT 50,
  last_run_at timestamptz,
  result_count integer NOT NULL DEFAULT 0,
  new_source_count integer NOT NULL DEFAULT 0,
  zero_result_streak integer NOT NULL DEFAULT 0,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CONSTRAINT discovery_queries_query_scope_key UNIQUE (query, category, province)
);
CREATE INDEX IF NOT EXISTS discovery_queries_priority_idx
  ON discovery_queries (priority, last_run_at);

CREATE TABLE IF NOT EXISTS organization_relations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_organization_id uuid NOT NULL REFERENCES organizations(id),
  child_organization_id uuid NOT NULL REFERENCES organizations(id),
  relation_type text NOT NULL,
  source_url text,
  discovered_at timestamptz NOT NULL DEFAULT now(),
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CONSTRAINT organization_relations_edge_key UNIQUE (parent_organization_id, child_organization_id, relation_type)
);
CREATE INDEX IF NOT EXISTS organization_relations_parent_idx
  ON organization_relations (parent_organization_id);
CREATE INDEX IF NOT EXISTS organization_relations_child_idx
  ON organization_relations (child_organization_id);

-- 0014/0017: the moderation columns/table/indexes already exist; this one
-- publication-status index was the only audited gap.
CREATE INDEX IF NOT EXISTS opportunities_publication_status_idx
  ON opportunities (publication_status);

-- ============ 2. 会员与激活码表（原 manual/20261010_membership_schema.sql） ============
-- Membership schema additions reviewed against the read-only production schema:
-- neondb.public; users/admin_users/admin_audit_logs exist, while the two
-- membership tables do not. Do not apply automatically or through drizzle-kit.
-- If either membership table exists when this is reviewed for execution, stop
-- and audit its actual columns/constraints before proceeding.




ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS trial_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS trial_ends_at timestamptz,
  ADD COLUMN IF NOT EXISTS membership_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS membership_ends_at timestamptz,
  ADD COLUMN IF NOT EXISTS membership_plan text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.users'::regclass
      AND conname = 'users_membership_plan_check'
  ) THEN
    ALTER TABLE public.users
      ADD CONSTRAINT users_membership_plan_check
      CHECK (membership_plan IS NULL OR membership_plan IN ('monthly', 'quarterly', 'yearly'));
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.activation_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code_hash text NOT NULL,
  code_ciphertext text NOT NULL,
  plan text NOT NULL,
  duration_days integer NOT NULL,
  status text NOT NULL DEFAULT 'unused',
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  activated_at timestamptz,
  activated_by_user_id uuid,
  disabled_at timestamptz,
  disabled_by uuid,
  note text,
  CONSTRAINT activation_codes_created_by_users_fk
    FOREIGN KEY (created_by) REFERENCES public.users(id),
  CONSTRAINT activation_codes_activated_by_users_fk
    FOREIGN KEY (activated_by_user_id) REFERENCES public.users(id),
  CONSTRAINT activation_codes_disabled_by_users_fk
    FOREIGN KEY (disabled_by) REFERENCES public.users(id),
  CONSTRAINT activation_codes_plan_check
    CHECK (plan IN ('monthly', 'quarterly', 'yearly')),
  CONSTRAINT activation_codes_duration_check
    CHECK (duration_days IN (30, 90, 365)),
  CONSTRAINT activation_codes_plan_duration_check
    CHECK (
      (plan = 'monthly' AND duration_days = 30)
      OR (plan = 'quarterly' AND duration_days = 90)
      OR (plan = 'yearly' AND duration_days = 365)
    ),
  CONSTRAINT activation_codes_status_check
    CHECK (status IN ('unused', 'used', 'disabled')),
  CONSTRAINT activation_codes_state_check
    CHECK (
      (status = 'unused' AND activated_at IS NULL AND activated_by_user_id IS NULL AND disabled_at IS NULL AND disabled_by IS NULL)
      OR (status = 'used' AND activated_at IS NOT NULL AND activated_by_user_id IS NOT NULL AND disabled_at IS NULL AND disabled_by IS NULL)
      OR (status = 'disabled' AND activated_at IS NULL AND activated_by_user_id IS NULL AND disabled_at IS NOT NULL AND disabled_by IS NOT NULL)
    )
);

CREATE TABLE IF NOT EXISTS public.membership_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  activation_code_id uuid NOT NULL,
  plan text NOT NULL,
  duration_days integer NOT NULL,
  previous_end_at timestamptz,
  new_end_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT membership_transactions_user_users_fk
    FOREIGN KEY (user_id) REFERENCES public.users(id),
  CONSTRAINT membership_transactions_code_fk
    FOREIGN KEY (activation_code_id) REFERENCES public.activation_codes(id),
  CONSTRAINT membership_transactions_plan_duration_check
    CHECK (
      (plan = 'monthly' AND duration_days = 30)
      OR (plan = 'quarterly' AND duration_days = 90)
      OR (plan = 'yearly' AND duration_days = 365)
    ),
  CONSTRAINT membership_transactions_end_after_previous_check
    CHECK (previous_end_at IS NULL OR new_end_at > previous_end_at)
);

-- code_hash's unique index is the redemption lookup and duplicate-code guard.
CREATE UNIQUE INDEX IF NOT EXISTS activation_codes_code_hash_uidx
  ON public.activation_codes (code_hash);
CREATE INDEX IF NOT EXISTS activation_codes_status_created_idx
  ON public.activation_codes (status, created_at DESC);
CREATE INDEX IF NOT EXISTS activation_codes_plan_status_idx
  ON public.activation_codes (plan, status);
CREATE INDEX IF NOT EXISTS activation_codes_activated_by_idx
  ON public.activation_codes (activated_by_user_id);
CREATE UNIQUE INDEX IF NOT EXISTS membership_transactions_activation_code_uidx
  ON public.membership_transactions (activation_code_id);
CREATE INDEX IF NOT EXISTS membership_transactions_user_created_idx
  ON public.membership_transactions (user_id, created_at DESC);

-- ============ 3. 密码重置验证码表（原 manual/20261012_password_reset_codes.sql） ============
-- Stores only a keyed HMAC of each code; the SMS code itself is never persisted.
-- Apply manually after reviewing the target database. Do not run drizzle-kit migrate.

CREATE TABLE IF NOT EXISTS public.password_reset_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone text NOT NULL,
  code_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT password_reset_codes_attempts_check CHECK (attempts BETWEEN 0 AND 5)
);

CREATE INDEX IF NOT EXISTS password_reset_codes_phone_created_idx
  ON public.password_reset_codes (phone, created_at DESC);
