-- 站点品牌种子：把 0000 迁移里种下的旧名「校招雷达」统一成「校招路标」，并补上 brand_config 行。
-- 只在仍是旧默认值时纠正，不覆盖管理员在后台改过的品牌配置。

UPDATE system_configs
SET value = '"校招路标"'::jsonb, updated_at = now()
WHERE key = 'site_name' AND value = '"校招雷达"'::jsonb;

INSERT INTO system_configs (key, value, description, created_at, updated_at)
VALUES ('site_name', '"校招路标"'::jsonb, '前台产品名称', now(), now())
ON CONFLICT (key) DO NOTHING;

INSERT INTO system_configs (key, value, description, created_at, updated_at)
VALUES (
  'brand_config',
  '{
    "name": "校招路标",
    "logoText": "⌁",
    "edition": "2027届",
    "homeTitle": "不错过每一次重要机会",
    "homeSubtitle": "统一整理大厂校招、央国企招聘、国考、省考、事业单位和军队文职信息，帮你及时发现并管理关键报名时间。",
    "marketingCopy": "面向应届毕业生的一站式招聘、考公、考编与军队文职机会日历和提醒工具。",
    "disclaimer": "本平台仅整理公开招聘信息，招聘时间、专业要求及报名资格可能发生变化，请在报名前再次核对招聘单位官方网站。",
    "cutoffDays": 7
  }'::jsonb,
  '前台站点品牌配置',
  now(),
  now()
)
ON CONFLICT (key) DO NOTHING;
