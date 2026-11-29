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
| `/api/admin/excel-import` | 数据导入 |
| `/api/admin/activation-codes`（含 `[codeId]`） | 激活码管理（开关控制） |
| `/api/cron/*`（4 个） | Worker 定时 + `CRON_SECRET` 手动触发 |

真正可收敛的候选（需前后端一起改，暂未动）：`initial-sync` 的 `batch/export/progress` 三个端点可并成一个带 `action` 参数的路由；
`source-directory` 的多 mode 与 `source-directory/actions` 可合成一个 actions 路由。

## 6. Phase 3 已完成（闭环与补完半成品）

1. **站点配置真正落库**：新增 `GET /api/site-config`（公开只读）与 `PUT /api/site-config`（需管理员），
   配置写入 `system_configs.brand_config`，同时兼容更新 `site_name` 键。前台在首屏后拉取数据库配置，
   浏览器不再持久化品牌草稿；运营后台「保存配置」会校验并落库，失败时给出错误提示而不是静默成功。
2. **信息复核接后端**：新增 `verification_tasks` 表（迁移 `0019`）与两个端点
   `POST /api/admin/verification/run`（扫描已发布招聘，产出 `DEADLINE_SOON` / `VERIFICATION_OVERDUE` / `LINK_INVALID` 三类任务，按「同一招聘 + 同一原因未关闭」去重）、
   `GET|PATCH /api/admin/verification/queue`（列出待处理任务，标记已核验 / 忽略）。
   复核只产出任务，不会自动覆盖已发布信息；前端「信息复核」面板改为读接口，KPI 与列表都来自数据库。
3. **重试策略接线**：`SafeSourceHttpClient` 不再用内联重试规则，改由 `nextRetryDecision()` 统一判断
   （超时 / 5xx 最多重试一次，安全类失败直接转人工复核），`tests/debug/repo-integrity` 的“零引用”断言已通过。
4. **顺带修好类型检查**：`tsconfig` 打开 `allowImportingTsExtensions`，消除仓库既有的 `.ts` 扩展名导入报错；
   `frontend` 类型错误从 76 条降到 65 条，且改动文件零错误。

实测记录：

| 场景 | 结果 |
| --- | --- |
| `GET /api/site-config`（保存前） | 返回代码默认品牌，`source: default` |
| `PUT /api/site-config`（管理员） | 200，写入 `system_configs`；再次 GET 返回数据库配置 |
| `PUT /api/site-config`（未登录） | 403 `admin_authentication_required` |
| `POST /api/admin/verification/run` | `scanned: 2`，按条件生成任务（回拨核验时间后生成 1 条 `VERIFICATION_OVERDUE`） |
| `GET /api/admin/verification/queue` | 返回任务明细（标题、单位、原因、官方页面状态、链接） |
| `PATCH` 标记已核验 | 200，队列清空 |

## 7. 后续待办（未做）

1. **任务中心**：等运营多人协作时再打开，届时补 SLA 与负责人分配。
2. **激活码管理开关**：`adminFeatures.membershipSales` 目前为 `false`，开始收费后再打开。
3. **端点收敛**：`initial-sync` 的 `batch/export/progress` 三合一、`source-directory` 与其 `actions` 合并（需前后端一起改）。

## 8. 「目标单位与官方入口」模块已下线

运营总览里那块 100 家「目标单位与官方入口」面板已移除（该流程已被「来源目录 + 采集任务 + 待审核」取代）。

| 处理 | 内容 |
| --- | --- |
| 已移除 | `TargetOrganizationDirectory` 组件、「执行 100 家官方核验」「下载逐家报告」入口 |
| 已删除接口 | `/api/admin/target-audit/report`（移除后零调用） |
| 已收敛 | `initial-sync/export` 去掉 `kind=target-100` 分支；`initial-sync/batch` 固定只跑常规监控批次（`scope` 参数不再接受 `target_100`） |
| 保留 | `backend/db/seeds/organizations.ts`（100 家）与 `data-sources.ts`：**来源目录同步仍以它们为基础数据**，删除会让来源目录失去 100 家央企/重点企业 |
| 保留 | 数据库里对应的 100 家机构与 138 条来源：面板移除不影响任何已发布数据 |
| 保留 | `initial-sync/progress` 对 `?scope=target_100` 的兼容映射（历史链接仍能返回正确 mode，无 UI 入口） |

> 注意：这份名单不是“可以随手删的数据”——它与来源目录共用。如果将来确实要放弃这 100 家，
> 需要同时改「来源目录同步」的种子来源，并清理 `organizations` / `data_sources` 关联记录。

## 10. 「大厂」口径

筛选里的「大厂」不再只看 `organizations.organization_type`（真实数据里这个字段经常是「招聘单位」或为空，
拼多多、小米这类会被漏掉），而是维护一份可读名单：[shared/big-tech.ts](../shared/big-tech.ts)。

- 名单按主题分组：互联网/内容/电商、硬件/终端、新能源/智能汽车、AI/芯片/安防、家电/制造，
  另外单独列了「法人主体别名」（如美团=三快、vivo=维沃、拼多多=寻梦、OPPO=欧珀），因为招聘数据里常只出现工商注册名。
- 后端在 `backend/lib/opportunities.ts` 的 `scopeCondition` 里把名单拼成 `ilike(name, %关键词%)` 条件；
  前端在 `matchesOpportunityScope` 里用同一个 `isBigTechCompany()` 判断，口径一致。
- 新增公司只需在名单里加关键词（中英文别名都写），前后端同时生效，不需要改 SQL。

实测：拼多多（organization_type=招聘单位）在「大厂」筛选下已能命中；
33 个样例（含小米/阿里/腾讯/华为/字节/美团/京东/网易/OPPO/vivo/比亚迪/宁德时代等品牌名与法人主体名）全部判定正确，
中国石油、国家电网、中国电科、人社局等不会误判。
