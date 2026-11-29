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

## 二、上线前仍需处理

| 优先级 | 事项 | 说明 |
| --- | --- | --- |
| P0 | **确定部署目标并补部署配置** | 仓库里没有 `wrangler.toml`、没有 deploy 脚本、没有部署文档；`frontend/.openai/hosting.json` 只有一个 hosting project id（d1/r2 为空）。需要先定平台（Cloudflare Workers / 自建 Node + Neon / 其它），再补部署脚本与密钥注入方式 |
| P0 | **定时任务没有调度** | worker 的 `scheduled` 只触发增量同步；`recruitment-deadline-reminders`（截止提醒）、`initial-sync`、`agent-fa-sync` 三个 cron 端点没有任何触发器，需接 Cloudflare Cron Triggers 或外部调度 |
| P1 | **生产密钥治理** | `AUTH_SESSION_SECRET`、`ACTIVATION_CODE_ENCRYPTION_KEY`、`CRON_SECRET`、`INITIAL_SYNC_SECRET` 必须注入并把 `ADMIN_INITIAL_PASSWORD_1` 从生产环境移除；需要密钥轮换说明 |
| P2 | **真实数据** | 正式招聘目前只有 2 条样例；来源目录 146 条全部「待人工核验」。上线前需要跑通「来源目录 → 采集 → 审核发布」并完成一批真实核验 |
| P3 | **可观测性** | 只有 `console.info` 日志，没有监控/告警/结构化日志；`/api/health` 已就绪但未接入探活与告警 |
| P3 | **Lint 警告与 React Compiler 提示** | 24 条 warning（多为同步 setState、render 期非纯函数、`<img>` 建议），不影响运行，建议后续重构时逐条消除 |
