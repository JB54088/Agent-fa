# 上线前检查清单

本文件记录「上线前评审」的结论：哪些问题已经修掉、哪些还需要上线前处理。

## 一、本轮已修复

| 项 | 问题 | 修复方式 | 验证 |
| --- | --- | --- | --- |
| 1 | 数据库未配置时接口返回 500，「服务未连接 → 503」分支是死代码 | `getDatabaseUrl()` 的错误信息改为 `database not configured: ...`，命中路由里 `includes("not configured")` 判定 | `tests/debug/db-boundary` 2 条用例转绿 |
| 2 | SSRF 防护有洞：不拦 IPv4-mapped IPv6 与 `0.0.0.0`，还误封 `fc/fd/fe80` 开头的公网域名 | 重写 `isPrivateIp`：IPv4 段位判定 + IPv6 字面量判定（ULA/链路本地/IPv4-mapped 两种写法），域名只在带冒号时按 IPv6 处理 | `tests/debug/core-boundaries` 相关 3 条用例转绿 |
| 3 | 下架/永久删除原因前后端不一致（前端 7 项 vs 后端 11 项），且没使用接口下发的清单 | 前端常量与后端对齐为 11 项；`PublishedCenter` 改为优先使用 `offlineReasons` / `permanentDeleteReasons`；「用户纠错」复用同一份清单 | `tests/debug/changed-surface` 契约用例转绿；接口实测返回 11 项 |
| 4 | 下架/删除弹窗与发布表格操作列样式丢失（按钮掉出可视区） | 补回 `.modal-backdrop` / `.modal-close` / `.small-modal` / `.login-modal` / `.external-icon` 与发布表格操作列吸顶规则（移动端取消吸顶） | `tests/debug/changed-surface` CSS 用例转绿 |
| 5 | `parseDateFromText` 会产出「2月30日」这类不存在的日期 | 增加日历校验，非法日期返回 `null` | `tests/debug/core-boundaries` 日期用例转绿 |
| 6 | 没有类型检查：63 个 TS 错误、build 不做类型校验 | 统一 `SqlClient` 类型（`NeonQueryFunction<false, false>`）、补自引用外键类型、修 BufferSource/种子类型等；新增 `npm run typecheck`，并加入 `npm test` 链路 | 前端与后端两个 tsconfig 均 **0 error** |
| 7 | 双锁文件（package-lock + pnpm-lock），CI 用 npm、开发用 pnpm | 统一到 pnpm：删除 `package-lock.json`、`pnpm-workspace.yaml` 放行必要的构建脚本、工作流改用 pnpm | `pnpm install --frozen-lockfile` 退出码 **0**（不再报 `ERR_PNPM_IGNORED_BUILDS`） |
| 8 | 迁移种子仍是旧品牌名 | 新增 `0020_brand_config_seed.sql`：仅在仍是旧默认值时纠正 `site_name`，并按需补齐 `brand_config`（不覆盖管理员改过的值） | 迁移应用成功，`system_configs` 中 `brand_config` / `site_name` 均为「校招路标」 |
| 9 | 没有 CI | 新增 `.github/workflows/ci.yml`：install → lint → typecheck → build+单测 → 契约测试 | 本地以 pnpm 依次跑通 |
| 10 | 构建产物被 ESLint 当源码扫描，产生大量假错误 | `frontend/eslint.config.mjs` 忽略 `dist/`、`.vinext/`、`.wrangler/`；React Compiler 的性能类规则降级为 warning | `pnpm run lint` **0 error / 24 warning** |

### 验证汇总

```
pnpm run typecheck   # 0 error（frontend + backend 两个 tsconfig）
pnpm run lint        # 0 error, 24 warning
pnpm run test        # build + typecheck + 61 个单测 全通过
pnpm run test:debug  # 44 个契约/缺陷用例 全通过
```

> `tests/debug` 里的 44 条断言原本有 13 条失败（都是真实缺陷报告），现在 **44/44 通过**。

## 一之二、并发与安全加固（本轮）

| 项 | 问题 | 修复方式 | 验证 |
| --- | --- | --- | --- |
| C1 | 多实例部署时定时任务可能并发重跑 | 新增 `job_locks` 表（迁移 `0021`）+ `backend/lib/jobs/lock.ts` 租约锁；4 个 cron 端点全部包了锁，抢不到锁返回 **409 job_already_running**。用租约表而不是 `pg_advisory_lock`，因为 Neon HTTP 每次查询是独立会话 | 手工造锁后调 cron 返回 409，清理后锁表为空 |
| S1 | `GET /api/admin/bootstrap` 有写库副作用（会被缓存/预取重放） | GET 改只读，只返回 `isAdmin` / `needsLegacyMapping`；补映射改由 POST 幂等执行，前端发现缺映射时静默调用一次 | GET 实测返回 `needsLegacyMapping:false`，不再写库 |
| S2 | 缺少安全响应头 | `frontend/next.config.ts` 增加 `headers()`：`X-Content-Type-Options`、`Referrer-Policy`、`X-Frame-Options`、`Permissions-Policy`、`Cross-Origin-Opener-Policy`、`HSTS` | `curl -D -` 实测 6 个头全部生效 |
| S3 | `CRON_SECRET` 用 `!==` 比较（非常量时间） | 新增 `backend/lib/auth/bearer.ts`：SHA-256 摘要后逐字节异或比较；4 个 cron 端点改用 | 无 token / 错 token 均返回 401 |
| S7 | 依赖漏洞未纳入检查 | `pnpm audit --prod` 接入 CI；**37 个漏洞（5 critical / 13 high）→ 0** | `next` 16.2.6→16.4.6、`fflate` 0.7.4→0.7.5、`ws`/`source-map-js`/`ip-address` 用 `pnpm-workspace.yaml` 的 `overrides` 钉到修复版本；audit 全绿 |
| C5 | 注册无限流 | 复用登录的限流窗口（按 IP + 手机号），提前到参数校验之前，超限返回 **429** + `Retry-After` | 连续 11 次注册请求，第 11 次返回 429 |

> 说明：登录与注册共用同一个按 IP 的 60 秒窗口，密集注册会短暂影响同 IP 的登录，这是刻意的反滥用取舍。

## 二、上线前仍需处理

| 优先级 | 事项 | 说明 |
| --- | --- | --- |
| P0 | **确定部署目标并补部署配置** | 仓库里没有 `wrangler.toml`、没有 deploy 脚本、没有部署文档；`frontend/.openai/hosting.json` 只有一个 hosting project id（d1/r2 为空）。需要先定平台（Cloudflare Workers / 自建 Node + Neon / 其它），再补部署脚本与密钥注入方式 |
| P0 | **定时任务没有调度** | worker 的 `scheduled` 只触发增量同步；`recruitment-deadline-reminders`（截止提醒）、`initial-sync`、`agent-fa-sync` 三个 cron 端点没有任何触发器，需接 Cloudflare Cron Triggers 或外部调度 |
| P1 | **生产密钥治理** | `AUTH_SESSION_SECRET`、`ACTIVATION_CODE_ENCRYPTION_KEY`、`CRON_SECRET`、`INITIAL_SYNC_SECRET` 必须注入并把 `ADMIN_INITIAL_PASSWORD_1` 从生产环境移除；需要密钥轮换说明 |
| P1 | **采集限流与缓存仍是单实例内存态** | `HostRateLimiter`、`clearPublishedProjectsCache` 都只作用于当前进程；多实例部署前需要换成 PG 表或共享 KV |
| P1 | **同步/导入批次未整体事务化** | `source-directory` 同步与 `source-pool:import` 是「查存在→插入」多步，Neon 每条语句独立请求；并发下靠 stable UUID + `ON CONFLICT` 兜底，建议整批包进 `sql.transaction()` |
| P1 | **会话无撤销** | 改密/改角色后旧 Cookie 仍然有效到过期；建议加 session 版本号或短 TTL + 刷新 |
| P2 | **真实数据** | 正式招聘目前只有 2 条样例；来源目录 146 条全部「待人工核验」。上线前需要跑通「来源目录 → 采集 → 审核发布」并完成一批真实核验 |
| P2 | **上传防护** | `excel-import` 仅前端限制大小；服务端应限制体积/行数、防解压炸弹并做字段校验（当前 admin-only） |
| P2 | **CSP 未启用** | RSC 内联脚本需要 nonce 方案，等确定部署域名后按环境开启 |
| P3 | **可观测性** | 只有 `console.info` 日志，没有监控/告警/结构化日志；`/api/health` 已就绪但未接入探活与告警 |
| P3 | **Lint 警告与 React Compiler 提示** | 24 条 warning（多为同步 setState、render 期非纯函数、`<img>` 建议），不影响运行，建议后续重构时逐条消除 |

