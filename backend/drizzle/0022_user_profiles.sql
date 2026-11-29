-- 求职资料持久化补齐：沿用已存在的 user_profiles（0000 建表、0003 加专业选择字段），
-- 只补「称呼」与「地区偏好」两列。
--
-- 注意：regions 用 jsonb 而不是 text[]。本项目的数据库访问走 Neon HTTP 驱动（自建部署时经本地桥接），
-- text[] 在该驱动下读回会变成空数组，jsonb 与 preference_types 一致、读写都正常。

ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS display_name text;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'user_profiles' AND column_name = 'regions' AND data_type = 'ARRAY'
  ) THEN
    ALTER TABLE user_profiles DROP COLUMN regions;
  END IF;
END $$;

ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS regions jsonb NOT NULL DEFAULT '[]'::jsonb;
