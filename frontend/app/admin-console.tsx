"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { formatDate, siteConfig, statusLabel, type BrandConfig, type Project } from "../../shared/data";
import { dataSourcesSeed } from "../../backend/db/seeds/data-sources";
import { organizationsSeed } from "../../backend/db/seeds/organizations";
import { nationalSourceDirectory, nationalSourceDirectorySummary } from "../../backend/db/seeds/national-source-directory";
import { parseExcelUpload } from "../../backend/lib/excel-file-parser";
import { normalizeExcelImportRow, type ExcelImportInputRow } from "../../backend/lib/excel-import";
import { getReviewErrorMessage } from "../../backend/lib/review-errors";
import { MEMBERSHIP_PLANS, type MembershipPlanKey } from "../../backend/lib/membership/plans";

type AdminTab = "overview" | "coverage" | "sources" | "pending-sources" | "collection" | "published" | "failures" | "review" | "imports" | "verifications" | "tasks" | "corrections" | "activation-codes" | "settings";
type SourceStatus = "运行中" | "待检查" | "已暂停";
type RawStatus = "待审核" | "审核中" | "已转正式" | "已驳回" | "暂不处理";
type TaskStatus = "待处理" | "已认领" | "处理中" | "已完成";
type InitialSyncProgress = {
  total: number;
  completed: number;
  currentRecruitment: number;
  officialSourceFound: number;
  noCurrentRecruitment: number;
  upcoming: number;
  accessFailed: number;
  sourceNotFound: number;
  needsReview: number;
  notChecked: number;
};

type SourceRecord = {
  id: string;
  name: string;
  company: string;
  type: string;
  level: "A级" | "B级" | "C级" | "D级";
  method: string;
  frequency: string;
  lastChecked: string;
  lastSuccess: string;
  fingerprint: string;
  status: SourceStatus;
  review: boolean;
  note: string;
};

type RawItem = {
  id: string;
  title: string;
  source: string;
  sourceUrl: string;
  collectedAt: string;
  publishedAt: string;
  parseStatus: "成功" | "部分成功" | "失败";
  reviewStatus: RawStatus;
  duplicateStatus: "唯一" | "疑似重复" | "待判断";
  summary: string;
  content: string;
  parser: string;
  companyName?: string;
  projectName?: string;
  opportunityType?: string;
  recruitmentBatch?: string;
  graduationYears?: number[];
  degreeRequirements?: string[];
  originalMajorText?: string;
  workLocations?: string[];
  startAt?: string;
  deadline?: string;
  announcementUrl?: string;
  applicationUrl?: string;
  importBatchId?: string | null;
};

type AdminTask = {
  id: string;
  type: string;
  title: string;
  source: string;
  priority: "高" | "中" | "低";
  status: TaskStatus;
  assignee: string;
  due: string;
  note: string;
};

const sourceSeed: SourceRecord[] = [];

// 静态站点不伪造原始采集记录或管理员任务；真实数据进入数据库后由接口填充。
const rawSeed: RawItem[] = [];
const taskSeed: AdminTask[] = [];

/**
 * 运营后台功能开关。半成品或暂时用不到的功能先隐藏入口，代码保留；
 * 需要时把对应开关改成 true 就能恢复。
 */
const adminFeatures = {
  /** 激活码/会员收费：开始收费后再打开。 */
  membershipSales: false,
  /** 任务中心：多人协作运营后再打开。 */
  taskCenter: false,
};

/** 分组导航：一个分组对应一条业务主线，不再把 14 个入口平铺。 */
const adminNav: { group: string; items: { id: AdminTab; label: string; icon: string }[] }[] = [
  { group: "", items: [{ id: "overview", label: "运营总览", icon: "⌂" }] },
  {
    group: "内容工作台",
    items: [
      { id: "review", label: "待审核", icon: "✓" },
      { id: "published", label: "正式招聘", icon: "▤" },
      { id: "corrections", label: "用户纠错", icon: "✎" },
    ],
  },
  {
    group: "来源与采集",
    items: [
      { id: "sources", label: "来源目录", icon: "◎" },
      { id: "collection", label: "采集任务", icon: "↗" },
    ],
  },
  { group: "数据导入", items: [{ id: "imports", label: "数据导入", icon: "▤" }] },
  {
    group: "系统与会员",
    items: [
      { id: "settings", label: "站点配置", icon: "⚙" },
      ...(adminFeatures.membershipSales ? [{ id: "activation-codes" as AdminTab, label: "激活码管理", icon: "◇" }] : []),
    ],
  },
];

/** 分段切换：把原来独立的 tab 合并成同一个页面里的视图。 */
function AdminSegmented<T extends string>({ value, options, onChange }: { value: T; options: { id: T; label: string }[]; onChange: (value: T) => void }) {
  return <div className="admin-segmented" role="tablist">
    {options.map((item) => <button key={item.id} type="button" role="tab" aria-selected={value === item.id} className={value === item.id ? "active" : ""} onClick={() => onChange(item.id)}>{item.label}</button>)}
  </div>;
}

export default function AdminConsole({ projects: catalogProjects, brand, onBrandChange, onOpen, onNotify }: { projects: Project[]; brand: BrandConfig; onBrandChange: (brand: BrandConfig) => void; onOpen: (project: Project) => void; onNotify: (message: string) => void }) {
  const [tab, setTab] = useState<AdminTab>("overview");
  const [sourceView, setSourceView] = useState<"all" | "review" | "failed">("all");
  const [contentView, setContentView] = useState<"publish" | "recheck">("publish");
  const [collectionView, setCollectionView] = useState<"center" | "coverage">("center");
  const [sources, setSources] = useState(sourceSeed);
  const [rawItems, setRawItems] = useState(rawSeed);
  const [tasksState, setTasksState] = useState(taskSeed);
  const [selectedRawId, setSelectedRawId] = useState("");
  const [pendingSourceCount, setPendingSourceCount] = useState<number | null>(null);
  const [bootstrapState, setBootstrapState] = useState<"checking" | "available" | "admin" | "unavailable">("checking");

  /**
   * 兼容旧的入口 id：待人工核验、失败来源、信息复核、全国覆盖已经合并成
   * 「来源目录」「正式招聘」「采集任务」里的分段视图，旧链接仍然能落到正确位置。
   */
  function goToTab(next: AdminTab) {
    if (next === "pending-sources") { setSourceView("review"); setTab("sources"); return; }
    if (next === "failures") { setSourceView("failed"); setTab("sources"); return; }
    if (next === "verifications") { setContentView("recheck"); setTab("published"); return; }
    if (next === "coverage") { setCollectionView("coverage"); setTab("collection"); return; }
    if (next === "tasks" && !adminFeatures.taskCenter) { setTab("overview"); return; }
    setTab(next);
  }

  async function refreshReviewQueue() {
    const response = await fetch("/api/admin/collection-review");
    const payload = await response.json() as { ok?: boolean; items?: RawItem[] };
    if (!response.ok || !payload.ok || !Array.isArray(payload.items)) throw new Error("待审核队列读取失败");
    setRawItems(payload.items);
    return payload.items;
  }

  useEffect(() => {
    void refreshReviewQueue().catch(() => undefined);
  }, []);

  useEffect(() => {
    fetch("/api/admin/bootstrap")
      .then((response) => response.json() as Promise<{ ok?: boolean; isAdmin?: boolean; canBootstrap?: boolean }>)
      .then((payload) => setBootstrapState(payload.ok && payload.isAdmin ? "admin" : payload.ok && payload.canBootstrap ? "available" : "unavailable"))
      .catch(() => setBootstrapState("unavailable"));
  }, []);

  useEffect(() => {
    fetch("/api/admin/source-directory")
      .then((response) => response.json() as Promise<{ ok?: boolean; stats?: { needsReview?: number } }>)
      .then((payload) => { if (payload.ok) setPendingSourceCount(payload.stats?.needsReview ?? 0); })
      .catch(() => setPendingSourceCount(0));
  }, []);

  async function bootstrapCurrentAccount() {
    setBootstrapState("checking");
    try {
      const response = await fetch("/api/admin/bootstrap", { method: "POST" });
      const payload = await response.json() as { ok?: boolean; error?: string; role?: string };
      if (!response.ok || !payload.ok) throw new Error(payload.error ?? "管理员初始化失败");
      setBootstrapState("admin");
      onNotify(`当前账号已设置为${payload.role ?? "管理员"}`);
    } catch (error) {
      setBootstrapState("unavailable");
      onNotify(error instanceof Error && error.message === "admin_bootstrap_already_completed" ? "管理员初始化已完成，请使用已有管理员账号" : "管理员初始化失败，请检查登录状态和数据库连接");
    }
  }

  const pendingReview = rawItems.filter((item) => ["待审核", "审核中"].includes(item.reviewStatus)).length;
  const openTasks = tasksState.filter((task) => task.status !== "已完成").length;

  async function updateRaw(id: string, status: RawStatus, message: string) {
    try {
      const response = await fetch("/api/admin/collection-review", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, status, note: message }),
      });
      const payload = await response.json().catch(() => ({})) as { ok?: boolean; error?: string; message?: string };
      if (!response.ok || !payload.ok) throw new Error(payload.message ?? getReviewErrorMessage(payload.error, "审核操作失败，请稍后重试。"));
      await refreshReviewQueue();
      onNotify(message);
    } catch (error) {
      onNotify(error instanceof Error ? error.message : "审核操作失败，请稍后重试。");
    }
  }

  async function editRaw(id: string, fields: { companyName: string; projectName: string; originalMajorText: string; announcementUrl: string; applicationUrl: string; workLocations: string[]; deadline: string | null }) {
    try {
      const response = await fetch("/api/admin/collection-review", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, status: "待审核", action: "edit", fields, note: "管理员已补充发布字段，等待审核。" }),
      });
      const payload = await response.json().catch(() => ({})) as { ok?: boolean; error?: string; message?: string };
      if (!response.ok || !payload.ok) throw new Error(payload.message ?? getReviewErrorMessage(payload.error, "发布字段保存失败，请稍后重试。"));
      await refreshReviewQueue();
      onNotify("发布字段已保存，现在可以点击“审核并发布”");
    } catch (error) {
      onNotify(error instanceof Error ? error.message : "发布字段保存失败，请稍后重试。");
    }
  }

  function claimTask(task: AdminTask) {
    setTasksState((current) => current.map((item) => item.id === task.id ? { ...item, status: "处理中", assignee: "当前管理员" } : item));
    onNotify(`已认领「${task.title}」`);
  }

  function completeTask(task: AdminTask) {
    setTasksState((current) => current.map((item) => item.id === task.id ? { ...item, status: "已完成" } : item));
    onNotify("任务已完成，处理记录已保存");
  }

  function downloadTemplate() {
    const header = ["企业名称", "企业类型", "招聘类型", "招聘项目名称", "招聘对象", "招聘批次", "毕业年份", "学历要求", "招聘专业原文", "标准专业名称", "专业大类", "招聘地区", "公告发布时间", "招聘开始时间", "报名截止时间", "官网", "官方公告链接", "招聘链接", "官方报名链接", "信息来源", "来源链接", "来源级别", "时间核验状态", "管理员备注"];
    const csv = `\ufeff${header.join(",")}\n`;
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "校招路标招聘信息导入模板.csv";
    link.click();
    URL.revokeObjectURL(url);
    onNotify("Excel模板已下载，CSV可直接用Excel打开");
  }

  if (bootstrapState === "checking") return <div className="admin-section"><div className="surface empty-state"><h3>正在核验管理员权限</h3><p>来源核验、采集策略、失败日志和审核操作只对管理员开放。</p></div></div>;
  if (bootstrapState !== "admin") return <div className="admin-section"><div className="surface empty-state"><h3>运营后台仅限管理员访问</h3><p>{bootstrapState === "available" ? "当前数据库尚未设置管理员，可以将当前已登录账号设置为首位管理员。" : "请使用管理员账号重新登录，普通用户不会看到来源审计和采集状态。"}</p>{bootstrapState === "available" && <button className="primary-button" onClick={bootstrapCurrentAccount}>设置当前账号为管理员 <span>→</span></button>}</div></div>;

  return <>
    <div className="page-heading admin-heading">
      <div><span className="eyebrow"><span className="eyebrow-line" />ADMIN CONSOLE · OPERATIONS</span><h1>招聘数据运营</h1><p>公开来源先进入原始采集，再由管理员审核后发布。</p></div>
      <div className="admin-heading-actions"><span className="safe-collection-badge">⌁ 仅访问公开内容</span><button className="primary-button" onClick={() => setTab("review")}>进入审核队列 <span>→</span></button></div>
    </div>
    <div className="admin-nav">
      {adminNav.map((group) => <div className="admin-nav-group" key={group.group || "root"}>
        {group.group && <span className="admin-nav-group-label">{group.group}</span>}
        <div className="admin-tabs" role="tablist" aria-label={group.group || "管理员功能"}>
          {group.items.map((item) => <button key={item.id} className={tab === item.id ? "active" : ""} onClick={() => goToTab(item.id)} role="tab" aria-selected={tab === item.id}><span>{item.icon}</span>{item.label}{item.id === "review" && pendingReview > 0 && <b>{pendingReview}</b>}{item.id === "sources" && pendingSourceCount !== null && pendingSourceCount > 0 && <b>{pendingSourceCount}</b>}</button>)}
        </div>
      </div>)}
    </div>

    {tab === "overview" && <AdminOverview projects={catalogProjects} pendingReview={pendingReview} openTasks={openTasks} onTab={goToTab} onOpen={onOpen} onNotify={onNotify} onReviewSources={() => goToTab("pending-sources")} />}
    {tab === "review" && <ReviewWorkbench items={rawItems} selectedId={selectedRawId} onSelect={setSelectedRawId} onAction={updateRaw} onEdit={editRaw} />}

    {tab === "published" && <>
      <AdminSegmented value={contentView} onChange={setContentView} options={[{ id: "publish", label: "发布管理" }, { id: "recheck", label: "再核验" }]} />
      {contentView === "recheck" ? <VerificationPanel onNotify={onNotify} /> : <PublishedCenter onNotify={onNotify} />}
    </>}

    {tab === "corrections" && <CorrectionsCenter onNotify={onNotify} />}

    {tab === "sources" && <>
      <AdminSegmented value={sourceView} onChange={setSourceView} options={[{ id: "all", label: "全部来源" }, { id: "review", label: "待人工核验" }, { id: "failed", label: "访问失败" }]} />
      {sourceView === "failed" ? <FailedSourceCenter onTab={goToTab} /> : <SourceManagement key={sourceView} onNotify={onNotify} initialFilter={sourceView === "review" ? "NEEDS_REVIEW" : undefined} />}
    </>}

    {tab === "collection" && <>
      <AdminSegmented value={collectionView} onChange={setCollectionView} options={[{ id: "center", label: "采集中心" }, { id: "coverage", label: "全国覆盖" }]} />
      {collectionView === "coverage" ? <NationalCoverageDirectory onNotify={onNotify} /> : <CollectionCenter onNotify={onNotify} />}
    </>}

    {tab === "imports" && <ImportPanel onDownload={downloadTemplate} onNotify={onNotify} onImported={async () => { await refreshReviewQueue(); setTab("review"); }} />}
    {tab === "settings" && <BrandSettings brand={brand} onSave={onBrandChange} onNotify={onNotify} />}
    {adminFeatures.membershipSales && tab === "activation-codes" && <ActivationCodesPanel onNotify={onNotify} />}
    {adminFeatures.taskCenter && tab === "tasks" && <TaskCenter tasks={tasksState} onClaim={claimTask} onComplete={completeTask} />}
  </>;
}

type ActivationCodeItem = { id: string; code: string; packageKey: string; priceCents: number; durationDays: number; status: "unused" | "used" | "disabled"; createdAt: string; activatedAt: string | null; activatedByPhone: string | null; note: string | null };

function ActivationCodesPanel({ onNotify }: { onNotify: (message: string) => void }) {
  const [items, setItems] = useState<ActivationCodeItem[]>([]);
  const [stats, setStats] = useState({ unused: 0, used: 0, disabled: 0 });
  const [packageKey, setPackageKey] = useState<MembershipPlanKey>("monthly");
  const [count, setCount] = useState(1);
  const [note, setNote] = useState("微信购买");
  const [packageFilter, setPackageFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [generateOpen, setGenerateOpen] = useState(false);
  const [error, setError] = useState("");
  const [generated, setGenerated] = useState<ActivationCodeItem[]>([]);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ status: statusFilter, package: packageFilter });
      const response = await fetch(`/api/admin/activation-codes?${params}`);
      const payload = await response.json().catch(() => ({})) as { ok?: boolean; error?: string; items?: ActivationCodeItem[]; stats?: typeof stats };
      if (!response.ok || !payload.ok) throw new Error(payload.error ?? "会员数据结构尚未准备好");
      setItems(payload.items ?? []);
      setStats(payload.stats ?? { unused: 0, used: 0, disabled: 0 });
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "激活码暂时无法读取");
    } finally {
      setLoading(false);
    }
  }, [statusFilter, packageFilter]);

  useEffect(() => { void refresh(); }, [refresh]);

  async function generate(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setGenerated([]);
    setError("");
    try {
      const response = await fetch("/api/admin/activation-codes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ packageKey, count, note }) });
      const payload = await response.json().catch(() => ({})) as { ok?: boolean; error?: string; items?: ActivationCodeItem[] };
      if (!response.ok || !payload.ok) throw new Error(payload.error ?? "激活码生成失败");
      setGenerated(payload.items ?? []);
      setGenerateOpen(false);
      await refresh();
      onNotify(`已生成 ${payload.items?.length ?? 0} 个激活码`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "激活码生成失败");
    } finally {
      setBusy(false);
    }
  }

  async function copy(value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value);
      onNotify(`${label}已复制`);
    } catch {
      onNotify("复制失败，请手动选择文本复制");
    }
  }

  async function disable(item: ActivationCodeItem) {
    if (!window.confirm(`确定禁用未使用的激活码 ${item.code} 吗？禁用后不能恢复。`)) return;
    const response = await fetch(`/api/admin/activation-codes/${encodeURIComponent(item.id)}`, { method: "PATCH" });
    const payload = await response.json().catch(() => ({})) as { ok?: boolean; error?: string };
    if (!response.ok || !payload.ok) {
      onNotify(payload.error === "activation_code_not_unused" ? "该激活码已使用或已禁用" : "禁用失败，请刷新后重试");
      return;
    }
    onNotify("激活码已禁用");
    await refresh();
  }

  const visibleItems = items.filter((item) => !query || `${item.code} ${item.note ?? ""} ${item.activatedByPhone ?? ""}`.toLowerCase().includes(query.trim().toLowerCase()));
  const planLabel = (key: string) => MEMBERSHIP_PLANS[key as MembershipPlanKey]?.label ?? key;
  const statusLabel = (status: string) => status === "unused" ? "未使用" : status === "used" ? "已使用" : "已禁用";
  const dateLabel = (value: string | null) => value ? new Date(value).toLocaleString("zh-CN", { hour12: false }) : "—";

  return <section className="admin-section activation-codes-panel">
    <div className="admin-panel-heading"><div><span className="eyebrow"><span className="eyebrow-line" />MEMBERSHIP OPERATIONS</span><h2>激活码管理</h2><p>线下购买后由客服生成并发送激活码；已兑换的激活码不可重复使用或恢复。</p></div><button className="primary-button" onClick={() => setGenerateOpen(true)}>生成激活码 <span>＋</span></button></div>
    <div className="admin-kpis activation-code-stats"><div><span>未使用</span><strong>{stats.unused}</strong></div><div><span>已使用</span><strong>{stats.used}</strong></div><div><span>已禁用</span><strong>{stats.disabled}</strong></div></div>
    {generateOpen && <div className="activation-generate-backdrop" role="presentation" onMouseDown={() => !busy && setGenerateOpen(false)}><form className="surface activation-generate-form" onSubmit={generate} role="dialog" aria-modal="true" aria-labelledby="activation-generate-title" onMouseDown={(event) => event.stopPropagation()}>
      <button type="button" className="activation-generate-close" aria-label="关闭" disabled={busy} onClick={() => setGenerateOpen(false)}>×</button>
      <div className="activation-generate-title"><h3 id="activation-generate-title">生成激活码</h3><p>激活码采用随机字符生成，未使用时可在列表中再次复制。</p></div>
      <label>套餐<select value={packageKey} onChange={(event) => setPackageKey(event.target.value as MembershipPlanKey)}>{Object.values(MEMBERSHIP_PLANS).map((plan) => <option key={plan.key} value={plan.key}>{plan.label} · ¥{plan.price.toFixed(1)} / {plan.durationDays}天</option>)}</select></label>
      <label>数量<input type="number" min={1} max={100} value={count} onChange={(event) => setCount(Number(event.target.value))} /></label>
      <label className="activation-note-field">备注<input value={note} maxLength={200} onChange={(event) => setNote(event.target.value)} placeholder="如：微信购买" /></label>
      <button className="primary-button" disabled={busy}>{busy ? "正在生成…" : "生成激活码"}</button>
    </form></div>}
    {error && <div className="membership-error activation-admin-error" role="alert">{error === "activation_code_encryption_key_required" ? "尚未配置激活码加密密钥，不能安全生成激活码。" : error === "membership_schema_unavailable" ? "会员数据库结构尚未完成核验和部署。" : error}</div>}
    {generated.length > 0 && <div className="surface generated-codes"><div><h3>本次生成结果</h3><p>激活码不会出现在操作日志中，可随时从未使用列表重新复制。</p></div>{generated.map((item) => { const plan = MEMBERSHIP_PLANS[item.packageKey as MembershipPlanKey]; const message = `您的校招路标${plan?.label ?? "会员"}激活码：${item.code}，有效期自兑换时起${item.durationDays}天。登录后到“会员中心”输入激活码即可开通。`; return <article key={item.id}><code>{item.code}</code><button type="button" onClick={() => void copy(item.code, "激活码")}>复制激活码</button><button type="button" onClick={() => void copy(message, "发送话术")}>复制发送话术</button></article>; })}</div>}
    <div className="admin-filter-bar activation-code-filters"><label className="admin-search"><span>⌕</span><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索激活码、备注或手机号" /></label><select aria-label="套餐筛选" value={packageFilter} onChange={(event) => setPackageFilter(event.target.value)}><option value="all">全部套餐</option>{Object.values(MEMBERSHIP_PLANS).map((plan) => <option key={plan.key} value={plan.key}>{plan.label}</option>)}</select><select aria-label="状态筛选" value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}><option value="all">全部状态</option><option value="unused">未使用</option><option value="used">已使用</option><option value="disabled">已禁用</option></select><button type="button" onClick={() => void refresh()}>刷新</button></div>
    {loading ? <div className="surface empty-state">正在读取激活码…</div> : visibleItems.length === 0 ? <div className="surface empty-state"><h3>暂无激活码记录</h3><p>生成后的激活码会显示在这里。</p></div> : <div className="surface activation-code-list"><div className="activation-code-list-head"><span>激活码 / 备注</span><span>套餐</span><span>状态</span><span>创建 / 使用</span><span>使用用户</span><span>操作</span></div>{visibleItems.map((item) => <article className="activation-code-row" key={item.id}><div className="activation-code-value"><code>{item.code}</code>{item.note && <small>{item.note}</small>}</div><span>{planLabel(item.packageKey)} · ¥{(item.priceCents / 100).toFixed(1)} · {item.durationDays}天</span><span className={`activation-status ${item.status}`}>{statusLabel(item.status)}</span><span>创建：{dateLabel(item.createdAt)}<small>使用：{dateLabel(item.activatedAt)}</small></span><span>{item.activatedByPhone ?? "—"}</span><div className="activation-row-actions"><button type="button" onClick={() => void copy(item.code, "激活码")}>复制</button><button type="button" disabled={item.status !== "unused"} onClick={() => void disable(item)}>禁用</button></div></article>)}</div>}
  </section>;
}

function NationalCoverageDirectory({ onNotify }: { onNotify: (message: string) => void }) {
  type DirectoryDatabaseAfter = { organizations: number; regions: number; registered_sources: number; verified_sources: number; review_sources: number; enterprise_sources: number; national_civil_service_sources: number; provincial_civil_service_sources: number; central_soe_sources: number; local_soe_sources: number };
  type DirectoryCatalog = { enterpriseOrganizations: number; enterpriseSources: number; nationalSources: number; regions: number };
  const [category, setCategory] = useState("全部");
  const [batchRunning, setBatchRunning] = useState(false);
  const [initialSyncProgress, setInitialSyncProgress] = useState<InitialSyncProgress | null>(null);
  const [initialSyncReport, setInitialSyncReport] = useState<{ batch: string; processed: number; summary?: { rawInserted: number; stagingInserted: number; formalAdded: number; duplicate: number; updated: number; failed: number } } | null>(null);
  const [directorySyncRunning, setDirectorySyncRunning] = useState(false);
  const [additionalSourceSyncRunning, setAdditionalSourceSyncRunning] = useState(false);
  const [monitoringImportRunning, setMonitoringImportRunning] = useState(false);
  const [incrementalRunning, setIncrementalRunning] = useState(false);
  const [incrementalReport, setIncrementalReport] = useState<{ activePeriod: string; sourceSummary?: { due: number; scanned: number; unchanged: number; changed: number; blocked: number; failed: number }; pipeline?: { rawInserted: number; stagingInserted: number; reviewTasksCreated: number; opportunitiesAutoPublished: number }; reminders?: { favoritesScanned: number; deliveriesSynchronized: number } } | null>(null);
  const [monitoringPoolText, setMonitoringPoolText] = useState("");
  const [monitoringImportReport, setMonitoringImportReport] = useState<{ received: number; unique: number; duplicateRows: number; inserted: number; updated: number; monitoredOrganizations: number } | null>(null);
  const [directoryReport, setDirectoryReport] = useState<{ catalog?: DirectoryCatalog; databaseAfter?: DirectoryDatabaseAfter } | null>(null);
  const [batchReport, setBatchReport] = useState<{ sourceReport?: { attempted: number; successful: number; failed: number }; findings?: { discovered: number; autumn: number; spring: number; internship?: number; rawInserted: number; stagingInserted: number; duplicateFiltered: number; formalAdded: number; awaitingManualReview: number } } | null>(null);
  const categories = [
    { value: "全部", label: "全部" },
    { value: "PROVINCIAL_CIVIL_SERVICE", label: "31省省考" },
    { value: "NATIONAL_CIVIL_SERVICE", label: "国考" },
    { value: "CENTRAL_SOE", label: "央企" },
    { value: "LOCAL_SOE", label: "地方国企" },
    { value: "ENTERPRISE_DISCOVERY", label: "企业发现" },
  ];
  const visible = nationalSourceDirectory.filter((source) => category === "全部" || source.category === category);
  async function refreshInitialSyncProgress() {
    const response = await fetch("/api/admin/initial-sync/progress");
    const payload = await response.json() as { ok?: boolean; error?: string; progress?: InitialSyncProgress };
    if (!response.ok || !payload.ok || !payload.progress) throw new Error(payload.error ?? "INITIAL_SYNC进度读取失败");
    setInitialSyncProgress(payload.progress);
    return payload.progress;
  }
  useEffect(() => {
    void refreshInitialSyncProgress().catch(() => undefined);
  }, []);
  async function runBatch1() {
    setBatchRunning(true);
    try {
      let latest: InitialSyncProgress | null = initialSyncProgress;
      let lastPayload: { batch: string; processed: number; summary?: { rawInserted: number; stagingInserted: number; formalAdded: number; duplicate: number; updated: number; failed: number } } | null = null;
      for (let index = 0; index < 20; index += 1) {
        const response = await fetch("/api/admin/initial-sync/batch", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ batchSize: 50 }) });
        const payload = await response.json() as { ok?: boolean; error?: string; batch?: string; processed?: number; summary?: { rawInserted: number; stagingInserted: number; formalAdded: number; duplicate: number; updated: number; failed: number }; after?: InitialSyncProgress };
        if (!response.ok || !payload.ok || !payload.after) throw new Error(payload.error ?? "INITIAL_SYNC批次执行失败");
        latest = payload.after;
        lastPayload = { batch: payload.batch ?? `BATCH_${index + 2}`, processed: payload.processed ?? 0, summary: payload.summary };
        setInitialSyncProgress(latest);
        if (latest.notChecked === 0 || payload.processed === 0) break;
      }
      if (lastPayload) setInitialSyncReport(lastPayload);
      onNotify(latest?.notChecked === 0 ? "INITIAL_SYNC已完成：701家监控组织均已标记状态" : `INITIAL_SYNC已继续执行，剩余 ${latest?.notChecked ?? "未知"} 家`);
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "INITIAL_SYNC执行失败");
    } finally {
      setBatchRunning(false);
    }
  }
  async function syncDirectory() {
    setDirectorySyncRunning(true);
    try {
      const response = await fetch("/api/admin/source-directory", { method: "POST" });
      const payload = await response.json() as { ok?: boolean; error?: string; catalog?: DirectoryCatalog; databaseAfter?: DirectoryDatabaseAfter };
      if (!response.ok || !payload.ok) throw new Error(payload.error ?? "全国来源目录同步失败");
      setDirectoryReport({ catalog: payload.catalog, databaseAfter: payload.databaseAfter });
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "全国来源目录同步失败");
    } finally {
      setDirectorySyncRunning(false);
    }
  }
  async function addConfirmedCandidates() {
    setAdditionalSourceSyncRunning(true);
    try {
      const response = await fetch("/api/admin/source-directory", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode: "add_additional_official_sources" }) });
      const payload = await response.json() as { ok?: boolean; error?: string; summary?: { candidateSources?: number; insertedSources?: number }; catalog?: DirectoryCatalog; databaseAfter?: DirectoryDatabaseAfter };
      if (!response.ok || !payload.ok) throw new Error(payload.error ?? "已确认候选入口同步失败");
      setDirectoryReport({ catalog: payload.catalog, databaseAfter: payload.databaseAfter });
      onNotify(`已录入${payload.summary?.insertedSources ?? 0}条新增候选入口，全部进入待人工核验`);
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "已确认候选入口同步失败");
    } finally {
      setAdditionalSourceSyncRunning(false);
    }
  }
  async function importMonitoringPool() {
    const records = monitoringPoolText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(1).map((line) => {
      const [category, regionName, industry, priority, name] = line.split("\t").map((item) => item.trim());
      return { category, regionName, industry, priority, name };
    }).filter((record) => record.name);
    if (!records.length) {
      window.alert("请先粘贴DOCX解析后的监控母表数据");
      return;
    }
    setMonitoringImportRunning(true);
    try {
      const response = await fetch("/api/admin/monitoring-import", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceDocument: "全国秋招集团名单｜2027届监控版.docx", records }) });
      const payload = await response.json() as { ok?: boolean; error?: string; received?: number; unique?: number; duplicateRows?: number; inserted?: number; updated?: number; monitoredOrganizations?: number };
      if (!response.ok || !payload.ok) throw new Error(payload.error ?? "监控母表导入失败");
      setMonitoringImportReport({ received: payload.received ?? 0, unique: payload.unique ?? 0, duplicateRows: payload.duplicateRows ?? 0, inserted: payload.inserted ?? 0, updated: payload.updated ?? 0, monitoredOrganizations: payload.monitoredOrganizations ?? 0 });
      onNotify(`监控母表已导入：${payload.unique ?? 0} 家组织进入监控池`);
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "监控母表导入失败");
    } finally {
      setMonitoringImportRunning(false);
    }
  }
  async function runIncremental() {
    setIncrementalRunning(true);
    try {
      const response = await fetch("/api/admin/incremental-sync", { method: "POST" });
      const payload = await response.json() as { ok?: boolean; error?: string; activePeriod?: string; sourceSummary?: { due: number; scanned: number; unchanged: number; changed: number; blocked: number; failed: number }; pipeline?: { rawInserted: number; stagingInserted: number; reviewTasksCreated: number; opportunitiesAutoPublished: number }; reminders?: { favoritesScanned: number; deliveriesSynchronized: number } };
      if (!response.ok || !payload.ok) throw new Error(payload.error ?? "增量同步失败");
      setIncrementalReport({ activePeriod: payload.activePeriod ?? "", sourceSummary: payload.sourceSummary, pipeline: payload.pipeline, reminders: payload.reminders });
      onNotify("增量扫描完成：新增和变化已进入人工审核队列");
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "增量同步失败");
    } finally {
      setIncrementalRunning(false);
    }
  }
  return <div className="admin-section">
    <div className="admin-panel-heading">
      <div><span className="section-kicker">NATIONWIDE COVERAGE</span><h2>全国数据源目录</h2><p>全国来源档案已加入目录；官方网址和访问边界逐条核验后，才会进入生产采集。</p></div>
      <div className="admin-heading-actions"><span className="review-guard">INITIAL_SYNC</span><button className="secondary-button" disabled={directorySyncRunning} onClick={syncDirectory}>{directorySyncRunning ? "同步目录中…" : "同步全国来源目录"}</button><button className="secondary-button" disabled={additionalSourceSyncRunning} onClick={addConfirmedCandidates}>{additionalSourceSyncRunning ? "录入候选中…" : "录入已确认候选入口"}</button><button className="primary-button" disabled={batchRunning} onClick={runBatch1}>{batchRunning ? "INITIAL_SYNC执行中…" : "继续执行全国 INITIAL_SYNC"} <span>→</span></button></div>
    </div>
    {initialSyncProgress && <div className="surface coverage-batch-report"><div className="admin-panel-heading"><div><span className="section-kicker">INITIAL SYNC STATUS</span><h3>701家组织首次检查进度</h3><p>每批50家，按P0→P1→P2→P3处理；没有确认官方URL的组织标记为 SOURCE_NOT_FOUND，不伪造网址。</p></div><span className={initialSyncProgress.notChecked === 0 ? "success-tag" : "review-guard"}>{initialSyncProgress.notChecked === 0 ? "已完成" : `剩余 ${initialSyncProgress.notChecked}`}</span></div><div className="coverage-summary"><div><strong>{initialSyncProgress.total}</strong><span>监控组织</span></div><div><strong>{initialSyncProgress.completed}</strong><span>已完成检查</span></div><div><strong>{initialSyncProgress.currentRecruitment}</strong><span>当前招聘</span></div><div><strong>{initialSyncProgress.upcoming}</strong><span>即将开始</span></div><div><strong>{initialSyncProgress.accessFailed}</strong><span>访问失败</span></div><div><strong>{initialSyncProgress.sourceNotFound}</strong><span>未找到官方来源</span></div></div><p className="coverage-batch-note">官方入口 {initialSyncProgress.officialSourceFound} · 当前无招聘 {initialSyncProgress.noCurrentRecruitment} · 待复核 {initialSyncProgress.needsReview} · 未检查 {initialSyncProgress.notChecked}</p></div>}
    <div className="coverage-summary">
      <div><strong>{nationalSourceDirectorySummary.total}</strong><span>全国来源档案</span></div>
      <div><strong>{nationalSourceDirectorySummary.provincialCivilService}</strong><span>省考独立档案</span></div>
      <div><strong>{nationalSourceDirectorySummary.centralSoe}</strong><span>央企入口档案</span></div>
      <div><strong>{nationalSourceDirectorySummary.localSoe}</strong><span>地方国企重点地区</span></div>
      <div><strong>{nationalSourceDirectorySummary.verified}</strong><span>已核验入口</span></div>
      <div><strong>{nationalSourceDirectorySummary.needsReview}</strong><span>待人工核验</span></div>
    </div>
    <div className="surface coverage-batch-report">
      <div className="admin-panel-heading"><div><span className="section-kicker">INCREMENTAL SYNC</span><h3>每日增量同步模式</h3><p>秋招 / 春招活跃期每日扫描，其余来源每7日基础巡检；新增与变化不会自动覆盖正式招聘。</p></div><div className="admin-heading-actions"><span className="success-tag">已启用</span><button className="primary-button" disabled={incrementalRunning} onClick={runIncremental}>{incrementalRunning ? "增量扫描中…" : "立即执行增量扫描"} <span>↻</span></button></div></div>
      <div className="coverage-summary"><div><strong>每日</strong><span>活跃期</span></div><div><strong>7日</strong><span>基础巡检</span></div><div><strong>0</strong><span>自动发布</span></div><div><strong>{incrementalReport?.sourceSummary?.changed ?? 0}</strong><span>本次变化</span></div><div><strong>{incrementalReport?.pipeline?.reviewTasksCreated ?? 0}</strong><span>待审核任务</span></div><div><strong>{incrementalReport?.reminders?.deliveriesSynchronized ?? 0}</strong><span>收藏提醒同步</span></div></div>
      {incrementalReport && <p className="coverage-batch-note">本次为 {incrementalReport.activePeriod}：到期来源 {incrementalReport.sourceSummary?.due ?? 0} 个，实际检查 {incrementalReport.sourceSummary?.scanned ?? 0} 个，未变化 {incrementalReport.sourceSummary?.unchanged ?? 0} 个，新增/变化 {incrementalReport.sourceSummary?.changed ?? 0} 个；raw {incrementalReport.pipeline?.rawInserted ?? 0} 条、staging {incrementalReport.pipeline?.stagingInserted ?? 0} 条、人工审核任务 {incrementalReport.pipeline?.reviewTasksCreated ?? 0} 条。正式机会自动发布 {incrementalReport.pipeline?.opportunitiesAutoPublished ?? 0} 条。</p>}
    </div>
    {directoryReport?.databaseAfter && <div className="surface coverage-batch-report"><div className="admin-panel-heading"><div><span className="section-kicker">SOURCE DIRECTORY SYNC</span><h3>全国覆盖底账已同步到生产库</h3><p>这里只登记来源和覆盖范围，不代表已经发现招聘岗位；所有来源仍禁止自动发布。</p></div><span className="success-tag">同步完成</span></div><div className="coverage-summary"><div><strong>{directoryReport.databaseAfter.registered_sources}</strong><span>已登记来源</span></div><div><strong>{directoryReport.databaseAfter.verified_sources}</strong><span>已核验入口</span></div><div><strong>{directoryReport.databaseAfter.review_sources}</strong><span>待人工核验</span></div><div><strong>{directoryReport.databaseAfter.enterprise_sources}</strong><span>企业来源</span></div><div><strong>{directoryReport.databaseAfter.national_civil_service_sources + directoryReport.databaseAfter.provincial_civil_service_sources}</strong><span>国考 / 省考</span></div><div><strong>{directoryReport.databaseAfter.central_soe_sources + directoryReport.databaseAfter.local_soe_sources}</strong><span>央企 / 地方国企</span></div></div></div>}
    <div className="surface coverage-batch-report">
      <div className="admin-panel-heading"><div><span className="section-kicker">MONITORING MASTER LIST</span><h3>导入DOCX监控母表</h3><p>只建立组织监控池，不创建招聘机会。格式：分类、地区、行业、优先级、单位名称，以Tab分隔。</p></div><span className="review-guard">名单 ≠ 招聘</span></div>
      <label className="field"><span>DOCX监控母表数据</span><textarea aria-label="DOCX监控母表数据" value={monitoringPoolText} onChange={(event) => setMonitoringPoolText(event.target.value)} placeholder="分类\t地区\t行业\t优先级\t单位名称\n央企\t全国\t能源\tP0\t示例单位" rows={5} /></label>
      <div className="brand-form-actions"><button className="primary-button" disabled={monitoringImportRunning} onClick={importMonitoringPool}>{monitoringImportRunning ? "导入监控池中…" : "导入DOCX监控母表"} <span>→</span></button>{monitoringImportReport && <span className="success-tag">已登记 {monitoringImportReport.unique} 家 · 新增 {monitoringImportReport.inserted} · 更新 {monitoringImportReport.updated} · 监控池共 {monitoringImportReport.monitoredOrganizations}</span>}</div>
    </div>
    {initialSyncReport && <div className="surface coverage-batch-report"><div className="admin-panel-heading"><div><span className="section-kicker">LATEST INITIAL_SYNC BATCH</span><h3>{initialSyncReport.batch} 已执行</h3><p>本批实际检查 {initialSyncReport.processed} 家；结果已写入组织状态和统一招聘数据链路。</p></div><span className="success-tag">真实执行</span></div><p className="coverage-batch-note">raw {initialSyncReport.summary?.rawInserted ?? 0} · staging {initialSyncReport.summary?.stagingInserted ?? 0} · 正式新增 {initialSyncReport.summary?.formalAdded ?? 0} · 重复 {initialSyncReport.summary?.duplicate ?? 0} · 更新 {initialSyncReport.summary?.updated ?? 0} · 访问失败 {initialSyncReport.summary?.failed ?? 0}</p><div className="brand-form-actions"><a className="secondary-button" href="/api/admin/initial-sync/export?kind=failed">下载 failed-sources.csv</a><a className="secondary-button" href="/api/admin/initial-sync/export?kind=no-current">下载 no-current-recruitment.csv</a><a className="secondary-button" href="/api/admin/initial-sync/export?kind=current">下载 current-recruitments.csv</a></div></div>}
    <div className="coverage-guard"><span>i</span><p>已核验入口已直接写入目录；未核验来源仍保持空白。所有来源仍不自动采集，必须继续完成人工确认和访问边界审计。</p></div>
    <div className="admin-filter-bar coverage-filter">{categories.map((item) => <button key={item.value} className={category === item.value ? "active" : ""} onClick={() => setCategory(item.value)}>{item.label}</button>)}</div>
    <div className="coverage-list">{visible.map((source) => { const verified = source.discoveryStatus === "VERIFIED"; return <article className="coverage-card" key={source.id}><div className="coverage-card-heading"><div><span className="source-level-badge level-A">A级目录</span><strong>{source.name}</strong><small>{source.regionName ?? "全国"} · {source.requiredOfficialRoles.join("、")}</small></div><span className={`source-status ${verified ? "verified" : "pending"}`}><i />{verified ? "已核验入口" : "待核验"}</span></div><div className="coverage-card-grid"><div><span>目录分类</span><strong>{categories.find((item) => item.value === source.category)?.label ?? source.category}</strong></div><div><span>普通巡检</span><strong>{source.normalFrequency === "EVERY_7_DAYS" ? "每7天" : "每日"}</strong></div><div><span>活跃巡检</span><strong>每日</strong></div><div><span>官方URL</span>{source.sourceUrl ? <a className="mono-text coverage-url" href={source.sourceUrl} target="_blank" rel="noreferrer">{source.sourceDomain}</a> : <strong className="mono-text">待人工核验</strong>}</div></div><div className="coverage-card-footer"><span>{source.notes}{source.lastVerifiedAt ? ` 核验日期：${source.lastVerifiedAt}` : ""}</span><b>不自动采集</b></div></article>; })}</div>
  </div>;
}

function TargetOrganizationDirectory({ onNotify }: { onNotify: (message: string) => void }) {
  type TargetAuditRow = {
    organization_name: string;
    organization_type: string;
    priority: string;
    official_website: string | null;
    source_id: string | null;
    candidate_official_url: string | null;
    registered_official_url: string | null;
    official_url_status: "UNREGISTERED" | "REGISTERED" | "PUBLISHED";
    official_recruitment_url: string | null;
    official_confirmed: boolean;
    manual_review_requested: boolean;
    manual_review_confirmed: boolean;
    current_recruitment_status: string;
    current_recruitment_title: string | null;
    current_recruitment_url: string | null;
    application_url: string | null;
    last_checked_at: string | null;
    source_status: string;
    failure_type: string | null;
    published_opportunity_count: number;
    notes: string;
  };
  const [query, setQuery] = useState("");
  const [priority, setPriority] = useState("全部");
  const [auditRows, setAuditRows] = useState<TargetAuditRow[]>([]);
  const [auditProgress, setAuditProgress] = useState<InitialSyncProgress | null>(null);
  const [auditRunning, setAuditRunning] = useState(false);
  const [auditReport, setAuditReport] = useState<{ processed: number; currentRecruitment: number; upcoming: number; officialSourceFound: number; noCurrentRecruitment: number; accessFailed: number; sourceNotFound: number; needsReview: number; rawInserted: number; stagingInserted: number; formalAdded: number; duplicate: number; updated: number } | null>(null);
  const sourceByOrganization = new Map(dataSourcesSeed.map((source) => [source.organizationName, source]));
  const auditByOrganization = new Map(auditRows.map((row) => [row.organization_name, row]));
  const visible = organizationsSeed.filter((organization) => {
    const matchesQuery = !query.trim() || `${organization.name} ${organization.shortName} ${organization.industry}`.toLowerCase().includes(query.trim().toLowerCase());
    return matchesQuery && (priority === "全部" || organization.priority === priority);
  });
  const counts = { P0: organizationsSeed.filter((item) => item.priority === "P0").length, P1: organizationsSeed.filter((item) => item.priority === "P1").length, P2: organizationsSeed.filter((item) => item.priority === "P2").length };
  async function refreshAuditReport() {
    const response = await fetch("/api/admin/target-audit/report");
    const payload = await response.json() as { ok?: boolean; error?: string; progress?: InitialSyncProgress; rows?: TargetAuditRow[] };
    if (!response.ok || !payload.ok) throw new Error(payload.error ?? "首批100家核验报告读取失败");
    setAuditProgress(payload.progress ?? null);
    setAuditRows(Array.isArray(payload.rows) ? payload.rows : []);
    return payload.progress;
  }
  useEffect(() => { void refreshAuditReport().catch(() => undefined); }, []);
  async function runTargetAudit() {
    setAuditRunning(true);
    try {
      const directoryResponse = await fetch("/api/admin/source-directory", { method: "POST" });
      const directoryPayload = await directoryResponse.json() as { ok?: boolean; error?: string };
      if (!directoryResponse.ok || !directoryPayload.ok) throw new Error(directoryPayload.error ?? "首批目标单位来源登记失败");
      let latest = auditProgress;
      let totals = { processed: 0, currentRecruitment: 0, upcoming: 0, officialSourceFound: 0, noCurrentRecruitment: 0, accessFailed: 0, sourceNotFound: 0, needsReview: 0, rawInserted: 0, stagingInserted: 0, formalAdded: 0, duplicate: 0, updated: 0 };
      for (let index = 0; index < 10; index += 1) {
        const response = await fetch("/api/admin/initial-sync/batch", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scope: "target_100", batchSize: 20, batchName: `TARGET_100_BATCH_${index + 1}` }) });
        const payload = await response.json() as { ok?: boolean; error?: string; processed?: number; after?: InitialSyncProgress; summary?: Partial<typeof totals> };
        if (!response.ok || !payload.ok || !payload.after) throw new Error(payload.error ?? "首批100家核验执行失败");
        latest = payload.after;
        setAuditProgress(latest);
        totals.processed += payload.processed ?? 0;
        for (const key of Object.keys(totals) as Array<keyof typeof totals>) totals[key] += Number(payload.summary?.[key] ?? 0);
        if (latest.notChecked === 0 || payload.processed === 0) break;
      }
      await refreshAuditReport();
      setAuditReport(totals);
      onNotify(latest?.notChecked === 0 ? "首批100家官方入口核验已完成，逐家状态已写入生产库" : `首批100家核验已继续执行，剩余 ${latest?.notChecked ?? "未知"} 家`);
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "首批100家核验执行失败");
    } finally {
      setAuditRunning(false);
    }
  }
  async function registerTargetUrl(row: TargetAuditRow) {
    if (!row.source_id || !row.candidate_official_url) {
      onNotify("该目标单位还没有可登记的官方招聘URL");
      return;
    }
    try {
      const response = await fetch("/api/admin/source-directory/actions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceId: row.source_id, action: "set_url", sourceUrl: row.candidate_official_url }) });
      const payload = await response.json() as { ok?: boolean; error?: string };
      if (!response.ok || !payload.ok) throw new Error(payload.error ?? "官方URL登记失败");
      await refreshAuditReport();
      onNotify(`已登记${row.organization_name}官方URL，现在可以发布官方入口`);
    } catch (error) {
      onNotify(error instanceof Error ? error.message : "官方URL登记失败");
    }
  }

  async function requestTargetReview(row: TargetAuditRow) {
    if (!row.source_id || !row.candidate_official_url) {
      onNotify("该目标单位还没有可登记的官方招聘URL");
      return;
    }
    try {
      const setUrlResponse = await fetch("/api/admin/source-directory/actions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceId: row.source_id, action: "set_url", sourceUrl: row.candidate_official_url }) });
      const setUrlPayload = await setUrlResponse.json() as { ok?: boolean; error?: string };
      if (!setUrlResponse.ok || !setUrlPayload.ok) throw new Error(setUrlPayload.error ?? "官方URL登记失败");
      const reviewResponse = await fetch("/api/admin/source-directory/actions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceId: row.source_id, action: "request_review" }) });
      const reviewPayload = await reviewResponse.json() as { ok?: boolean; error?: string };
      if (!reviewResponse.ok || !reviewPayload.ok) throw new Error(reviewPayload.error ?? "提交人工核验失败");
      await refreshAuditReport();
      onNotify(`已登记${row.organization_name}官方URL，并进入人工核验`);
    } catch (error) {
      onNotify(error instanceof Error ? error.message : "提交人工核验失败");
    }
  }

  async function publishOfficialEntry(row: TargetAuditRow) {
    if (!row.source_id || !row.registered_official_url || row.official_url_status !== "REGISTERED") {
      onNotify("请先登记该单位的官方URL，再发布官方入口");
      return;
    }
    try {
      const response = await fetch("/api/admin/source-directory/actions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sourceId: row.source_id, action: "verify_and_publish", recruitmentLinkStatus: row.current_recruitment_status === "CURRENT_RECRUITMENT" ? "HAS_ACTIVE_RECRUITMENT" : row.current_recruitment_status === "UPCOMING" ? "UPCOMING_RECRUITMENT" : "OFFICIAL_ENTRY_ONLY" }),
      });
      const payload = await response.json() as { ok?: boolean; error?: string; summary?: { entriesCreated?: number; entriesUpdated?: number } };
      if (!response.ok || !payload.ok) throw new Error(payload.error ?? "官方入口发布失败");
      // 只更新当前目标单位行，不重新读取整张100家列表，保留筛选和滚动位置。
      setAuditRows((currentRows) => currentRows.map((item) => item.organization_name === row.organization_name ? {
        ...item,
        official_url_status: "PUBLISHED",
        official_confirmed: true,
        manual_review_confirmed: true,
        source_status: "VERIFIED",
        official_recruitment_url: item.official_recruitment_url ?? item.registered_official_url,
      } : item));
      onNotify(`已确认发布${row.organization_name}官方招聘入口：新增 ${payload.summary?.entriesCreated ?? 0} 条；当前页面未刷新`);
    } catch (error) {
      onNotify(error instanceof Error ? error.message : "官方入口发布失败");
    }
  }
  const statusLabelFor = (status: string) => ({ CURRENT_RECRUITMENT: "当前有招聘", UPCOMING: "即将开始", OFFICIAL_SOURCE_FOUND: "已找到官方入口", NO_CURRENT_RECRUITMENT: "当前无招聘", ACCESS_FAILED: "访问失败", SOURCE_NOT_FOUND: "未找到官方入口", NEEDS_REVIEW: "待人工复核", NOT_CHECKED: "未检查" } as Record<string, string>)[status] ?? status;
  return <div className="admin-section target-embedded"><div className="admin-panel-heading"><div><span className="section-kicker">TARGET ORGANIZATIONS</span><h2>目标单位与官方入口</h2><p>在运营总览直接维护目标单位。打开官方招聘网站核对后，可逐家提交人工核验，再确认发布入口；目标名单本身不等于招聘岗位。</p></div><div className="admin-heading-actions"><a className="secondary-button" href="/api/admin/initial-sync/export?kind=target-100">下载逐家报告</a><button className="primary-button" disabled={auditRunning} onClick={runTargetAudit}>{auditRunning ? "100家官方核验执行中…" : "执行100家官方核验"} <span>→</span></button></div></div><div className="target-summary"><div><strong>{organizationsSeed.length}</strong><span>目标单位</span></div><div><strong>{counts.P0}</strong><span>P0首批调研</span></div><div><strong>{auditProgress?.completed ?? 0}</strong><span>已完成检查</span></div><div><strong>{auditProgress?.officialSourceFound ?? dataSourcesSeed.filter((item) => item.officialConfirmed).length}</strong><span>官方入口确认</span></div><div><strong>{auditProgress?.currentRecruitment ?? 0}</strong><span>当前有招聘</span></div><div><strong>{auditProgress?.notChecked ?? 100}</strong><span>未检查</span></div></div>{auditReport && <div className="coverage-batch-report"><div className="coverage-batch-note">本次实际处理 {auditReport.processed} 家：当前处理 {auditReport.currentRecruitment}、即将开始 {auditReport.upcoming}、官方入口 {auditReport.officialSourceFound}、当前无招聘 {auditReport.noCurrentRecruitment}、访问失败 {auditReport.accessFailed}、未找到官方入口 {auditReport.sourceNotFound}、待复核 {auditReport.needsReview}；raw {auditReport.rawInserted}、staging {auditReport.stagingInserted}、正式新增 {auditReport.formalAdded}、重复 {auditReport.duplicate}、更新 {auditReport.updated}。</div></div>}<div className="admin-filter-bar"><div className="admin-search"><span>⌕</span><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索单位、简称或行业" /></div>{["全部", "P0", "P1", "P2"].map((item) => <button key={item} className={priority === item ? "active" : ""} onClick={() => setPriority(item)}>{item}</button>)}</div><div className="target-table"><div className="target-table-head"><span>单位</span><span>类型 / 行业</span><span>优先级</span><span>真实核验状态</span><span>企业官方招聘URL</span><span>操作</span></div>{visible.map((organization) => { const source = sourceByOrganization.get(organization.name); const audit = auditByOrganization.get(organization.name); const status = audit?.current_recruitment_status ?? "NOT_CHECKED"; const officialUrl = audit?.official_recruitment_url ?? source?.sourceUrl ?? null; const manuallyConfirmed = Boolean(audit?.manual_review_confirmed); const isReviewQueued = Boolean(audit?.manual_review_requested) && !manuallyConfirmed; const displayStatus = officialUrl && !manuallyConfirmed ? "NEEDS_REVIEW" : status; return <div className="target-table-row" key={organization.name}><span><strong>{organization.name}</strong><small>{organization.shortName}</small></span><span>{organization.organizationType}<small>{organization.industry}</small></span><span className={`priority-pill ${organization.priority.toLowerCase()}`}>{organization.priority}</span><span><b className={`source-status ${displayStatus === "CURRENT_RECRUITMENT" ? "verified" : "pending"}`}><i />{officialUrl && !manuallyConfirmed ? "待你审核" : statusLabelFor(displayStatus)}</b><small>{officialUrl && !manuallyConfirmed ? "请打开官网核对后提交" : (audit?.failure_type ?? (audit?.notes || source?.sourceStatus || "尚未执行"))}</small></span><span>{officialUrl ? <><a className="target-url-link" href={officialUrl} target="_blank" rel="noreferrer">打开官方招聘网站 ↗</a><small>{officialUrl}</small></> : <small>未登记官方URL</small>}</span><span className="target-actions">{officialUrl && audit && !manuallyConfirmed && !isReviewQueued && <button className="primary-button" onClick={() => requestTargetReview(audit)}>提交人工核验</button>}{officialUrl && audit && !manuallyConfirmed && isReviewQueued && <button className="primary-button" onClick={() => publishOfficialEntry(audit)}>确认发布入口</button>}{manuallyConfirmed && <span className="success-tag">已人工确认发布</span>}<button className="text-button" onClick={() => onNotify(officialUrl ? "请先打开官方招聘网站核对，提交人工核验后再确认发布入口" : "请先到来源管理补充官方招聘URL")}>核对说明</button></span></div>; })}</div></div>;
}

function BrandSettings({ brand, onSave, onNotify }: { brand: BrandConfig; onSave: (brand: BrandConfig) => void; onNotify: (message: string) => void }) {
  const [draft, setDraft] = useState<BrandConfig>(brand);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function save() {
    setSaving(true);
    setError("");
    try {
      const response = await fetch("/api/site-config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ brand: draft }),
      });
      const payload = await response.json().catch(() => ({})) as { ok?: boolean; brand?: BrandConfig; error?: string };
      if (!response.ok || !payload.ok || !payload.brand) throw new Error(payload.error ?? "站点配置保存失败");
      setDraft(payload.brand);
      onSave(payload.brand);
      onNotify("站点配置已保存到数据库，前台已同步");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "站点配置保存失败";
      setError(message);
      onNotify(message);
    } finally {
      setSaving(false);
    }
  }
  return <div className="admin-section"><div className="admin-panel-heading"><div><span className="section-kicker">SYSTEM CONFIGURATION</span><h2>站点品牌配置</h2><p>名称、Logo、首页标题和宣传文案通过配置管理，保存后同步到前台。</p></div><span className="safe-collection-badge">默认值可随时恢复</span></div><div className="brand-settings"><div className="surface brand-settings-card"><span className="section-kicker">BRAND SETTINGS</span><h3>产品对外信息</h3><p>保存后写入数据库 system_configs，前台立即生效。</p><div className="brand-form-grid"><label className="field"><span>产品名称</span><input value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></label><label className="field"><span>Logo文字</span><input value={draft.logoText} onChange={(event) => setDraft({ ...draft, logoText: event.target.value })} maxLength={3} /></label><label className="field"><span>当前服务届别</span><input value={draft.edition} onChange={(event) => setDraft({ ...draft, edition: event.target.value })} /></label><label className="field"><span>首页主标题</span><input value={draft.homeTitle} onChange={(event) => setDraft({ ...draft, homeTitle: event.target.value })} /></label><label className="field"><span>首页副标题 / 宣传文案</span><textarea value={draft.homeSubtitle} onChange={(event) => setDraft({ ...draft, homeSubtitle: event.target.value })} /></label><label className="field"><span>平台免责声明</span><textarea value={draft.disclaimer} onChange={(event) => setDraft({ ...draft, disclaimer: event.target.value })} /></label></div><div className="brand-form-actions">{error && <span className="danger-copy">{error}</span>}<button className="secondary-button" onClick={() => setDraft(siteConfig)}>恢复默认</button><button className="primary-button" onClick={() => void save()} disabled={saving}>{saving ? "保存中…" : "保存配置"} <span>✓</span></button></div></div><div className="brand-preview"><span>LIVE PREVIEW</span><div className="preview-logo">{draft.logoText}</div><h3>{draft.homeTitle}</h3><p>{draft.homeSubtitle}</p><div className="config-row"><span>站点名称</span><strong>{draft.name}</strong></div><div className="config-row"><span>当前版本</span><strong>{draft.edition}</strong></div><div className="config-row"><span>数据策略</span><strong>真实数据 · 官方来源 + 人工核验</strong></div></div></div></div>;
}

function AdminOverview({ projects, pendingReview, openTasks, onTab, onOpen, onNotify, onReviewSources }: { projects: Project[]; pendingReview: number; openTasks: number; onTab: (tab: AdminTab) => void; onOpen: (project: Project) => void; onNotify: (message: string) => void; onReviewSources: () => void }) {
  const [sourceStats, setSourceStats] = useState<AdminSourceStats>({});
  useEffect(() => {
    fetch("/api/admin/source-directory").then((response) => response.json() as Promise<{ ok?: boolean; stats?: AdminSourceStats }>).then((payload) => { if (payload.ok) setSourceStats(payload.stats ?? {}); }).catch(() => undefined);
  }, []);
  const totalSources = sourceStats.total ?? 0;
  const healthySources = (sourceStats.verified ?? 0) + (sourceStats.autoAllowed ?? 0) + (sourceStats.active ?? 0);
  const healthScore = totalSources ? Math.round((healthySources / totalSources) * 100) : 0;
  const sourceCounts = [
    { level: "重点企业", count: sourceStats.enterprise ?? 0 },
    { level: "央企", count: sourceStats.centralSoe ?? 0 },
    { level: "地方国企", count: sourceStats.localSoe ?? 0 },
    { level: "国考 / 省考", count: sourceStats.nationalAndProvincial ?? 0 },
  ];
  const sourceSummary = totalSources ? `${totalSources}个来源 · ${sourceStats.verified ?? 0}个已核验` : "暂无来源数据";
  return <>
    <div className="admin-kpis">
      <div><span>已发布招聘</span><strong>{projects.length}</strong><small>全部经过管理员确认</small></div>
      <div><span>已核验来源</span><strong>{sourceStats.verified ?? 0}</strong><small>可同步官方入口</small></div>
      <button className="admin-kpi-card review-kpi" onClick={onReviewSources} aria-label="查看待人工核验来源"><span>待人工核验</span><strong>{String(sourceStats.needsReview ?? pendingReview).padStart(2, "0")}</strong><small className="warning">点击查看并处理</small></button>
      <div><span>当前有招聘</span><strong>{sourceStats.activeRecruitment ?? 0}</strong><small>{sourceSummary}</small></div>
    </div>
    <button className="admin-review-callout" onClick={onReviewSources}><span className="review-callout-icon">!</span><span className="review-callout-copy"><strong>待人工核验队列</strong><small>{sourceStats.needsReview === undefined ? "正在读取来源状态…" : `${sourceStats.needsReview} 条来源尚未完成人工确认，暂不允许直接发布`}</small></span><b>进入处理 <span>→</span></b></button>
    <div className="admin-process-banner"><div className="process-icon">⌁</div><div><strong>校招数据处理链路</strong><p>目标单位 → 官方招聘URL → 你打开核对 → 确认发布入口 → 前台招聘信息</p></div><span>不会自动覆盖已发布信息</span></div>
    <TargetOrganizationDirectory onNotify={onNotify} />
    <div className="admin-grid">
      <div className="surface admin-table"><div className="surface-heading"><div><span className="section-kicker">PROJECT MANAGEMENT</span><h3>最近更新的招聘项目</h3></div><button className="more-button" onClick={() => onTab("published")}>查看正式招聘 <span>→</span></button></div><div className="table-head"><span>项目</span><span>状态</span><span>来源</span><span>最近核验</span><span>操作</span></div>{projects.slice(0, 7).map((project) => <button className="table-row" key={project.id} onClick={() => onOpen(project)}><span className="table-project"><i className={`company-mark micro ${project.logoTone}`}>{project.shortName.slice(0, 1)}</i><span><strong>{project.title.replace("2027届", "")}</strong><small>{project.company} · {project.batch}</small></span></span><span className={`status-text ${project.status}`}>{project.displayType === "OFFICIAL_RECRUITMENT_ENTRY" ? "官方入口" : statusLabel[project.status]}</span><span className="source-cell">{project.sourceLevel}<small>{project.sourceName}</small></span><span className="verify-cell">{formatDate(project.verifiedAt)}</span><span className="row-more">•••</span></button>)}</div>
      <div className="admin-side"><div className="surface source-health"><div className="surface-heading"><div><span className="section-kicker">SOURCE HEALTH</span><h3>来源健康度</h3></div><span className="health-score">{healthScore}%</span></div>{sourceCounts.map(({ level, count }) => <div className="health-line" key={level}><span>{level} · 来源登记</span><b>{count}</b><i><em style={{ width: totalSources ? `${Math.round((count / totalSources) * 100)}%` : "0%" }} /></i></div>)}</div><div className="surface admin-shortcuts"><span className="section-kicker">QUICK ACTIONS</span><h3>下一步</h3><button onClick={() => onTab("pending-sources")}><span>!</span>处理待人工核验 <b>{sourceStats.needsReview ?? 0}</b></button><button onClick={() => onTab("review")}><span>✓</span>处理新发现 <b>→</b></button><button onClick={() => onTab("sources")}><span>◎</span>管理来源状态 <b>→</b></button><button onClick={() => onTab("imports")}><span>▤</span>导入招聘Excel <b>→</b></button><button onClick={() => onTab("corrections")}><span>✎</span>处理用户纠错 <b>→</b></button></div></div>
    </div>
  </>;
}

type AdminSourceRow = {
  id: string;
  name: string;
  company: string;
  organizationType: string;
  region: string;
  category: string | null;
  sourceType: string | null;
  level: string;
  sourceUrl: string | null;
  sourceDomain: string | null;
  status: string;
  discoveryStatus: string;
  officialUrlStatus: "UNREGISTERED" | "REGISTERED" | "PUBLISHED";
  officialUrlRegisteredAt: string | null;
  officialUrlPublishedAt: string | null;
  officialConfirmed: boolean;
  automationAllowed: boolean;
  requiresManualReview: boolean;
  crawlStrategy: string | null;
  lastCheckedAt: string | null;
  lastVerifiedAt: string | null;
  nextCheckAt: string | null;
  lastSuccessfulCollectedAt: string | null;
  failureCount: number;
  lastError: string | null;
  recruitmentLinkStatus: string;
  opportunityCount: number;
  priority: string;
  note: string;
};

type AdminSourceStats = Record<string, number>;

function SourceManagement({ onNotify, initialFilter }: { onNotify: (message: string) => void; initialFilter?: string }) {
  const [rows, setRows] = useState<AdminSourceRow[]>([]);
  const [stats, setStats] = useState<AdminSourceStats>({});
  const [filter, setFilter] = useState(initialFilter ?? "全部");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [selectedForVerification, setSelectedForVerification] = useState<AdminSourceRow | null>(null);
  const [verificationChecks, setVerificationChecks] = useState({ officialOwner: false, publicAccess: false, recruitmentEntry: false });
  const [recruitmentLinkStatus, setRecruitmentLinkStatus] = useState("OFFICIAL_ENTRY_ONLY");
  const [verificationUrl, setVerificationUrl] = useState("");
  const [savingOfficialUrl, setSavingOfficialUrl] = useState(false);
  const [candidateSyncRunning, setCandidateSyncRunning] = useState(false);
  const [agentFaSyncRunning, setAgentFaSyncRunning] = useState(false);
  const verificationMode = initialFilter === "NEEDS_REVIEW";

  async function refresh() {
    setLoading(true);
    try {
      const response = await fetch("/api/admin/source-directory");
      const payload = await response.json() as { ok?: boolean; sourceRows?: AdminSourceRow[]; stats?: AdminSourceStats; error?: string };
      if (!response.ok || !payload.ok) throw new Error(payload.error ?? "来源管理读取失败");
      setRows(Array.isArray(payload.sourceRows) ? payload.sourceRows : []);
      setStats(payload.stats ?? {});
    } catch (error) {
      onNotify(error instanceof Error ? error.message : "来源管理读取失败");
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => { void refresh(); }, []);
  useEffect(() => { setFilter(initialFilter ?? "全部"); }, [initialFilter]);

  async function action(sourceId: string, actionName: string, successMessage: string, details?: { recruitmentLinkStatus?: string; sourceUrl?: string }) {
    try {
      const response = await fetch("/api/admin/source-directory/actions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceId, action: actionName, ...details }) });
      const payload = await response.json() as { ok?: boolean; error?: string };
      if (!response.ok || !payload.ok) throw new Error(payload.error ?? "来源操作失败");
      onNotify(successMessage);
      await refresh();
    } catch (error) {
      onNotify(error instanceof Error ? error.message : "来源操作失败");
    }
  }

  function openVerification(source: AdminSourceRow) {
    setSelectedForVerification(source);
    setVerificationChecks({ officialOwner: false, publicAccess: false, recruitmentEntry: false });
    setRecruitmentLinkStatus(source.recruitmentLinkStatus === "NEEDS_REVIEW" ? "OFFICIAL_ENTRY_ONLY" : source.recruitmentLinkStatus);
    setVerificationUrl(source.sourceUrl ?? "");
  }

  function validHttpUrl(value: string) {
    try {
      const url = new URL(value.trim());
      return ["http:", "https:"].includes(url.protocol);
    } catch {
      return false;
    }
  }

  async function saveVerificationUrl() {
    if (!selectedForVerification || !validHttpUrl(verificationUrl)) {
      onNotify("请填写以 http:// 或 https:// 开头的官方招聘网站URL");
      return;
    }
    const normalizedUrl = new URL(verificationUrl.trim()).toString();
    setSavingOfficialUrl(true);
    try {
      const response = await fetch("/api/admin/source-directory/actions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceId: selectedForVerification.id, action: "set_url", sourceUrl: normalizedUrl }) });
      const payload = await response.json() as { ok?: boolean; error?: string; officialUrlStatus?: string };
      if (!response.ok || !payload.ok) throw new Error(payload.error ?? "官方URL登记失败");
      const registeredAt = new Date().toISOString();
      const sourceDomain = new URL(normalizedUrl).hostname;
      setRows((currentRows) => currentRows.map((row) => row.id === selectedForVerification.id ? { ...row, sourceUrl: normalizedUrl, sourceDomain, officialUrlStatus: "REGISTERED", officialUrlRegisteredAt: registeredAt, officialConfirmed: false, status: "NEEDS_REVIEW", discoveryStatus: "NEEDS_REVIEW", recruitmentLinkStatus: "NEEDS_REVIEW" } : row));
      setSelectedForVerification((current) => current ? { ...current, sourceUrl: normalizedUrl, sourceDomain, officialUrlStatus: "REGISTERED", officialUrlRegisteredAt: registeredAt, officialConfirmed: false, status: "NEEDS_REVIEW", discoveryStatus: "NEEDS_REVIEW", recruitmentLinkStatus: "NEEDS_REVIEW" } : current);
      setVerificationUrl(normalizedUrl);
      onNotify("官方URL已登记，可直接打开并继续核验；页面未刷新");
    } catch (error) {
      onNotify(error instanceof Error ? error.message : "官方URL登记失败");
    } finally {
      setSavingOfficialUrl(false);
    }
  }

  async function confirmVerification() {
    if (!selectedForVerification) return;
    if (selectedForVerification.officialUrlStatus !== "REGISTERED" || !selectedForVerification.sourceUrl || !validHttpUrl(verificationUrl)) {
      onNotify("该来源没有官方URL，不能确认发布；请先补充官方招聘网站");
      return;
    }
    if (!Object.values(verificationChecks).every(Boolean)) {
      onNotify("请先完成三项人工核验确认");
      return;
    }
    try {
      const response = await fetch("/api/admin/source-directory/actions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sourceId: selectedForVerification.id, action: "verify_and_publish", recruitmentLinkStatus }),
      });
      const payload = await response.json() as { ok?: boolean; error?: string; summary?: { entriesCreated?: number } };
      if (!response.ok || !payload.ok) throw new Error(payload.error ?? "官方入口发布失败");

      // 只更新当前来源卡片和本地统计，不重新读取整张列表，保留筛选和滚动位置。
      const publishedAt = new Date().toISOString();
      setRows((currentRows) => currentRows.map((row) => row.id === selectedForVerification.id ? {
        ...row,
        officialUrlStatus: "PUBLISHED",
        officialUrlPublishedAt: publishedAt,
        officialConfirmed: true,
        status: "VERIFIED",
        discoveryStatus: "VERIFIED",
        lastVerifiedAt: publishedAt,
        recruitmentLinkStatus,
        opportunityCount: payload.summary?.entriesCreated ? Math.max(row.opportunityCount, 1) : row.opportunityCount,
      } : row));
      setStats((currentStats) => ({
        ...currentStats,
        verified: (currentStats.verified ?? 0) + 1,
        needsReview: Math.max(0, (currentStats.needsReview ?? 0) - 1),
      }));
      setSelectedForVerification(null);
      onNotify("已确认并发布该来源的官方招聘入口；当前页面未刷新");
    } catch (error) {
      onNotify(error instanceof Error ? error.message : "官方入口发布失败");
    }
  }

  async function syncVerified() {
    try {
      const response = await fetch("/api/admin/source-directory/actions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "sync_all" }) });
      const payload = await response.json() as { ok?: boolean; error?: string; summary?: { verifiedSources: number; activeRecruitment: number; officialEntryOnly: number; entriesCreated: number; entriesUpdated: number } };
      if (!response.ok || !payload.ok) throw new Error(payload.error ?? "已核验来源同步失败");
      const summary = payload.summary;
      onNotify(`已核验来源同步完成：${summary?.entriesCreated ?? 0} 条官方入口新增，${summary?.entriesUpdated ?? 0} 条更新`);
      await refresh();
    } catch (error) {
      onNotify(error instanceof Error ? error.message : "已核验来源同步失败");
    }
  }

  async function addCandidateUrls() {
    setCandidateSyncRunning(true);
    try {
      const response = await fetch("/api/admin/source-directory", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode: "add_candidate_urls" }) });
      const payload = await response.json() as { ok?: boolean; error?: string; summary?: { added: number; protected: number; conflicts: number; missing: number; pendingAfter: number } };
      if (!response.ok || !payload.ok) throw new Error(payload.error ?? "候选官网补充失败");
      const summary = payload.summary;
      onNotify(`已补充 ${summary?.added ?? 0} 条候选官网到待人工核验；${summary?.missing ?? 0} 条暂未匹配，当前待核验 ${summary?.pendingAfter ?? 0} 条`);
      await refresh();
    } catch (error) {
      onNotify(error instanceof Error ? error.message : "候选官网补充失败");
    } finally {
      setCandidateSyncRunning(false);
    }
  }

  async function syncAgentFaSources() {
    setAgentFaSyncRunning(true);
    try {
      const response = await fetch("/api/admin/source-directory", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode: "sync_agent_fa_sources" }) });
      const payload = await response.json() as { ok?: boolean; error?: string; summary?: { sourceRecords: number; validRecords: number; insertedOrganizations: number; insertedSources: number; skippedExistingUrls: number; skippedExistingNames: number; skippedBatchDuplicates: number; skippedInvalidUrls: number } };
      if (!response.ok || !payload.ok) throw new Error(payload.error ?? "Agent-fa 来源同步失败");
      const summary = payload.summary;
      onNotify(`Agent-fa 同步完成：读取 ${summary?.sourceRecords ?? 0} 条，新增 ${summary?.insertedSources ?? 0} 条待核验来源；重复URL ${summary?.skippedExistingUrls ?? 0}，重复名称 ${summary?.skippedExistingNames ?? 0}，未写入正式招聘`);
      await refresh();
    } catch (error) {
      onNotify(error instanceof Error ? error.message : "Agent-fa 来源同步失败");
    } finally {
      setAgentFaSyncRunning(false);
    }
  }

  const visible = rows.filter((row) => {
    const textMatch = !query.trim() || `${row.name} ${row.company} ${row.region} ${row.sourceDomain ?? ""}`.toLowerCase().includes(query.trim().toLowerCase());
    return textMatch && (filter === "全部" || row.status === filter || row.level === filter || row.recruitmentLinkStatus === filter);
  });
  const statusOptions = ["全部", "VERIFIED", "NEEDS_REVIEW", "ACCESS_FAILED", "AUTO_ALLOWED", "MANUAL_ONLY", "DISABLED", "HAS_ACTIVE_RECRUITMENT", "OFFICIAL_ENTRY_ONLY"];
  const label = (status: string) => ({ VERIFIED: "已核验", NEEDS_REVIEW: "待人工核验", ACCESS_FAILED: "访问失败", AUTO_ALLOWED: "允许自动采集", MANUAL_ONLY: "人工维护", DISABLED: "已停用", DISCOVERED: "已发现", ACTIVE: "有效", HAS_ACTIVE_RECRUITMENT: "当前有招聘", OFFICIAL_ENTRY_ONLY: "仅官方入口", UPCOMING_RECRUITMENT: "即将开始" } as Record<string, string>)[status] ?? status;
  return <div className="admin-section">
    <div className="admin-panel-heading"><div><span className="section-kicker">SOURCE OPERATIONS</span><h2>{verificationMode ? "待人工核验" : "来源管理"}</h2><p>{verificationMode ? "逐条打开官方页面，确认来源身份、公开可访问性和招聘入口，再由你确认发布官方入口。" : "来源目录、官方入口、核验状态和采集策略统一在后台维护；普通用户不会看到这些审计字段。"}</p></div><div className="admin-heading-actions"><button className="secondary-button" disabled={agentFaSyncRunning} onClick={syncAgentFaSources}>{agentFaSyncRunning ? "Agent-fa同步中…" : "同步 Agent-fa 新来源"}</button><button className="secondary-button" disabled={candidateSyncRunning} onClick={addCandidateUrls}>{candidateSyncRunning ? "补充中…" : "补充候选官网到待审核"}</button><button className="secondary-button" onClick={syncVerified}>同步已核验来源到招聘信息</button><button className="primary-button" onClick={() => onNotify("新增来源请先登记官方URL，再进入人工核验")}>＋ 登记来源</button></div></div>
    <div className="admin-kpis source-kpis"><div><span>已登记来源</span><strong>{stats.total ?? 0}</strong><small>数据库来源档案</small></div><div><span>已核验</span><strong>{stats.verified ?? 0}</strong><small>可进入官方入口</small></div><div className={verificationMode ? "review-kpi" : ""}><span>待人工核验</span><strong>{stats.needsReview ?? 0}</strong><small>{verificationMode ? "当前列表" : "不得直接发布"}</small></div><div><span>访问失败</span><strong>{stats.accessFailed ?? 0}</strong><small>创建复核任务</small></div><div><span>允许自动采集</span><strong>{stats.autoAllowed ?? 0}</strong><small>仍需人工审核</small></div><div><span>人工维护</span><strong>{stats.manualOnly ?? 0}</strong><small>不自动抓取</small></div></div>
    {verificationMode && <div className="source-verification-guide"><strong>核验顺序</strong><span>①打开官方招聘网站</span><span>②确认官方主体</span><span>③确认无需登录即可访问</span><span>④判断当前招聘状态</span><small>完成后点击“确认发布官方入口”；具体招聘项目仍需进入“待审核”后再发布。</small></div>}
    <div className="admin-filter-bar"><div className="admin-search"><span>⌕</span><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索来源、企业、地区或域名" /></div>{statusOptions.map((item) => <button key={item} className={filter === item ? "active" : ""} onClick={() => setFilter(item)}>{item === "全部" ? item : label(item)}</button>)}</div>
    {loading ? <div className="surface empty-state"><h3>正在读取数据库来源</h3><p>只显示已登记到生产库的真实来源。</p></div> : <div className="source-card-list">
      {visible.length ? visible.map((source) => {
        const selected = selectedForVerification?.id === source.id ? selectedForVerification : null;
        return <article className="source-card" key={source.id}>
          <div className="source-card-top"><div><span className={`source-level-badge level-${source.level.slice(0, 1)}`}>{source.level}</span><strong>{source.name}</strong><small>{source.company} · {source.organizationType} · {source.region}</small></div><span className={`source-status ${source.status === "VERIFIED" || source.status === "AUTO_ALLOWED" ? "live" : source.status === "ACCESS_FAILED" ? "paused" : "pending"}`}><i />{label(source.status)}</span></div>
          <div className="source-card-grid"><div><span>来源类型</span><strong>{source.sourceType ?? "官方来源"}</strong></div><div><span>招聘联动</span><strong>{label(source.recruitmentLinkStatus)}</strong></div><div><span>官方入口</span><strong>{source.officialConfirmed ? "已确认" : "待确认"}</strong></div><div><span>采集策略</span><strong>{source.crawlStrategy ?? "人工维护"}</strong></div><div><span>最近检查</span><strong>{source.lastCheckedAt ? formatDate(source.lastCheckedAt) : "未检查"}</strong></div><div><span>最近核验</span><strong>{source.lastVerifiedAt ? formatDate(source.lastVerifiedAt) : "未核验"}</strong></div><div><span>正式招聘</span><strong>{source.opportunityCount} 条</strong></div><div><span>失败次数</span><strong>{source.failureCount}</strong></div></div>
          <div className="source-card-footer"><span>备注：{source.lastError ?? source.note ?? "无"}{source.sourceUrl && <a href={source.sourceUrl} target="_blank" rel="noreferrer">打开官方入口 ↗</a>}</span><div className="source-action-row">{verificationMode && <button className="primary-button" onClick={() => openVerification(source)}>开始核验</button>}{!verificationMode && source.status !== "VERIFIED" && <button className="secondary-button" onClick={() => action(source.id, "verify", "已标记为官方来源，等待同步")}>标记官方</button>}{!verificationMode && source.status === "VERIFIED" && <button className="secondary-button" onClick={() => action(source.id, "unverify", "已取消官方核验，来源回到待复核")}>取消认证</button>}{!verificationMode && source.status === "VERIFIED" && <button className="secondary-button" onClick={() => action(source.id, "auto", "已允许自动巡检，但仍需人工审核")}>允许自动采集</button>}<button className="secondary-button" onClick={() => action(source.id, "manual", "已设为人工维护")}>人工维护</button><button className="primary-button" onClick={() => action(source.id, "scan", "已创建一次公开页面检查任务")}>立即扫描</button>{source.status !== "DISABLED" ? <button className="text-button danger-copy" onClick={() => action(source.id, "disable", "来源已停用")}>停用</button> : <button className="text-button" onClick={() => action(source.id, "enable", "来源已恢复，等待重新核验")}>启用</button>}</div></div>
          {selected && <div className="source-card-inline-verification"><div className="verification-url-editor"><label htmlFor="verification-url">官方招聘网站 URL</label><div><input id="verification-url" value={verificationUrl} onChange={(event) => setVerificationUrl(event.target.value)} placeholder="粘贴 https:// 开头的官方招聘网站" /><button className="secondary-button" disabled={savingOfficialUrl} onClick={saveVerificationUrl}>{savingOfficialUrl ? "登记中…" : selected.officialUrlStatus === "REGISTERED" ? "已登记官方URL ✓" : "登记为官方URL"}</button></div><small>{selected.officialUrlStatus === "REGISTERED" ? "官方URL已登记；完成下方三项人工核验后即可发布官方入口。" : "当前URL仅可访问，尚未登记为该企业官方URL，不能发布。"}</small></div><div className="source-verification-panel"><div><span className="section-kicker">MANUAL SOURCE CHECK</span><h3>核验：{selected.name}</h3><p>{selected.company} · {selected.region} · {selected.officialUrlStatus === "PUBLISHED" ? "已发布/已核验" : selected.officialUrlStatus === "REGISTERED" ? "已登记官方URL" : "未登记可访问URL"}</p></div><div className="verification-source-link">{selected.sourceUrl ? <><a href={selected.sourceUrl} target="_blank" rel="noreferrer">打开官方招聘网站 ↗</a><code>{selected.sourceUrl}</code></> : <span>未登记可访问URL</span>}</div><div className="verification-checklist"><label><input type="checkbox" checked={verificationChecks.officialOwner} onChange={(event) => setVerificationChecks((current) => ({ ...current, officialOwner: event.target.checked }))} /> 页面属于该企业、政府机关或招录主管部门</label><label><input type="checkbox" checked={verificationChecks.publicAccess} onChange={(event) => setVerificationChecks((current) => ({ ...current, publicAccess: event.target.checked }))} /> 页面可公开访问，未要求登录、验证码或绕过访问限制</label><label><input type="checkbox" checked={verificationChecks.recruitmentEntry} onChange={(event) => setVerificationChecks((current) => ({ ...current, recruitmentEntry: event.target.checked }))} /> 页面确实是招聘/招录入口，或能追溯到官方公告</label></div><label className="verification-result"><span>核验结果</span><select value={recruitmentLinkStatus} onChange={(event) => setRecruitmentLinkStatus(event.target.value)}><option value="OFFICIAL_ENTRY_ONLY">官方入口，当前未发现招聘</option><option value="HAS_ACTIVE_RECRUITMENT">已发现当前招聘</option><option value="UPCOMING_RECRUITMENT">已发现即将开始的招聘</option><option value="NO_CURRENT_RECRUITMENT">确认当前无招聘</option></select></label><div className="verification-panel-actions"><button className="secondary-button" onClick={() => setSelectedForVerification(null)}>取消</button><button className="primary-button" disabled={selected.officialUrlStatus !== "REGISTERED" || !Object.values(verificationChecks).every(Boolean)} onClick={confirmVerification}>{selected.officialUrlStatus === "PUBLISHED" ? "已发布/已核验" : "发布官方入口"} <span>✓</span></button></div></div></div>}
        </article>;
      }) : <div className="surface empty-state"><h3>没有匹配来源</h3><p>可以切换状态，或先从全国覆盖登记来源目录。</p></div>}
    </div>}
  </div>;
}

function CollectionCenter({ onNotify }: { onNotify: (message: string) => void }) {
  const [running, setRunning] = useState(false);
  const [report, setReport] = useState<{ sourceSummary?: { due: number; scanned: number; unchanged: number; changed: number; blocked: number; failed: number }; pipeline?: { rawInserted: number; stagingInserted: number; reviewTasksCreated: number; opportunitiesAutoPublished: number } } | null>(null);
  async function run() {
    setRunning(true);
    try {
      const response = await fetch("/api/admin/incremental-sync", { method: "POST" });
      const payload = await response.json() as { ok?: boolean; error?: string; sourceSummary?: typeof report extends { sourceSummary?: infer T } ? T : never; pipeline?: typeof report extends { pipeline?: infer T } ? T : never };
      if (!response.ok || !payload.ok) throw new Error(payload.error ?? "公开来源扫描失败");
      setReport({ sourceSummary: payload.sourceSummary, pipeline: payload.pipeline });
      onNotify("公开来源扫描完成：新增和变化已进入人工审核");
    } catch (error) {
      onNotify(error instanceof Error ? error.message : "公开来源扫描失败");
    } finally {
      setRunning(false);
    }
  }
  return <div className="admin-section"><div className="admin-panel-heading"><div><span className="section-kicker">COLLECTION PIPELINE</span><h2>招聘采集</h2><p>只访问公开内容；自动发现先写入 raw → staging → review，不直接覆盖正式招聘。</p></div><button className="primary-button" disabled={running} onClick={run}>{running ? "公开扫描中…" : "运行增量扫描"} <span>↻</span></button></div><div className="coverage-summary"><div><strong>{report?.sourceSummary?.due ?? 0}</strong><span>到期来源</span></div><div><strong>{report?.sourceSummary?.scanned ?? 0}</strong><span>已检查</span></div><div><strong>{report?.sourceSummary?.changed ?? 0}</strong><span>页面变化</span></div><div><strong>{report?.pipeline?.rawInserted ?? 0}</strong><span>原始新增</span></div><div><strong>{report?.pipeline?.stagingInserted ?? 0}</strong><span>暂存新增</span></div><div><strong>{report?.pipeline?.reviewTasksCreated ?? 0}</strong><span>待人工审核</span></div></div><div className="surface process-note"><strong>安全边界</strong><p>不会绕过登录、验证码、反爬或访问限制；被阻断的来源会记录失败状态并进入失败来源/任务中心。</p></div></div>;
}

type PublishedAdminOpportunity = {
  id: string;
  title: string;
  company: string;
  shortName: string;
  batch: string;
  displayType: "RECRUITMENT_PROJECT" | "OFFICIAL_RECRUITMENT_ENTRY";
  opportunityType: string | null;
  recruitmentSeason: string | null;
  sourceName: string;
  sourceLevel: string;
  sourceUrl: string | null;
  announcementUrl: string | null;
  applicationUrl: string | null;
  officialUrl: string | null;
  publicationStatus: string;
  verificationStatus: string;
  officialPageStatus: string;
  lastVerifiedAt: string | null;
  updatedAt: string | null;
  offlineReason: string | null;
  offlineAt: string | null;
  offlineBy: string | null;
  isDemo: boolean;
};

const OFFLINE_REASON_OPTIONS = ["招聘已结束", "官方链接失效", "招聘信息有误", "重复招聘", "企业撤回", "管理员手动下架", "其他"];
const PERMANENT_DELETE_REASON_OPTIONS = ["重复招聘", "测试数据", "明显错误数据"];

type PublicationFilter = "all" | "published" | "offline" | "pending_review" | "draft";
type VerificationFilter = "all" | "verified" | "pending" | "failed";

const PUBLICATION_FILTERS: Array<{ value: PublicationFilter; label: string }> = [
  { value: "all", label: "全部" },
  { value: "published", label: "已发布" },
  { value: "offline", label: "已下架" },
  { value: "pending_review", label: "待审核" },
  { value: "draft", label: "草稿" },
];

function publicationMeta(status: string) {
  if (status === "published") return { label: "已发布", className: "published" };
  if (["offline", "withdrawn"].includes(status)) return { label: "已下架", className: "offline" };
  if (status === "draft") return { label: "草稿", className: "draft" };
  if (status === "rejected") return { label: "已驳回", className: "rejected" };
  return { label: "待审核", className: "pending" };
}

function matchesPublicationFilter(status: string, filter: PublicationFilter) {
  if (filter === "all") return true;
  if (filter === "offline") return ["offline", "withdrawn"].includes(status);
  if (filter === "pending_review") return ["pending_review", "approved"].includes(status);
  return status === filter;
}

function verificationMeta(item: PublishedAdminOpportunity) {
  if (["failed", "unreachable", "access_failed", "invalid"].includes(item.verificationStatus) || ["failed", "unreachable", "inaccessible"].includes(item.officialPageStatus)) {
    return { label: "核验失败", className: "failed" };
  }
  if (item.verificationStatus === "verified" || ["accessible", "可访问"].includes(item.officialPageStatus)) {
    return { label: "已核验", className: "verified" };
  }
  return { label: "待核验", className: "pending" };
}

function sourceLevelToken(value: string) {
  const token = value.toUpperCase().match(/[ABCD]/)?.[0];
  return token ?? "—";
}

function sourceDisplayName(item: PublishedAdminOpportunity) {
  if (item.sourceName && item.sourceName !== "官方来源") return item.sourceName;
  try {
    const url = new URL(item.sourceUrl ?? item.officialUrl ?? "");
    return url.hostname.replace(/^www\./, "");
  } catch {
    return "暂无来源";
  }
}

function recruitmentTypeLabel(item: PublishedAdminOpportunity) {
  const typeMap: Record<string, string> = {
    ENTERPRISE_CAMPUS: "校园招聘",
    CENTRAL_SOE: "央企招聘",
    LOCAL_SOE: "国企招聘",
    NATIONAL_CIVIL_SERVICE: "国考",
    PROVINCIAL_CIVIL_SERVICE: "省考",
    SELECTED_GRADUATE: "选调生",
    PUBLIC_INSTITUTION: "事业单位",
    MILITARY_CIVILIAN: "军队文职",
    BANK_CAMPUS: "银行校招",
  };
  if (item.opportunityType && typeMap[item.opportunityType]) return typeMap[item.opportunityType];
  if (["AUTUMN", "秋招", "秋季招聘"].includes(item.recruitmentSeason ?? "")) return "秋招";
  if (["SPRING", "春招", "春季招聘"].includes(item.recruitmentSeason ?? "")) return "春招";
  return item.displayType === "OFFICIAL_RECRUITMENT_ENTRY" ? "官方入口" : "校园招聘";
}

function compactDateTime(value: string | null) {
  if (!value) return "未更新";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "未更新";
  return new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(date);
}

function compactDate(value: string | null) {
  if (!value) return "未核验";
  return compactDateTime(value).split(" ")[0] ?? "未核验";
}

function PublishedCenter({ onNotify }: { onNotify: (message: string) => void }) {
  const [items, setItems] = useState<PublishedAdminOpportunity[]>([]);
  const [publicationFilter, setPublicationFilter] = useState<PublicationFilter>("published");
  const [verificationFilter, setVerificationFilter] = useState<VerificationFilter>("all");
  const [sourceFilter, setSourceFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState(false);
  const [modal, setModal] = useState<{ kind: "offline" | "delete"; ids: string[]; title: string; opportunityTitle?: string; reason: string } | null>(null);

  const activeItems = items.filter((item) => item.publicationStatus === "published");
  const offlineItems = items.filter((item) => ["offline", "withdrawn"].includes(item.publicationStatus));
  const pendingItems = items.filter((item) => ["pending_review", "approved"].includes(item.publicationStatus));
  const draftItems = items.filter((item) => item.publicationStatus === "draft");
  const baseVisible = useMemo(() => items.filter((item) => {
    if (!matchesPublicationFilter(item.publicationStatus, publicationFilter)) return false;
    const verification = verificationMeta(item);
    if (verificationFilter !== "all" && verification.className !== verificationFilter) return false;
    if (sourceFilter !== "all" && sourceLevelToken(item.sourceLevel) !== sourceFilter) return false;
    return true;
  }), [items, publicationFilter, verificationFilter, sourceFilter]);
  const visible = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    if (!normalizedQuery) return baseVisible;
    return baseVisible.filter((item) => [item.title, item.company, item.shortName, item.batch, item.sourceName, sourceDisplayName(item), item.sourceLevel].join(" ").toLowerCase().includes(normalizedQuery));
  }, [baseVisible, query]);
  const selectedVisible = visible.filter((item) => selectedIds.includes(item.id));

  async function refresh() {
    setLoading(true);
    try {
      const response = await fetch("/api/admin/opportunities?status=all", { cache: "no-store" });
      const payload = await response.json() as { ok?: boolean; items?: PublishedAdminOpportunity[]; error?: string };
      if (!response.ok || !payload.ok) throw new Error(payload.error ?? "正式招聘读取失败");
      setItems(Array.isArray(payload.items) ? payload.items : []);
    } catch (error) {
      onNotify(error instanceof Error ? error.message : "正式招聘读取失败");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void refresh(); }, []);

  useEffect(() => {
    if (!modal) return;
    function handleEscape(event: KeyboardEvent) {
      if (event.key === "Escape" && !actionLoading) setModal(null);
    }
    window.addEventListener("keydown", handleEscape);
    return () => window.removeEventListener("keydown", handleEscape);
  }, [modal, actionLoading]);

  function toggleSelected(id: string) {
    setSelectedIds((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id]);
  }

  function toggleAll() {
    const visibleIds = visible.map((item) => item.id);
    setSelectedIds((current) => visibleIds.every((id) => current.includes(id)) ? current.filter((id) => !visibleIds.includes(id)) : [...new Set([...current, ...visibleIds])]);
  }

  async function submitAction(action: "offline" | "restore" | "delete" | "reverify", ids: string[], reason?: string) {
    if (actionLoading) return;
    setActionLoading(true);
    try {
      const response = await fetch("/api/admin/opportunities", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, opportunityIds: ids, reason }) });
      const payload = await response.json() as { ok?: boolean; error?: string; updatedCount?: number; updatedIds?: string[]; skippedCount?: number; skipped?: string[] };
      if (!response.ok || !payload.ok) {
        const messages: Record<string, string> = {
          admin_authentication_required: "当前账号没有管理员权限，无法执行此操作。",
          offline_reason_required: "请选择下架原因后再提交。",
          permanent_delete_reason_not_allowed: "永久删除仅允许用于重复、测试或明显错误数据。",
          opportunity_ids_required: "没有找到要操作的招聘记录。",
          moderation_no_effect: action === "offline" ? "下架未生效，未找到可更新的招聘记录，请刷新后重试。" : "招聘状态未更新，请检查当前记录状态。",
        };
        throw new Error(messages[payload.error ?? ""] ?? payload.error ?? "正式招聘操作失败，请稍后重试");
      }

      // Reflect a successful server mutation immediately. The following
      // refresh reconciles timestamps and operator details from the database,
      // so the list never depends on a full browser reload.
      const idSet = new Set(payload.updatedIds?.length ? payload.updatedIds : payload.updatedCount === ids.length ? ids : []);
      if (action === "delete") setItems((current) => current.filter((item) => !idSet.has(item.id)));
      if (action === "offline") setItems((current) => current.map((item) => idSet.has(item.id) ? { ...item, publicationStatus: "offline", offlineReason: reason ?? item.offlineReason, offlineAt: new Date().toISOString(), offlineBy: "当前管理员" } : item));
      if (action === "restore") setItems((current) => current.map((item) => idSet.has(item.id) ? { ...item, publicationStatus: "published", offlineReason: null, offlineAt: null, offlineBy: null } : item));
      if (action === "reverify") setItems((current) => current.map((item) => idSet.has(item.id) ? { ...item, verificationStatus: "needs_review", officialPageStatus: "unknown", lastVerifiedAt: null } : item));
      setModal(null);
      setOpenMenuId(null);
      setSelectedIds([]);
      await refresh();
      const suffix = payload.skippedCount ? `，${payload.skippedCount} 条未处理` : "";
      if (action === "offline") {
        onNotify(payload.updatedCount === 1 ? "招聘已成功下架，普通用户前台已停止展示。" : `${payload.updatedCount ?? 0} 条招聘已成功下架，普通用户前台已停止展示。${suffix}`);
      } else {
        onNotify(`${action === "restore" ? "恢复上架" : action === "delete" ? "永久删除" : "已标记重新核验"}完成：${payload.updatedCount ?? 0} 条${suffix}`);
      }
    } catch (error) {
      onNotify(error instanceof Error ? error.message : "正式招聘操作失败");
    } finally {
      setActionLoading(false);
    }
  }

  function openOffline(ids: string[], opportunityTitle?: string) {
    setModal({ kind: "offline", ids, title: ids.length > 1 ? "批量下架招聘信息" : "确认下架招聘", opportunityTitle, reason: "管理员手动下架" });
  }

  function handleOfflineClick(event: MouseEvent<HTMLButtonElement>, item: PublishedAdminOpportunity) {
    event.preventDefault();
    event.stopPropagation();
    openOffline([item.id], item.title);
  }

  function openDelete(item: PublishedAdminOpportunity) {
    setModal({ kind: "delete", ids: [item.id], title: "永久删除招聘信息", reason: "" });
  }

  async function copyOfficialLink(item: PublishedAdminOpportunity) {
    if (!item.officialUrl) return onNotify("该招聘没有可复制的官方链接");
    try {
      await navigator.clipboard.writeText(item.officialUrl);
      onNotify("官方链接已复制");
    } catch {
      onNotify("复制失败，请直接点击查看");
    }
  }

  const allVisibleSelected = visible.length > 0 && visible.every((item) => selectedIds.includes(item.id));
  const selectedPublishedIds = selectedVisible.filter((item) => item.publicationStatus === "published").map((item) => item.id);
  const selectedOfflineIds = selectedVisible.filter((item) => ["offline", "withdrawn"].includes(item.publicationStatus)).map((item) => item.id);
  const moderationModal = modal && typeof document !== "undefined" ? createPortal(
    <div className="moderation-modal-backdrop" role="presentation" onMouseDown={() => { if (!actionLoading) setModal(null); }}>
      <div className="small-modal moderation-modal" role="dialog" aria-modal="true" aria-labelledby="moderation-modal-title" onMouseDown={(event) => event.stopPropagation()}>
        <button className="modal-close" type="button" onClick={() => { if (!actionLoading) setModal(null); }} aria-label="关闭">×</button>
        <div className="external-icon">{modal.kind === "offline" ? "↓" : "!"}</div>
        <h3 id="moderation-modal-title">{modal.kind === "offline" ? "确认下架招聘" : modal.title}</h3>
        {modal.kind === "offline" && modal.opportunityTitle && <strong className="moderation-opportunity-title">{modal.opportunityTitle}</strong>}
        <p>{modal.kind === "offline" ? "下架后，该招聘将立即从普通用户前台隐藏。后台仍然保留数据，可以重新发布。" : "该操作将永久删除此招聘记录，无法恢复，是否继续？"}</p>
        <label className="moderation-reason-label">{modal.kind === "offline" ? "下架原因" : "请选择永久删除依据"}<select disabled={actionLoading} value={modal.reason} onChange={(event) => setModal((current) => current ? { ...current, reason: event.target.value } : current)}><option value="">请选择</option>{(modal.kind === "offline" ? OFFLINE_REASON_OPTIONS : PERMANENT_DELETE_REASON_OPTIONS).map((reason) => <option key={reason} value={reason}>{reason}</option>)}</select></label>
        <div className="small-modal-actions"><button className="secondary-button" type="button" disabled={actionLoading} onClick={() => setModal(null)}>取消</button><button className={`primary-button ${modal.kind === "offline" ? "danger-button" : ""}`} type="button" disabled={actionLoading || (modal.kind === "delete" && !modal.reason)} onClick={() => void submitAction(modal.kind, modal.ids, modal.reason || "管理员手动下架")}>{actionLoading ? modal.kind === "offline" ? "下架中…" : "删除中…" : modal.kind === "offline" ? "确认下架" : "确认永久删除"}</button></div>
      </div>
    </div>,
    document.body,
  ) : null;

  return <div className="admin-section">
    <div className="admin-panel-heading"><div><span className="section-kicker">PUBLISHED OPPORTUNITIES</span><h2>正式招聘</h2><p>查看会打开真实官方链接；下架只改变展示状态，数据库记录和操作日志都会保留。</p></div><span className="safe-collection-badge">{activeItems.length} 条前台可见</span></div>
    <div className="published-overview-strip"><span>全部 <b>{items.length}</b></span><span>已发布 <b>{activeItems.length}</b></span><span>已下架 <b>{offlineItems.length}</b></span><span>待审核 <b>{pendingItems.length}</b></span><span>草稿 <b>{draftItems.length}</b></span></div>
    <div className="admin-filter-bar published-tabs">{PUBLICATION_FILTERS.map((filter) => <button type="button" key={filter.value} className={publicationFilter === filter.value ? "active" : ""} onClick={() => { setPublicationFilter(filter.value); setSelectedIds([]); }}>{filter.label} <b>{filter.value === "all" ? items.length : filter.value === "published" ? activeItems.length : filter.value === "offline" ? offlineItems.length : filter.value === "pending_review" ? pendingItems.length : draftItems.length}</b></button>)}</div>
    <div className="admin-filter-bar published-search-bar"><div className="admin-search"><span>⌕</span><input aria-label="搜索正式招聘" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索企业或招聘标题" /></div><label className="published-select-filter">核验<select value={verificationFilter} onChange={(event) => setVerificationFilter(event.target.value as VerificationFilter)}><option value="all">全部</option><option value="verified">已核验</option><option value="pending">待核验</option><option value="failed">核验失败</option></select></label><label className="published-select-filter">来源<select value={sourceFilter} onChange={(event) => setSourceFilter(event.target.value)}><option value="all">全部来源</option><option value="A">A级</option><option value="B">B级</option><option value="C">C级</option><option value="D">D级</option></select></label><span className="published-search-result">显示 {visible.length} / {baseVisible.length} 条</span></div>
    {selectedVisible.length > 0 && <div className="published-batch-toolbar"><span>已选 {selectedVisible.length} 条</span>{selectedPublishedIds.length > 0 && <><button type="button" className="secondary-button danger-button" onClick={() => openOffline(selectedPublishedIds)}>批量下架</button><button type="button" className="secondary-button" onClick={() => void submitAction("reverify", selectedPublishedIds)}>批量标记待核验</button></>}{selectedOfflineIds.length > 0 && <button type="button" className="secondary-button" onClick={() => void submitAction("restore", selectedOfflineIds)}>批量重新发布</button>}</div>}
    {loading ? <div className="surface empty-state"><h3>正在读取招聘管理</h3><p>只显示数据库中的真实记录。</p></div> : visible.length ? <div className="surface verification-table published-table"><div className="published-admin-row published-admin-head"><span><input type="checkbox" checked={allVisibleSelected} onChange={toggleAll} aria-label="全选当前列表" /></span><span>招聘信息</span><span>招聘类型</span><span>来源</span><span>核验状态</span><span>发布状态</span><span>更新时间</span><span>操作</span></div>{visible.map((item) => { const sourceHref = item.sourceUrl ?? item.officialUrl; const canDelete = item.offlineReason ? PERMANENT_DELETE_REASON_OPTIONS.includes(item.offlineReason) : false; const publication = publicationMeta(item.publicationStatus); const verification = verificationMeta(item); const sourceLevel = sourceLevelToken(item.sourceLevel); const sourceLevelClass = sourceLevel === "—" ? "unknown" : sourceLevel.toLowerCase(); return <div className="published-admin-row" key={item.id}><span className="published-row-check"><input type="checkbox" checked={selectedIds.includes(item.id)} onChange={() => toggleSelected(item.id)} aria-label={`选择 ${item.title}`} /></span><span className="published-info-cell" data-label="招聘信息"><strong title={item.title}>{item.title}</strong><small>{item.company} · {item.batch || "未标注批次"}</small></span><span className="published-type-cell" data-label="招聘类型"><span className="published-type-badge">{recruitmentTypeLabel(item)}</span></span><span className="published-source-cell" data-label="来源">{sourceHref ? <a href={sourceHref} target="_blank" rel="noreferrer" title={sourceHref}>{sourceDisplayName(item)} ↗</a> : <span>暂无来源</span>}<small className={`source-level-chip level-${sourceLevelClass}`}>{sourceLevel === "—" ? "来源等级未标注" : `${sourceLevel}级来源`}</small></span><span className="published-verification-cell" data-label="核验状态"><span className={`published-status-chip ${verification.className}`}>{verification.label}</span><small>{compactDate(item.lastVerifiedAt)}</small></span><span className="published-publication-cell" data-label="发布状态"><span className={`published-status-chip ${publication.className}`}>{publication.label}</span>{item.offlineAt && <small>下架于 {compactDate(item.offlineAt)}</small>}</span><span className="published-updated-cell" data-label="更新时间"><span>{compactDateTime(item.updatedAt)}</span></span><span className="published-actions" data-label="操作"><span className="published-action-main">{sourceHref ? <a className="text-button" href={sourceHref} target="_blank" rel="noreferrer">查看</a> : <button type="button" className="text-button" disabled>链接缺失</button>}{item.publicationStatus === "published" ? <button type="button" className="text-button danger-copy" data-action="offline" onClick={(event) => handleOfflineClick(event, item)}>下架</button> : ["offline", "withdrawn"].includes(item.publicationStatus) ? <button type="button" className="text-button restore-copy" onClick={() => void submitAction("restore", [item.id])}>重新发布</button> : <span className="text-button muted-action">暂无操作</span>}<button type="button" className="icon-button" onClick={(event) => { event.preventDefault(); event.stopPropagation(); setOpenMenuId(openMenuId === item.id ? null : item.id); }} aria-label={`打开 ${item.title} 的更多操作`}>•••</button></span>{openMenuId === item.id && <span className="published-more-menu"><button type="button" disabled={!item.officialUrl} onClick={() => void copyOfficialLink(item)}>复制官方链接</button>{item.publicationStatus === "published" && <button type="button" onClick={() => void submitAction("reverify", [item.id])}>重新核验链接</button>}{["offline", "withdrawn"].includes(item.publicationStatus) && (canDelete ? <button type="button" className="danger-copy" onClick={() => openDelete(item)}>永久删除</button> : <button type="button" disabled title="只有重复、测试或明显错误数据允许永久删除">永久删除（需合规原因）</button>)}</span>}</span></div>; })}</div> : <div className="surface empty-state"><h3>{publicationFilter === "offline" ? "暂无已下架招聘" : "暂无匹配招聘"}</h3><p>调整状态、核验或来源筛选后再试。</p></div>}
    {moderationModal}
  </div>;
}

function FailedSourceCenter({ onTab }: { onTab: (tab: AdminTab) => void }) {
  const [rows, setRows] = useState<AdminSourceRow[]>([]);
  useEffect(() => {
    fetch("/api/admin/source-directory").then((response) => response.json() as Promise<{ ok?: boolean; sourceRows?: AdminSourceRow[] }>).then((payload) => setRows((payload.sourceRows ?? []).filter((row) => row.status === "ACCESS_FAILED"))).catch(() => undefined);
  }, []);
  return <div className="admin-section"><div className="admin-panel-heading"><div><span className="section-kicker">FAILED SOURCES</span><h2>失败来源</h2><p>访问失败不删除来源、不覆盖招聘信息，等待管理员重新打开官方页面核验。</p></div><button className="secondary-button" onClick={() => onTab("sources")}>回到来源管理 <span>→</span></button></div>{rows.length ? <div className="task-list">{rows.map((row) => <article className="task-card" key={row.id}><div className="task-priority priority-high">!</div><div className="task-main"><div className="task-title-line"><span>{row.company}</span><strong>{row.name}</strong></div><p>{row.lastError ?? "来源访问失败，待人工打开确认"}</p><small>{row.sourceDomain ?? "暂无域名"} · 失败 {row.failureCount} 次</small></div><div className="task-actions"><span className="task-status status-open">ACCESS_FAILED</span></div></article>)}</div> : <div className="surface empty-state"><h3>暂无失败来源</h3><p>被上游拒绝、无法访问或解析失败的来源会在这里集中显示。</p></div>}</div>;
}

type ReviewEditFields = { companyName: string; projectName: string; originalMajorText: string; announcementUrl: string; applicationUrl: string; workLocations: string[]; deadline: string | null };

function ReviewWorkbench({ items, selectedId, onSelect, onAction, onEdit }: { items: RawItem[]; selectedId: string; onSelect: (id: string) => void; onAction: (id: string, status: RawStatus, message: string) => void; onEdit: (id: string, fields: ReviewEditFields) => Promise<void> }) {
  const selected = items.find((item) => item.id === selectedId) ?? items[0];
  const [draft, setDraft] = useState<ReviewEditFields>({ companyName: "", projectName: "", originalMajorText: "", announcementUrl: "", applicationUrl: "", workLocations: [], deadline: null });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!selected) return;
    setDraft({
      companyName: selected.companyName ?? "",
      projectName: selected.projectName ?? selected.title,
      originalMajorText: selected.originalMajorText ?? "",
      announcementUrl: selected.announcementUrl ?? "",
      applicationUrl: selected.applicationUrl ?? "",
      workLocations: selected.workLocations ?? [],
      deadline: selected.deadline ? selected.deadline.slice(0, 10) : null,
    });
  }, [selected?.id]);

  async function saveDraft() {
    if (!selected || saving) return;
    setSaving(true);
    try {
      await onEdit(selected.id, draft);
    } finally {
      setSaving(false);
    }
  }

  if (!selected) return <div className="admin-section"><div className="admin-panel-heading"><div><span className="section-kicker">RAW INGESTION REVIEW</span><h2>采集审核工作台</h2><p>原始采集数据、Excel导入和页面变化记录会在这里进入人工审核。</p></div><span className="review-guard">人工审核闸门</span></div><div className="surface empty-state"><div className="empty-state-icon">✓</div><h3>当前没有待审核原始数据</h3><p>新发现的数据会先进入 raw_collected_items，再由管理员判断是否转为正式招聘信息。</p></div></div>;
  return <div className="admin-section"><div className="admin-panel-heading"><div><span className="section-kicker">RAW INGESTION REVIEW</span><h2>采集审核工作台</h2><p>原始标题、正文和附件先在这里人工判断，审核通过后才转为正式信息。</p></div><span className="review-guard">人工审核闸门</span></div><div className="review-workbench"><div className="review-queue"><div className="queue-header"><strong>待处理数据</strong><span>{items.filter((item) => item.reviewStatus !== "已转正式" && item.reviewStatus !== "已驳回").length} 条</span></div>{items.map((item) => <button key={item.id} className={`queue-item ${selected?.id === item.id ? "active" : ""}`} onClick={() => onSelect(item.id)}><div><strong>{item.title}</strong><small>{item.source} · {item.collectedAt}</small></div><span className={`queue-status ${item.parseStatus === "失败" ? "danger" : item.reviewStatus === "审核中" ? "reviewing" : ""}`}>{item.parseStatus === "失败" ? "解析失败" : item.reviewStatus}</span></button>)}</div><div className="review-detail"><div className="review-detail-head"><div><span className="source-level-badge level-A">原始记录</span><h3>{selected.title}</h3><p>{selected.source} · 采集于 {selected.collectedAt}</p></div><a className="secondary-button" href={selected.sourceUrl} target="_blank" rel="noreferrer">打开来源 <span>↗</span></a></div><div className="review-detail-tags"><span className={selected.parseStatus === "失败" ? "danger-tag" : "success-tag"}>解析{selected.parseStatus}</span><span className={selected.duplicateStatus === "疑似重复" ? "warning-tag" : "plain-tag"}>{selected.duplicateStatus}</span><span className="plain-tag">发布时间 {selected.publishedAt}</span>{selected.importBatchId && <span className="plain-tag">Excel批次 {selected.importBatchId.slice(0, 8)}</span>}</div><div className="raw-preview"><span>ORIGINAL CONTENT</span><h4>{selected.title}</h4><p>{selected.content}</p><div className="raw-summary"><b>解析摘要</b>{selected.summary}</div></div><div className="normalized-preview"><div><span>企业</span><strong>{selected.companyName || "待管理员确认"}</strong></div><div><span>招聘类型</span><strong>{selected.opportunityType || "待确认"}</strong></div><div><span>招聘批次 / 年份</span><strong>{selected.recruitmentBatch || "待补充"} / {selected.graduationYears?.join("、") || "待补充"}</strong></div><div><span>学历</span><strong>{selected.degreeRequirements?.join("、") || "待补充"}</strong></div><div><span>专业原文</span><strong>{selected.originalMajorText || "待补充"}</strong></div><div><span>工作地点</span><strong>{selected.workLocations?.join("、") || "待补充"}</strong></div><div><span>官方公告</span><strong>{selected.announcementUrl ? "已识别" : "待补充"}</strong></div><div><span>官方投递</span><strong>{selected.applicationUrl ? "已识别" : "待补充"}</strong></div><div><span>解析器</span><strong>{selected.parser}</strong></div></div><div className="review-edit-panel"><div><span className="section-kicker">PUBLISH FIELDS</span><h4>发布前可补充字段</h4><p>企业名称、项目名称和至少一个官方链接齐全时，管理员点击“审核并发布”即可；专业字段缺失时会明确显示“以官方公告为准”。</p></div><div className="review-edit-grid"><label>企业名称<input value={draft.companyName} onChange={(event) => setDraft((current) => ({ ...current, companyName: event.target.value }))} /></label><label>招聘项目名称<input value={draft.projectName} onChange={(event) => setDraft((current) => ({ ...current, projectName: event.target.value }))} /></label><label className="review-edit-wide">招聘专业原文<textarea value={draft.originalMajorText} onChange={(event) => setDraft((current) => ({ ...current, originalMajorText: event.target.value }))} placeholder="可粘贴官方公告中的专业要求；没有时保留空白即可人工发布" /></label><label>官方公告链接<input type="url" value={draft.announcementUrl} onChange={(event) => setDraft((current) => ({ ...current, announcementUrl: event.target.value }))} placeholder="https://" /></label><label>官方报名链接<input type="url" value={draft.applicationUrl} onChange={(event) => setDraft((current) => ({ ...current, applicationUrl: event.target.value }))} placeholder="https://" /></label><label>工作地点<input value={draft.workLocations.join("、")} onChange={(event) => setDraft((current) => ({ ...current, workLocations: event.target.value.split(/[、,，]/).map((value) => value.trim()).filter(Boolean) }))} /></label><label>报名截止日期<input type="date" value={draft.deadline ?? ""} onChange={(event) => setDraft((current) => ({ ...current, deadline: event.target.value || null }))} /></label></div><button className="secondary-button" disabled={saving} onClick={() => void saveDraft()}>{saving ? "保存中…" : "保存补充字段"}</button></div><div className="review-actions"><button className="secondary-button" onClick={() => onAction(selected.id, "暂不处理", "已暂存，稍后继续处理")}>暂不处理</button><button className="secondary-button danger-button" onClick={() => onAction(selected.id, "已驳回", "已驳回无效原始记录")}>驳回无效</button><button className="secondary-button" onClick={() => onAction(selected.id, "审核中", "已标记为疑似重复，等待进一步核验")}>标记重复</button><button className="primary-button" onClick={() => onAction(selected.id, "已转正式", "审核通过，已进入正式招聘信息")}>审核并发布 <span>→</span></button></div></div></div></div>;
}

type ExcelImportSummary = { total: number; inserted: number; duplicates: number; errors: number; warningRows: number; pendingReviewAfter: number };

function ImportPanel({ onDownload, onNotify, onImported }: { onDownload: () => void; onNotify: (message: string) => void; onImported: () => Promise<void> }) {
  const [fileName, setFileName] = useState("");
  const [headers, setHeaders] = useState<string[]>([]);
  const [rows, setRows] = useState<ExcelImportInputRow[]>([]);
  const [reading, setReading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<ExcelImportSummary | null>(null);
  const normalizedRows = useMemo(() => rows.map(normalizeExcelImportRow), [rows]);
  const validCount = normalizedRows.filter((row) => row.errors.length === 0).length;
  const errorCount = normalizedRows.length - validCount;
  const warningCount = normalizedRows.filter((row) => row.warnings.length > 0).length;

  function reset() {
    setFileName("");
    setHeaders([]);
    setRows([]);
    setResult(null);
  }

  async function selectFile(file: File) {
    setReading(true);
    setResult(null);
    try {
      const parsed = await parseExcelUpload(file);
      setFileName(file.name);
      setHeaders(parsed.headers);
      setRows(parsed.rows);
      onNotify(`已识别 ${parsed.rows.length} 行数据，请确认校验结果后提交`);
    } catch (error) {
      reset();
      onNotify(error instanceof Error ? error.message : "Excel文件读取失败");
    } finally {
      setReading(false);
    }
  }

  async function submitImport() {
    if (!rows.length || submitting) return;
    setSubmitting(true);
    try {
      const response = await fetch("/api/admin/excel-import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fileName, headers, rows }),
      });
      const payload = await response.json() as { ok?: boolean; error?: string; summary?: ExcelImportSummary };
      if (!response.ok || !payload.ok || !payload.summary) throw new Error(payload.error ?? "Excel导入失败");
      setResult(payload.summary);
      onNotify(`导入完成：${payload.summary.inserted} 条进入待审核，${payload.summary.duplicates} 条重复，${payload.summary.errors} 条错误`);
      if (payload.summary.inserted > 0) await onImported();
    } catch (error) {
      onNotify(error instanceof Error ? error.message : "Excel导入失败");
    } finally {
      setSubmitting(false);
    }
  }

  const preview = rows.length > 0;
  return <div className="admin-section">
    <div className="admin-panel-heading"><div><span className="section-kicker">EXCEL INGESTION</span><h2>Excel导入增强</h2><p>真实解析文件，完成字段识别、校验和去重后写入 raw → staging → 待审核。</p></div><button className="secondary-button" onClick={onDownload}>↓ 下载Excel模板</button></div>
    <div className="import-steps"><span className="active"><b>01</b>上传文件</span><i>→</i><span className={preview ? "active" : ""}><b>02</b>字段识别</span><i>→</i><span className={preview ? "active" : ""}><b>03</b>预览校验</span><i>→</i><span className={result?.inserted ? "active" : ""}><b>04</b>进入审核</span></div>
    {!preview ? <div className="upload-card"><div className="upload-icon">↑</div><h3>上传招聘信息Excel</h3><p>支持 .xlsx、.csv，单次最多 5000 行</p><label className={`primary-button ${reading ? "disabled" : ""}`}>{reading ? "正在读取…" : "选择文件"}<input type="file" accept=".xlsx,.csv" hidden disabled={reading} onChange={(event) => { const file = event.target.files?.[0]; event.currentTarget.value = ""; if (file) void selectFile(file); }} /></label><small>旧版 .xls 请先在Excel中另存为 .xlsx；所有数据仍需管理员审核后才能发布。</small></div> : <div className="import-preview">
      <div className="preview-header"><div><span className="success-tag">✓ 已识别 {rows.length} 行</span><h3>{fileName}</h3><p>已自动识别 {headers.length} 个字段；错误行不会入库，有效行提交后进入待审核。</p></div><button className="text-button" onClick={reset}>重新上传</button></div>
      <div className="mapping-grid"><div><span>企业匹配</span><strong>{normalizedRows.filter((row) => row.companyName).length}/{rows.length} 行已识别</strong></div><div><span>招聘项目名称</span><strong>{normalizedRows.filter((row) => row.projectName).length}/{rows.length} 行已识别</strong></div><div><span>招聘时间</span><strong>{normalizedRows.filter((row) => row.publishedAt || row.startAt || row.deadline).length} 行包含时间</strong></div><div><span>官方链接</span><strong>{normalizedRows.filter((row) => row.announcementUrl || row.applicationUrl).length}/{rows.length} 行有效</strong></div><div><span>专业字段</span><strong>{normalizedRows.filter((row) => row.originalMajorText).length}/{rows.length} 行已识别</strong></div><div><span>重复检测</span><strong>提交时与正式库、暂存库共同检测</strong></div></div>
      <div className="import-validation-summary"><span className="success-copy">可进入审核 {validCount} 行</span><span className={errorCount ? "danger-copy" : "plain-tag"}>错误 {errorCount} 行</span><span className="pending-copy">待补充 {warningCount} 行</span></div>
      <div className="import-table"><div><span>行号</span><span>企业</span><span>招聘项目</span><span>批次 / 年份</span><span>校验</span></div>{normalizedRows.slice(0, 12).map((row, index) => <div key={`${row.companyName}-${row.projectName}-${index}`}><span>{index + 2}</span><span>{row.companyName || "未识别"}</span><span>{row.projectName || "未识别"}</span><span>{row.recruitmentBatch} / {row.graduationYear ?? "待补"}</span><span className={row.errors.length ? "danger-copy" : row.warnings.length ? "pending-copy" : "success-copy"}>{row.errors.length ? row.errors.join("；") : row.warnings.length ? "可导入·待补充" : "通过"}</span></div>)}</div>
      {rows.length > 12 && <p className="import-more-note">这里只预览前12行，提交时会校验全部 {rows.length} 行。</p>}
      {errorCount > 0 && <div className="import-errors"><strong>需要修正的行</strong>{normalizedRows.map((row, index) => row.errors.length ? <p key={index}>第 {index + 2} 行：{row.errors.join("；")}</p> : null).filter(Boolean).slice(0, 10)}</div>}
      {result && <div className="surface import-result"><strong>本次导入已处理</strong><p>{result.inserted} 条进入待审核，{result.duplicates} 条重复未导入，{result.errors} 条错误未导入；当前待审核共 {result.pendingReviewAfter} 条。</p></div>}
      <button className="primary-button import-confirm" disabled={!validCount || submitting} onClick={submitImport}>{submitting ? "正在校验并写入…" : `提交 ${validCount} 条并进入待审核`} <span>→</span></button>
    </div>}
  </div>;
}

type VerificationQueueItem = {
  id: string;
  opportunityId: string;
  reason: "DEADLINE_SOON" | "VERIFICATION_OVERDUE" | "LINK_INVALID";
  status: string;
  priority: string;
  batch: string | null;
  note: string | null;
  dueAt: string | null;
  createdAt: string;
  title: string;
  organizationName: string;
  deadlineAt: string | null;
  lastVerifiedAt: string | null;
  officialPageStatus: string;
  officialAnnouncementUrl: string | null;
  officialApplicationUrl: string | null;
};

type VerificationCounts = { total: number; deadlineSoon: number; verificationOverdue: number; linkInvalid: number; pageChanged: number };

const VERIFICATION_REASON_LABEL: Record<string, string> = {
  DEADLINE_SOON: "即将截止",
  VERIFICATION_OVERDUE: "超期未核验",
  LINK_INVALID: "官方页面异常",
};

const PAGE_STATUS_LABEL: Record<string, string> = {
  unknown: "未核验",
  accessible: "可访问",
  unreachable: "无法访问",
  redirected: "已跳转",
  blocked: "被拦截",
  expired: "已过期",
};

function VerificationPanel({ onNotify }: { onNotify: (message: string) => void }) {
  const [items, setItems] = useState<VerificationQueueItem[]>([]);
  const [counts, setCounts] = useState<VerificationCounts>({ total: 0, deadlineSoon: 0, verificationOverdue: 0, linkInvalid: 0, pageChanged: 0 });
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/api/admin/verification/queue", { cache: "no-store" });
      const payload = await response.json().catch(() => ({})) as { ok?: boolean; items?: VerificationQueueItem[]; counts?: VerificationCounts; error?: string };
      if (!response.ok || !payload.ok) throw new Error(payload.error ?? "复核队列读取失败");
      setItems(payload.items ?? []);
      setCounts(payload.counts ?? { total: 0, deadlineSoon: 0, verificationOverdue: 0, linkInvalid: 0, pageChanged: 0 });
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "复核队列读取失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  async function runReview() {
    setRunning(true);
    setError("");
    try {
      const response = await fetch("/api/admin/verification/run", { method: "POST" });
      const payload = await response.json().catch(() => ({})) as { ok?: boolean; created?: number; scanned?: number; error?: string };
      if (!response.ok || !payload.ok) throw new Error(payload.error ?? "运行每日复核失败");
      await refresh();
      onNotify(`复核完成：扫描 ${payload.scanned ?? 0} 条已发布招聘，新增 ${payload.created ?? 0} 条待复核任务`);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "运行每日复核失败";
      setError(message);
      onNotify(message);
    } finally {
      setRunning(false);
    }
  }

  async function resolve(id: string, status: "resolved" | "dismissed") {
    setBusyId(id);
    try {
      const response = await fetch("/api/admin/verification/queue", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, status }),
      });
      const payload = await response.json().catch(() => ({})) as { ok?: boolean; error?: string };
      if (!response.ok || !payload.ok) throw new Error(payload.error ?? "复核任务更新失败");
      setItems((current) => current.filter((item) => item.id !== id));
      setCounts((current) => ({ ...current, total: Math.max(0, current.total - 1) }));
      onNotify(status === "resolved" ? "已标记为已核验，原始数据未被覆盖" : "已忽略该复核任务");
    } catch (cause) {
      onNotify(cause instanceof Error ? cause.message : "复核任务更新失败");
    } finally {
      setBusyId("");
    }
  }

  return <div className="admin-section">
    <div className="admin-panel-heading"><div><span className="section-kicker">VERIFICATION CONTROL</span><h2>信息复核</h2><p>每日复核只产出复核任务，不直接覆盖已发布招聘信息。</p></div><button className="primary-button" onClick={() => void runReview()} disabled={running}>{running ? "复核中…" : "运行每日复核"} <span>↻</span></button></div>
    <div className="verification-alerts"><div><span>即将截止</span><strong>{counts.deadlineSoon}</strong><small>7天内需要关注</small></div><div><span>待核验</span><strong>{counts.verificationOverdue}</strong><small>超过30天未核验</small></div><div><span>链接异常</span><strong>{counts.linkInvalid}</strong><small>需要人工打开确认</small></div><div><span>页面变化</span><strong>{counts.pageChanged}</strong><small>暂无变化事件</small></div></div>
    {error && <p className="danger-copy">{error}</p>}
    {loading ? <div className="surface empty-state"><h3>正在读取复核队列</h3><p>队列来自数据库中的 verification_tasks 表。</p></div> : items.length ? <div className="surface verification-table"><div className="verification-row verification-head"><span>招聘项目</span><span>复核原因</span><span>最近核验</span><span>官方页面</span><span>截止 / 到期</span><span>操作</span></div>{items.map((item) => <div className="verification-row" key={item.id}><span><strong>{item.title}</strong><small>{item.organizationName}</small></span><span className={`verification-state ${item.priority === "high" ? "warning" : "verified"}`}>{VERIFICATION_REASON_LABEL[item.reason] ?? item.reason}</span><span>{item.lastVerifiedAt ? formatDate(item.lastVerifiedAt) : "从未核验"}</span><span className={item.reason === "LINK_INVALID" ? "danger-copy" : "success-copy"}>{PAGE_STATUS_LABEL[item.officialPageStatus] ?? item.officialPageStatus}</span><span>{(item.dueAt ?? item.deadlineAt) ? formatDate(String(item.dueAt ?? item.deadlineAt)) : "待安排"}</span><span>{item.officialAnnouncementUrl && <a className="text-button" href={item.officialAnnouncementUrl} target="_blank" rel="noreferrer">打开官方页面</a>}<button className="text-button" disabled={busyId === item.id} onClick={() => void resolve(item.id, "resolved")}>已核验</button><button className="text-button" disabled={busyId === item.id} onClick={() => void resolve(item.id, "dismissed")}>忽略</button></span></div>)}</div> : <div className="surface empty-state"><h3>暂无待复核任务</h3><p>点击“运行每日复核”，系统会扫描已发布招聘并生成待复核任务。</p></div>}
  </div>;
}

function TaskCenter({ tasks, onClaim, onComplete }: { tasks: AdminTask[]; onClaim: (task: AdminTask) => void; onComplete: (task: AdminTask) => void }) {
  const [filter, setFilter] = useState("全部");
  const visible = tasks.filter((task) => filter === "全部" || task.status === filter || task.priority === filter);
  return <div className="admin-section"><div className="admin-panel-heading"><div><span className="section-kicker">ADMIN TASK CENTER</span><h2>任务中心</h2><p>认领、处理、完成和备注全部留痕。</p></div><span className="task-sla">当前开放任务 · {tasks.filter((task) => task.status !== "已完成").length}</span></div><div className="task-toolbar">{["全部", "待处理", "处理中", "高", "中"].map((item) => <button key={item} className={filter === item ? "active" : ""} onClick={() => setFilter(item)}>{item}</button>)}</div><div className="task-list">{visible.map((task) => <article className="task-card" key={task.id}><div className={`task-priority priority-${task.priority}`}>{task.priority}</div><div className="task-main"><div className="task-title-line"><span>{task.type}</span><strong>{task.title}</strong></div><p>{task.note}</p><small>{task.source} · 截止 {task.due}{task.assignee !== "—" ? ` · 负责人 ${task.assignee}` : ""}</small></div><div className="task-actions"><span className={`task-status status-${task.status === "已完成" ? "done" : task.status === "处理中" ? "working" : "open"}`}>{task.status}</span>{task.status === "待处理" && <button className="secondary-button" onClick={() => onClaim(task)}>认领</button>}{task.status !== "已完成" && task.status !== "待处理" && <button className="primary-button" onClick={() => onComplete(task)}>完成</button>}</div></article>)}</div></div>;
}

type UserCorrectionItem = {
  id: string;
  opportunityId: string;
  type: string;
  content: string;
  status: "pending" | "in_review" | "resolved" | "rejected";
  reporterEmail: string | null;
  createdAt: string;
  reviewedAt: string | null;
  adminNote: string;
  title: string;
  company: string;
  officialUrl: string | null;
};

function CorrectionsCenter({ onNotify }: { onNotify: (message: string) => void }) {
  const [items, setItems] = useState<UserCorrectionItem[]>([]);
  const [filter, setFilter] = useState("全部");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const refreshInFlight = useRef(false);
  const hasLoaded = useRef(false);
  const onNotifyRef = useRef(onNotify);

  useEffect(() => { onNotifyRef.current = onNotify; }, [onNotify]);

  const refresh = useCallback(async (notifyOnError = true) => {
    if (refreshInFlight.current) return;
    refreshInFlight.current = true;
    setRefreshing(true);
    if (!hasLoaded.current) setLoading(true);
    try {
      const response = await fetch("/api/admin/corrections", { cache: "no-store" });
      const payload = await response.json() as { ok?: boolean; error?: string; items?: UserCorrectionItem[] };
      if (!response.ok || !payload.ok) throw new Error(payload.error ?? "用户纠错读取失败");
      const next = Array.isArray(payload.items) ? payload.items : [];
      setItems(next);
      setNotes((current) => Object.fromEntries(next.map((item) => [item.id, current[item.id] ?? item.adminNote ?? ""])));
      hasLoaded.current = true;
    } catch (error) {
      if (notifyOnError) onNotifyRef.current(error instanceof Error ? error.message : "用户纠错读取失败");
    } finally {
      setLoading(false);
      setRefreshing(false);
      refreshInFlight.current = false;
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function update(id: string, status: UserCorrectionItem["status"], note?: string) {
    try {
      const response = await fetch("/api/admin/corrections", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, status, adminNote: note ?? notes[id] ?? "" }),
      });
      const payload = await response.json() as { ok?: boolean; error?: string };
      if (!response.ok || !payload.ok) throw new Error(payload.error ?? "纠错处理失败");
      await refresh();
      onNotify(status === "in_review" ? "纠错已标记为处理中" : status === "resolved" ? "纠错已处理完成" : status === "rejected" ? "纠错已驳回" : "纠错已重新打开");
    } catch (error) {
      onNotify(error instanceof Error ? error.message : "纠错处理失败");
    }
  }

  const visible = items.filter((item) => filter === "全部" || (filter === "待处理" && item.status === "pending") || (filter === "处理中" && item.status === "in_review") || (filter === "已处理" && item.status === "resolved") || (filter === "已驳回" && item.status === "rejected"));
  const openCount = items.filter((item) => ["pending", "in_review"].includes(item.status)).length;
  const statusLabel: Record<UserCorrectionItem["status"], string> = { pending: "待处理", in_review: "处理中", resolved: "已处理", rejected: "已驳回" };
  return <div className="admin-section"><div className="admin-panel-heading"><div><span className="section-kicker">USER CORRECTIONS</span><h2>用户纠错</h2><p>用户从招聘详情提交的纠错会进入这里，管理员核对官网后再记录处理结果。</p></div><div style={{ display: "flex", alignItems: "center", gap: 8 }}><span className="task-sla">待处理 · {openCount}</span><button className="secondary-button" disabled={refreshing} onClick={() => void refresh()}>{refreshing ? "刷新中…" : "刷新"}</button></div></div><div className="task-toolbar">{["全部", "待处理", "处理中", "已处理", "已驳回"].map((item) => <button key={item} className={filter === item ? "active" : ""} onClick={() => setFilter(item)}>{item}</button>)}</div>{loading ? <div className="surface empty-state"><h3>正在读取用户纠错</h3><p>只显示数据库中的真实提交记录。</p></div> : visible.length ? <div className="correction-admin-list">{visible.map((item) => <article className="correction-admin-card" key={item.id}><div className="correction-admin-card-head"><div><span className="source-level-badge level-A">{statusLabel[item.status]}</span><h3>{item.title}</h3><p>{item.company} · {item.type}</p></div><small>{new Date(item.createdAt).toLocaleString("zh-CN", { hour12: false })}</small></div><p className="correction-admin-content">{item.content}</p><div className="correction-admin-meta"><span>提交人：{item.reporterEmail ?? "未登录用户"}</span>{item.officialUrl ? <a href={item.officialUrl} target="_blank" rel="noreferrer">打开官方链接 ↗</a> : <span>暂无官方链接</span>}</div><div className="correction-admin-actions"><input value={notes[item.id] ?? ""} onChange={(event) => setNotes((current) => ({ ...current, [item.id]: event.target.value }))} placeholder="管理员备注（可选）" /><button className="secondary-button" onClick={() => void update(item.id, item.status, notes[item.id])}>保存备注</button>{item.status === "pending" && <button className="secondary-button" onClick={() => void update(item.id, "in_review")}>开始处理</button>}{item.status === "in_review" && <><button className="primary-button" onClick={() => void update(item.id, "resolved")}>标记已处理</button><button className="secondary-button danger-button" onClick={() => void update(item.id, "rejected")}>驳回</button></>}{["resolved", "rejected"].includes(item.status) && <button className="secondary-button" onClick={() => void update(item.id, "pending")}>重新打开</button>}</div></article>)}</div> : <div className="surface empty-state"><h3>暂无用户纠错</h3><p>用户在招聘详情中提交纠错后，会在这里显示。</p></div>}</div>;
}
