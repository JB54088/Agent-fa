# 运营后台结构与调整说明

本文记录运营后台（`frontend/app/admin-console.tsx`）的导航结构、本次调整做了哪些合并，以及后续待办。

## 1. 调整后的导航

原来有 14 个功能面：9 个平铺 tab + 5 个只能从总览点进去的隐藏页。现在收敛成 5 个分组、8 个入口：

```text
运营总览                    看板：待审核 / 待核验 / 失败来源 / 即将截止

内容工作台
├─ 待审核                   原始采集 → 待审核 → 正式招聘
├─ 正式招聘                 发布/下架管理；右上分段可切「再核验」
└─ 用户纠错                 用户提交的纠错与处理留痕

来源与采集
├─ 来源目录                 分段：全部来源 / 待人工核验 / 访问失败
└─ 采集任务                 分段：采集中心 / 全国覆盖（含增量同步、监控母表导入）

数据导入                    Excel/CSV 导入（模板下载、预览、校验后入 raw → staging）

系统与会员
├─ 站点配置                 品牌信息（当前仍是浏览器本地草稿，见待办）
└─ 激活码管理              受功能开关控制，默认隐藏
```

## 2. 旧的入口去哪了

| 旧入口 | 现在的位置 |
| --- | --- |
| 待人工核验（独立 tab） | 「来源目录」→ 分段「待人工核验」（等价于 `NEEDS_REVIEW` 筛选） |
| 失败来源 | 「来源目录」→ 分段「访问失败」 |
| 信息复核 | 「正式招聘」→ 分段「再核验」 |
| 全国覆盖（隐藏页） | 「采集任务」→ 分段「全国覆盖」 |
| 任务中心 | 默认隐藏，见功能开关 |
| 招聘采集（隐藏页） | 「采集任务」→ 分段「采集中心」 |
| 来源管理 / 运营总览（隐藏页） | 成为正式导航项「来源目录」「运营总览」 |

旧 id 仍然兼容：`goToTab()` 会把 `pending-sources`、`failures`、`verifications`、`coverage`、`tasks` 映射到新位置，历史链接和内部跳转不会失效。

## 3. 功能开关

`frontend/app/admin-console.tsx` 顶部：

```ts
const adminFeatures = {
  membershipSales: false, // 开始收费后打开，恢复「激活码管理」
  taskCenter: false,      // 多人协作运营后再打开
};
```

关掉的功能只是隐藏入口，组件代码都还在，改回 `true` 即可恢复。

## 4. Phase 2 已完成（后端收敛与数据层）

1. **迁移清单补全**：`0009`–`0016` 已登记进 `_journal.json`，`idx` 连续；`drizzle-kit migrate` 不再静默跳过。
2. **全新库可一次迁移到位**：修复 `0005` 事务内新增枚举值报错、`0010` 依赖运行时补列的问题；新增 `0018_schema_alignment.sql`
   把会员表、密码重置表和 manual 里的结构核对合并成可重复执行的迁移。全新库实测 `71 tables / 0 missing columns`。
3. **来源池导入修好**：`import-source-pool.ts` 之前写不存在的 `data_sources.last_verified_at` 列，已改为 `pool_last_verified_at`；
   在全新库上实测导入 138 家机构 / 141 条来源，并验证重复执行只更新不重复插入。
4. **脚本统一走 `createNeonClient()`**：10 个脚本不再各自 `neon()`，`NEON_LOCAL_ENDPOINT`（本地 PostgreSQL 桥接）对所有脚本生效，
   本地开发不用再包一层 wrapper。
5. **已有库升级路径**：新增 `npm run db:baseline`，为没有 drizzle 迁移记录的库补基线，避免 `db:migrate` 重放历史 SQL。详见 `docs/migrations.md`。
6. **`.env.example` 补全**：补上代码实际读取但未记录的 `COOKIE_SECURE`、`PLAYWRIGHT_MODULE`。
7. **修复「来源目录同步」报错**：`POST /api/admin/source-directory` 把两种不同字段名的组织种子
   （`name` / `organizationName`）放进同一个插入循环，导致 `organizations.name` 收到 `undefined`、
   触发 `null value in column "name"` 而整批失败。修复后实测同步成功：253 家机构、146 条登记来源。

## 5. 端点现状与收敛建议

前端 14 个入口共调用 20 个 admin/cron 端点，**没有零调用的死端点**，所以本次没有删除任何路由，避免误伤定时任务与外部调用方。
目前的耦合关系：

| 端点 | 调用入口 |
| --- | --- |
| `/api/admin/bootstrap` | 后台权限探测与首位管理员初始化 |
| `/api/admin/collection-review` | 待审核工作台 |
| `/api/admin/opportunities` | 正式招聘（发布/下架） |
| `/api/admin/corrections` | 用户纠错 |
| `/api/admin/source-directory`（GET/POST 多 mode） | 来源目录、总览、失败来源 |
| `/api/admin/source-directory/actions` | 来源核验、设置官方 URL、同步 |
| `/api/admin/initial-sync` `/batch` `/export` `/progress` | 采集任务·全国覆盖 |
| `/api/admin/incremental-sync` | 采集任务（每日增量） |
| `/api/admin/monitoring-import` | 采集任务（监控母表 DOCX） |
| `/api/admin/target-audit/report` | 总览的目标单位核验 |
| `/api/admin/excel-import` | 数据导入 |
| `/api/admin/activation-codes`（含 `[codeId]`） | 激活码管理（开关控制） |
| `/api/cron/*`（4 个） | Worker 定时 + `CRON_SECRET` 手动触发 |

真正可收敛的候选（需前后端一起改，暂未动）：`initial-sync` 的 `batch/export/progress` 三个端点可并成一个带 `action` 参数的路由；
`source-directory` 的多 mode 与 `source-directory/actions` 可合成一个 actions 路由。

## 6. 后续待办（未做）

1. **站点配置真正持久化**：目前只写浏览器 `localStorage`，换设备/清缓存即丢；应写入 `system_configs` 并提供读取接口。
2. **信息复核接后端**：现在「运行每日复核」只弹提示，未真正触发任务；需要产出复核队列并落库。
3. **重试策略未接线**：`backend/lib/collection/retry-policy.ts` 没有任何生产代码引用（`tests/debug/repo-integrity` 仍报此缺陷），
   要么让 `SafeSourceHttpClient` 使用它，要么删掉这个模块并同步文档。
4. **任务中心**：等运营多人协作时再打开，届时补 SLA 与负责人分配。
