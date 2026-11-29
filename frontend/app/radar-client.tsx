"use client";

import { useEffect, useMemo, useState } from "react";
import {
  ApplicationStatus,
  Project,
  ProjectStatus,
  MatchLevel,
  BrandConfig,
  formatDate,
  formatDateWithWeekday,
  getMatch,
  explainMatch,
  hasExplicitDeadline,
  majorOptions,
  regionOptions,
  siteConfig,
  statusClass,
  statusLabel,
} from "../../shared/data";
import AdminConsole from "./admin-console";
import OpportunityHub from "./opportunity-hub";
import { DEFAULT_REMINDER_SETTINGS, type ReminderSettings } from "../../shared/deadline";
import { isBigTechCompany } from "../../shared/big-tech";
import { MEMBERSHIP_PLANS, type MembershipPlanKey } from "../../backend/lib/membership/plans";
import type { MembershipStatus } from "../../backend/lib/membership/status";

// The published catalog is populated only from /api/opportunities. The old
// browser fixture is intentionally not used as a production fallback.
let projects: Project[] = [];

type View = "home" | "projects" | "calendar" | "my-projects" | "messages" | "profile" | "membership" | "admin" | "about";
export type RadarView = View;
type ToastTone = "success" | "info";
type Toast = { message: string; tone?: ToastTone } | null;
type AuthUser = { id: string; phone: string | null; name: string | null; role: "admin" | "customer" };
type UserProfile = {
  name: string;
  major: string;
  degree: string;
  graduation: string;
  regions: string[];
  nationwide: boolean;
  acceptAnyMajor: boolean;
  /** 意向招聘类型（与「企业类型」筛选同口径），为空表示不限。 */
  recruitmentTypes: string[];
};
type PersonalTaskStatus = "待处理" | "进行中" | "已完成" | "已取消";
type PersonalTask = { id: string; projectId?: string; title: string; status: PersonalTaskStatus; due?: string; suggested?: boolean };
type AppNotification = { id: string; opportunityId: string | null; type: string; title: string; body: string; actionUrl: string | null; readAt: string | null; createdAt: string };
type CatalogSummary = { total: number; recruiting: number; upcoming: number; ending: number; closed: number };
type MembershipInfo = { status: MembershipStatus; trialStartedAt: string | null; trialEndsAt: string | null; membershipEndsAt: string | null; remaining?: { days: number; hours: number; minutes: number }; currentPlan?: string | null };

const navItems: { id: View; label: string; icon: string; badge?: string }[] = [
  { id: "home", label: "总览", icon: "⌂" },
  { id: "projects", label: "校招机会", icon: "▤" },
  { id: "calendar", label: "报名日历", icon: "□" },
  { id: "my-projects", label: "我的机会", icon: "♡" },
  { id: "messages", label: "提醒中心", icon: "◌" },
];

const trackerDefaults: Record<string, { status: ApplicationStatus; note: string }> = {};
const personalTaskDefaults: PersonalTask[] = [];
const personalTaskStorageKey = "radar-personal-tasks-v2";

/** 把接口返回的品牌配置合并到代码默认值上，缺字段或类型不对时用默认值兜底。 */
function mergeBrandConfig(input: unknown): BrandConfig {
  const raw = (input && typeof input === "object" ? input : {}) as Partial<Record<keyof BrandConfig, unknown>>;
  const text = (key: keyof BrandConfig, fallback: string, maxLength = 200) => {
    const value = raw[key];
    return typeof value === "string" && value.trim() ? value.trim().slice(0, maxLength) : fallback;
  };
  const cutoff = Number(raw.cutoffDays);
  return {
    name: text("name", siteConfig.name, 40),
    logoText: text("logoText", siteConfig.logoText, 3),
    edition: text("edition", siteConfig.edition, 20),
    homeTitle: text("homeTitle", siteConfig.homeTitle, 60),
    homeSubtitle: text("homeSubtitle", siteConfig.homeSubtitle, 160),
    marketingCopy: text("marketingCopy", siteConfig.marketingCopy, 240),
    disclaimer: text("disclaimer", siteConfig.disclaimer, 300),
    cutoffDays: Number.isFinite(cutoff) && cutoff > 0 && cutoff <= 90 ? Math.round(cutoff) : siteConfig.cutoffDays,
  };
}

function readLocalStorage<T>(key: string, fallback: T): T {
  if (typeof window === "undefined") return fallback;
  try {
    const stored = window.localStorage.getItem(key);
    return stored ? (JSON.parse(stored) as T) : fallback;
  } catch {
    return fallback;
  }
}

function getAvatarText(user: { nickname?: string | null; name?: string | null; displayName?: string | null; phone?: string | null } | null | undefined): string {
  const phone = user?.phone?.trim() ?? "";
  const displayName = user?.nickname?.trim() || user?.name?.trim() || user?.displayName?.trim() || "";
  if (displayName && displayName !== phone) {
    const firstCharacter = displayName.charAt(0);
    return /^[a-z]$/i.test(firstCharacter) ? firstCharacter.toUpperCase() : firstCharacter;
  }
  return phone ? phone.slice(-1) : "用";
}

function getProfileCompletion(profile: Pick<UserProfile, "name" | "major" | "degree" | "graduation">) {
  const majorCategory = majorOptions.find((group) => group.majors.includes(profile.major.trim()))?.category ?? "";
  const items: [boolean, string][] = [
    [Boolean(profile.name.trim()), "称呼"],
    [Boolean(profile.graduation.trim()), "毕业年份"],
    [Boolean(profile.degree.trim()), "学历"],
    [Boolean(majorCategory), "学科门类"],
    [Boolean(profile.major.trim()), "具体专业"],
  ];
  const completedItems = items.filter(([done]) => done).length;
  const totalItems = items.length;
  const missing = items.filter(([done]) => !done).map(([, label]) => label);

  return {
    score: Math.round((completedItems / totalItems) * 100),
    completedItems,
    totalItems,
    missing,
  };
}

function safeExternalUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function matchesOpportunityScope(project: Project, scope: string, profileMajor = ""): boolean {
  const season = String(project.recruitmentSeason ?? "").toUpperCase();
  switch (scope) {
    case "秋招":
      return season ? season === "AUTUMN" : /秋招|秋季/.test(project.batch);
    case "春招":
      return season ? season === "SPRING" : /春招|春季/.test(project.batch);
    case "央企":
      return project.opportunityType === "CENTRAL_SOE" || project.companyType === "央企";
    case "国企":
      return project.opportunityType === "CENTRAL_SOE" || project.opportunityType === "LOCAL_SOE" || ["央企", "地方国企", "国企"].includes(project.companyType);
    case "国考":
      return project.opportunityType === "NATIONAL_CIVIL_SERVICE";
    case "省考":
      return project.opportunityType === "PROVINCIAL_CIVIL_SERVICE";
    case "选调生":
      return project.opportunityType === "SELECTED_GRADUATE";
    case "事业单位/事业编":
      return project.opportunityType === "PUBLIC_INSTITUTION";
    case "军队文职":
      return project.opportunityType === "MILITARY_CIVILIAN";
    case "官方招聘入口":
      return project.displayType === "OFFICIAL_RECRUITMENT_ENTRY";
    case "大厂":
      // 与后端同口径：先看单位类型，再按 shared/big-tech.ts 的公司名单兜底（拼多多就是「招聘单位」）。
      return ["互联网公司", "科技企业", "知名企业"].includes(project.companyType) || isBigTechCompany(project.company, project.shortName);
    case "即将截止":
      return project.status === "ending";
    case "不限专业":
      return project.noMajorLimit;
    case "与我匹配":
      return ["明确匹配", "专业大类匹配", "不限专业"].includes(getMatch(project, profileMajor));
    default:
      return true;
  }
}

export default function Home({ initialView = "home" }: { initialView?: RadarView } = {}) {
  const [catalog, setCatalog] = useState<Project[]>([]);
  const [catalogSummary, setCatalogSummary] = useState<CatalogSummary | null>(null);
  const [catalogState, setCatalogState] = useState<"loading" | "ready" | "unavailable">("loading");
  const [view, setView] = useState<View>(initialView);
  const [favoriteIds, setFavoriteIds] = useState<string[]>([]);
  const [trackers, setTrackers] = useState<Record<string, { status: ApplicationStatus; note: string }>>(trackerDefaults);
  const [personalTasks, setPersonalTasks] = useState<PersonalTask[]>(personalTaskDefaults);
  const [reminderSettings, setReminderSettings] = useState<Record<string, ReminderSettings>>({});
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [brand, setBrand] = useState<BrandConfig>(siteConfig);
  const [storageReady, setStorageReady] = useState(false);
  const [search, setSearch] = useState("");
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const [projectScope, setProjectScope] = useState("全部");
  const [filterOpen, setFilterOpen] = useState(false);
  const [selectedProject, setSelectedProject] = useState<Project | null>(null);
  const [correctionProject, setCorrectionProject] = useState<Project | null>(null);
  const [loginOpen, setLoginOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [toast, setToast] = useState<Toast>(null);
  const [loggedIn, setLoggedIn] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [currentUserPhone, setCurrentUserPhone] = useState<string | null>(null);
  const [membership, setMembership] = useState<MembershipInfo | null>(null);
  const [membershipEnforcementEnabled, setMembershipEnforcementEnabled] = useState(false);
  const [expiryPromptDismissed, setExpiryPromptDismissed] = useState(false);
  const [profile, setProfile] = useState<UserProfile>({
    name: "",
    major: "",
    degree: "本科",
    graduation: "2027",
    regions: [],
    nationwide: false,
    acceptAnyMajor: true,
    recruitmentTypes: [],
  });
  const [profileSaving, setProfileSaving] = useState(false);

  useEffect(() => {
    const loadStoredPreferences = window.setTimeout(() => {
      setFavoriteIds(readLocalStorage("radar-favorites", []));
      setTrackers(readLocalStorage("radar-trackers", trackerDefaults));
      setPersonalTasks(readLocalStorage(personalTaskStorageKey, personalTaskDefaults));
      setStorageReady(true);
    }, 0);
    return () => window.clearTimeout(loadStoredPreferences);
  }, []);

  useEffect(() => {
    let active = true;
    fetch("/api/opportunities?page=1&pageSize=50&summary=1")
      .then(async (response) => ({ response, payload: await response.json() as { ok?: boolean; error?: string; items?: Project[]; projects?: Project[]; summary?: CatalogSummary; membership?: MembershipInfo } }))
      .then(({ response, payload }) => {
        if (!active) return;
        if (response.status === 403 && payload.error === "MEMBERSHIP_REQUIRED") {
          if (payload.membership) setMembership(payload.membership);
          setMembershipEnforcementEnabled(true);
          setCatalogState("unavailable");
          return;
        }
        const next = payload.ok && Array.isArray(payload.items ?? payload.projects) ? (payload.items ?? payload.projects ?? []) : [];
        projects = next;
        setCatalog(next);
        setCatalogSummary(payload.summary ?? null);
        setCatalogState(payload.ok ? "ready" : "unavailable");
      })
      .catch(() => {
        if (!active) return;
        projects = [];
        setCatalog([]);
        setCatalogSummary(null);
        setCatalogState("unavailable");
      });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!storageReady || !favoriteIds.length) return;
    let active = true;
    const query = encodeURIComponent(favoriteIds.join(","));
    fetch(`/api/opportunities?ids=${query}&page=1&pageSize=50`)
      .then((response) => response.json() as Promise<{ ok?: boolean; items?: Project[]; projects?: Project[] }>)
      .then((payload) => {
        if (!active || !payload.ok) return;
        const favoriteItems = payload.items ?? payload.projects ?? [];
        if (!favoriteItems.length) return;
        setCatalog((current) => {
          const merged = new Map(current.map((item) => [item.id, item]));
          favoriteItems.forEach((item) => merged.set(item.id, item));
          const next = Array.from(merged.values());
          projects = next;
          return next;
        });
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [storageReady, favoriteIds]);

  useEffect(() => {
    if (!storageReady) return;
    try {
      window.localStorage.setItem("radar-favorites", JSON.stringify(favoriteIds));
      window.localStorage.setItem("radar-trackers", JSON.stringify(trackers));
      window.localStorage.setItem(personalTaskStorageKey, JSON.stringify(personalTasks));
    } catch {
      // Local storage is limited to non-authoritative UI preferences until account APIs are connected.
    }
  }, [favoriteIds, trackers, personalTasks, storageReady]);

  // 品牌配置以数据库为准（system_configs），浏览器只做首次渲染的默认值兜底。
  useEffect(() => {
    let active = true;
    fetch("/api/site-config", { cache: "no-store" })
      .then((response) => response.ok ? response.json() as Promise<{ ok?: boolean; brand?: unknown }> : null)
      .then((payload) => {
        if (!active || !payload?.ok || !payload.brand) return;
        setBrand(mergeBrandConfig(payload.brand));
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    fetch("/api/auth/me")
      .then((response) => response.ok ? response.json() as Promise<{ authenticated?: boolean; user?: { id?: string | null; displayName?: string; phone?: string | null; role?: "admin" | "customer" | null; membership?: MembershipInfo; membershipEnforcementEnabled?: boolean } }> : null)
      .then((payload) => {
        if (!active || !payload?.authenticated) return;
        setLoggedIn(true);
        setIsAdmin(payload.user?.role === "admin");
        setCurrentUserPhone(payload.user?.phone ?? null);
        if (payload.user?.membership) setMembership(payload.user.membership);
        setMembershipEnforcementEnabled(payload.user?.membershipEnforcementEnabled === true);
        if (payload.user?.displayName) setProfile((current) => (current.name.trim() ? current : { ...current, name: payload.user!.displayName! }));
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, []);

  // 登录后读取已保存的求职资料（/api/me/profile）；未保存过时保持本地默认值。
  useEffect(() => {
    if (!loggedIn) return;
    let active = true;
    fetch("/api/me/profile")
      .then((response) => response.ok ? response.json() as Promise<{ ok?: boolean; profile?: Partial<UserProfile> }> : null)
      .then((payload) => {
        if (!active || !payload?.ok || !payload.profile) return;
        const saved = payload.profile;
        setProfile((current) => ({
          ...current,
          name: typeof saved.name === "string" && saved.name.trim() ? saved.name : current.name,
          graduation: typeof saved.graduation === "string" && saved.graduation ? saved.graduation : current.graduation,
          degree: typeof saved.degree === "string" && saved.degree ? saved.degree : current.degree,
          major: typeof saved.major === "string" ? saved.major : current.major,
          regions: Array.isArray(saved.regions) ? saved.regions : current.regions,
          nationwide: typeof saved.nationwide === "boolean" ? saved.nationwide : current.nationwide,
          acceptAnyMajor: typeof saved.acceptAnyMajor === "boolean" ? saved.acceptAnyMajor : current.acceptAnyMajor,
          recruitmentTypes: Array.isArray(saved.recruitmentTypes) ? saved.recruitmentTypes : current.recruitmentTypes,
        }));
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [loggedIn]);

  useEffect(() => {
    if (!membership || !membershipEnforcementEnabled || isAdmin) return;
    const expiresAt = membership.status === "active" ? membership.membershipEndsAt : membership.trialEndsAt;
    if (!expiresAt) return;
    const delay = Date.parse(expiresAt) - Date.now();
    if (delay <= 0) return;
    const timer = window.setTimeout(() => {
      fetch("/api/membership")
        .then((response) => response.ok ? response.json() as Promise<{ membership?: MembershipInfo; enforcementEnabled?: boolean }> : null)
        .then((payload) => {
          if (payload?.membership) setMembership(payload.membership);
          if (payload?.enforcementEnabled && payload.membership?.status === "expired") setCatalogState("unavailable");
        })
        .catch(() => undefined);
    }, Math.min(delay + 1000, 2_147_000_000));
    return () => window.clearTimeout(timer);
  }, [membership, membershipEnforcementEnabled, isAdmin]);

  useEffect(() => {
    if (!loggedIn) return;
    let active = true;
    fetch("/api/notifications")
      .then((response) => response.ok ? response.json() as Promise<{ notifications?: AppNotification[] }> : null)
      .then((payload) => { if (active && payload?.notifications) setNotifications(payload.notifications); })
      .catch(() => undefined);
    return () => { active = false; };
  }, [loggedIn]);

  function notify(message: string, tone: ToastTone = "success") {
    setToast({ message, tone });
    window.setTimeout(() => setToast(null), 2600);
  }

  /** 保存求职资料到后端（PUT /api/me/profile），失败时给出明确提示。 */
  async function saveProfile() {
    if (profileSaving) return;
    if (!profile.name.trim()) {
      notify("请先填写称呼再保存", "info");
      return;
    }
    setProfileSaving(true);
    try {
      const response = await fetch("/api/me/profile", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(profile),
      });
      const payload = await response.json().catch(() => ({})) as { ok?: boolean; error?: string };
      if (!response.ok || !payload.ok) {
        const messages: Record<string, string> = {
          authentication_required: "登录状态已失效，请重新登录后再保存",
          name_too_long: "称呼不能超过 20 个字",
          major_too_long: "专业名称过长，请精简后再保存",
          degree_invalid: "学历选项无效，请重新选择",
          graduation_invalid: "毕业年份格式不正确",
        };
        notify(messages[payload.error ?? ""] ?? "求职资料保存失败，请稍后重试", "info");
        return;
      }
      notify("求职资料已保存");
    } catch {
      notify("网络暂不可用，资料未保存", "info");
    } finally {
      setProfileSaving(false);
    }
  }

  async function submitCorrection(project: Project, correctionType: string, description: string): Promise<{ ok: boolean; error?: string }> {
    try {
      const response = await fetch("/api/corrections", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ opportunityId: project.id, correctionType, description }),
      });
      const payload = await response.json().catch(() => ({})) as { ok?: boolean; error?: string };
      if (response.ok && payload.ok) {
        notify("纠错信息已提交");
        return { ok: true };
      }
      const messages: Record<string, string> = {
        authentication_required: "登录状态已失效，请重新登录",
        opportunity_id_required: "这条招聘信息无效，请刷新后重试",
        correction_type_required: "请选择纠错类型",
        correction_content_required: "请填写补充说明",
        correction_content_too_long: "补充说明不能超过500字",
        opportunity_not_found: "这条招聘信息不存在或已不可用",
        duplicate_correction: "你已经提交过这类问题，我们正在核验",
      };
      return { ok: false, error: messages[payload.error ?? ""] ?? "提交失败，请稍后重试" };
    } catch {
      return { ok: false, error: "网络暂不可用，请检查连接后重试" };
    }
  }

  async function toggleFavorite(project: Project) {
    if (!loggedIn) {
      setLoginOpen(true);
      return;
    }
    const exists = favoriteIds.includes(project.id);
    if (exists) {
      setFavoriteIds((current) => current.filter((id) => id !== project.id));
      try {
        const response = await fetch(`/api/favorites/${encodeURIComponent(project.id)}`, { method: "DELETE" });
        notify(response.ok ? "已取消收藏，未来截止提醒已关闭" : "已取消本地收藏，但提醒服务暂未同步", "info");
      } catch {
        notify("已取消本地收藏，但提醒服务暂未同步", "info");
      }
      return;
    }

    setFavoriteIds((current) => [...current, project.id]);
    if (hasExplicitDeadline(project)) setReminderSettings((current) => ({ ...current, [project.id]: DEFAULT_REMINDER_SETTINGS }));
    try {
      const response = await fetch(`/api/favorites/${encodeURIComponent(project.id)}`, { method: "POST" });
      if (response.ok) {
        const payload = await response.json() as { message?: string; reminderSettings?: ReminderSettings };
        if (payload.reminderSettings) setReminderSettings((current) => ({ ...current, [project.id]: payload.reminderSettings! }));
        notify(payload.message ?? (hasExplicitDeadline(project) ? "收藏成功，已为你开启报名截止提醒。" : "收藏成功。该项目暂未公布明确截止日期，时间更新后将提醒你。"));
      } else {
        notify(hasExplicitDeadline(project) ? "已收藏，但截止提醒服务尚未连接。" : "已收藏。该项目暂未公布明确截止日期。", "info");
      }
    } catch {
      notify(hasExplicitDeadline(project) ? "已收藏，但截止提醒服务尚未连接。" : "已收藏。该项目暂未公布明确截止日期。", "info");
    }
  }

  async function updateReminderSettings(project: Project, patch: Partial<ReminderSettings>) {
    const previous = reminderSettings[project.id] ?? DEFAULT_REMINDER_SETTINGS;
    const next = { ...previous, ...patch };
    setReminderSettings((current) => ({ ...current, [project.id]: next }));
    try {
      const response = await fetch("/api/reminders", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ opportunityId: project.id, patch }) });
      if (!response.ok) throw new Error("reminder_persistence_unavailable");
      notify("提醒设置已保存");
    } catch {
      setReminderSettings((current) => ({ ...current, [project.id]: previous }));
      notify("提醒服务尚未连接，设置未保存", "info");
    }
  }

  async function markNotificationRead(notificationId: string) {
    setNotifications((current) => current.map((item) => item.id === notificationId ? { ...item, readAt: new Date().toISOString() } : item));
    try {
      await fetch(`/api/notifications/${encodeURIComponent(notificationId)}`, { method: "PATCH" });
    } catch {
      // The next database refresh restores the server state if the write failed.
    }
  }

  function updateTracker(project: Project, status: ApplicationStatus, note = "") {
    setTrackers((current) => ({ ...current, [project.id]: { status, note: note || current[project.id]?.note || "" } }));
    if (status === "已报名") {
      setPersonalTasks((current) => current.some((task) => task.projectId === project.id && task.title.includes("测评")) ? current : [...current, { id: `todo-${Date.now()}`, projectId: project.id, title: "关注测评通知", status: "待处理", due: "本周", suggested: true }]);
    }
    if (status === "已完成测评") {
      setPersonalTasks((current) => current.some((task) => task.projectId === project.id && task.title.includes("笔试")) ? current : [...current, { id: `todo-${Date.now()}`, projectId: project.id, title: "准备笔试", status: "待处理", due: "本周", suggested: true }]);
    }
    notify(`已标记为「${status}」`);
  }

  function addPersonalTask(title: string, projectId?: string) {
    setPersonalTasks((current) => [...current, { id: `todo-${Date.now()}`, projectId, title, status: "待处理", due: "自定义" }]);
    notify("待办事项已添加");
  }

  function togglePersonalTask(taskId: string) {
    setPersonalTasks((current) => current.map((task) => task.id === taskId ? { ...task, status: task.status === "已完成" ? "待处理" : "已完成" } : task));
  }

  function navigate(nextView: View) {
    setView(nextView);
    setSearch("");
    setFilterOpen(false);
    setMobileSearchOpen(false);
  }

  const favoriteProjects = projects.filter((project) => favoriteIds.includes(project.id));
  const avatarText = getAvatarText({ name: profile.name, phone: currentUserPhone });
  const membershipExpired = membershipEnforcementEnabled && membership?.status === "expired" && !isAdmin;
  const membershipLocked = membershipExpired && !["membership", "profile", "about"].includes(view);

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand-lockup" onClick={() => navigate("home")} role="button" tabIndex={0}>
          <div className="brand-mark"><span>{brand.logoText}</span></div>
          <div>
            <div className="brand-name">{brand.name}</div>
            <div className="brand-subtitle">校园招聘信息聚合</div>
          </div>
        </div>

        <div className="sidebar-section-label">工作台</div>
        <nav className="side-nav" aria-label="主导航">
          {navItems.map((item) => (
            <button key={item.id} className={`nav-item ${view === item.id ? "active" : ""}`} onClick={() => navigate(item.id)}>
              <span className="nav-icon">{item.icon}</span>
              <span>{item.label}</span>
              {((item.id === "messages" && notifications.some((notification) => !notification.readAt)) || item.id === "my-projects") && <span className={`nav-badge ${item.id === "messages" ? "nav-badge-hot" : ""}`}>{item.id === "my-projects" ? favoriteIds.length : notifications.filter((notification) => !notification.readAt).length}</span>}
            </button>
          ))}
        </nav>

        <div className="sidebar-section-label side-secondary-label">更多</div>
        <nav className="side-nav" aria-label="更多导航">
          <button className={`nav-item ${view === "profile" ? "active" : ""}`} onClick={() => navigate("profile")}><span className="nav-icon">◎</span><span>求职资料</span></button>
          <button className={`nav-item ${view === "membership" ? "active" : ""}`} onClick={() => navigate("membership")}><span className="nav-icon">◇</span><span>会员中心</span></button>
          {isAdmin && <button className={`nav-item ${view === "admin" ? "active" : ""}`} onClick={() => navigate("admin")}><span className="nav-icon">▦</span><span>运营后台</span></button>}
          <button className={`nav-item ${view === "about" ? "active" : ""}`} onClick={() => navigate("about")}><span className="nav-icon">i</span><span>关于平台</span></button>
        </nav>

        <div className="sidebar-bottom">
          <div className="help-card">
            <div className="help-spark">✦</div>
            <div><strong>把机会留给准备好的人</strong><span>完善资料，匹配更精准</span></div>
          </div>
          <button className="user-mini" onClick={() => setProfileOpen(true)}>
            <span className="avatar">{avatarText}</span>
            <span className="user-mini-text"><strong>{loggedIn ? profile.name : "未登录"}</strong><small>{loggedIn ? `${profile.graduation}届 · ${profile.degree}` : "登录后保存机会、报名进度和提醒"}</small></span>
            <span className="user-more">•••</span>
          </button>
        </div>
      </aside>

      <main className="main-column">
        <header className="topbar">
          <button className="mobile-brand" onClick={() => navigate("home")}><span className="brand-mark small"><span>{brand.logoText}</span></span><strong>{brand.name}</strong></button>
          <button className="mobile-search-trigger" onClick={() => setMobileSearchOpen(true)} aria-label="打开搜索">⌕</button>
          <div className={`topbar-search ${mobileSearchOpen ? "mobile-search-open" : ""}`}>
            <button className="mobile-search-back" onClick={() => setMobileSearchOpen(false)} aria-label="关闭搜索">←</button>
            <span className="search-icon">⌕</span>
            <input aria-label="搜索招聘项目" value={search} onChange={(event) => { setSearch(event.target.value); if (view !== "projects") setView("projects"); }} placeholder="搜索企业、项目、专业或地区" />
            <kbd>⌘ K</kbd>
          </div>
          <div className="topbar-actions">
            <span className="trust-pill"><span className="pulse-dot" />官方来源 · 人工核验</span>
            <button className="icon-button" aria-label="帮助" onClick={() => navigate("about")}>?</button>
            <button className="icon-button notification-button" aria-label="提醒中心" onClick={() => navigate("messages")}>♧{notifications.some((notification) => !notification.readAt) && <span />}</button>
            {isAdmin && <button className="icon-button mobile-admin-button" aria-label="运营后台" onClick={() => navigate("admin")}>▦</button>}
            <button className="top-avatar" onClick={() => setProfileOpen(true)} aria-haspopup="dialog" aria-expanded={profileOpen} aria-label="打开账号菜单">{avatarText}</button>
          </div>
        </header>

        <div className="page-content">
          {catalogState === "loading" && <div className="surface empty-state catalog-unavailable"><h3>正在读取正式招聘数据</h3><p>招聘信息来源于公开渠道；真实数据只在数据库查询成功后显示，正在加载最新已审核信息。</p></div>}
          {membershipLocked && <MembershipCenter onNotify={notify} onMembershipChange={setMembership} />}
          {catalogState === "unavailable" && !membershipExpired && <div className="surface empty-state catalog-unavailable"><h3>正式招聘数据暂时不可用</h3><p>数据库尚未连接或当前查询失败。平台不会用前端样例数据替代正式招聘信息。</p></div>}
          {view === "home" && !membershipLocked && catalogState === "ready" && <Dashboard brand={brand} summary={catalogSummary} onNavigate={navigate} onBrowseProjects={(scope) => { setProjectScope(scope); navigate("projects"); }} onLogin={() => setLoginOpen(true)} onOpen={setSelectedProject} onToggleFavorite={toggleFavorite} favoriteIds={favoriteIds} profile={profile} loggedIn={loggedIn} tasks={personalTasks} />}
          {view === "projects" && !membershipLocked && catalogState === "ready" && <PaginatedProjectsView initialScope={projectScope} search={search} setSearch={setSearch} filterOpen={filterOpen} setFilterOpen={setFilterOpen} onOpen={setSelectedProject} onToggleFavorite={toggleFavorite} favoriteIds={favoriteIds} profile={profile} onNavigateProfile={() => navigate("profile")} />}
          {view === "calendar" && !membershipLocked && catalogState === "ready" && <CalendarView onOpen={setSelectedProject} />}
          {view === "my-projects" && !membershipLocked && <MyProjectsView projects={favoriteProjects} trackers={trackers} tasks={personalTasks} onOpen={setSelectedProject} onToggleFavorite={toggleFavorite} onUpdateTracker={updateTracker} onAddTask={addPersonalTask} onToggleTask={togglePersonalTask} />}
          {view === "messages" && !membershipLocked && <MessagesView notifications={notifications} onRead={markNotificationRead} />}
          {view === "profile" && <ProfileView profile={profile} onChange={setProfile} onSave={saveProfile} saving={profileSaving} />}
          {view === "membership" && <MembershipCenter onNotify={notify} onMembershipChange={setMembership} />}
          {view === "admin" && <AdminConsole projects={catalog} brand={brand} onBrandChange={setBrand} onOpen={setSelectedProject} onNotify={notify} />}
          {view === "about" && <AboutView brand={brand} />}
        </div>
      </main>

      <nav className="mobile-bottom-nav" aria-label="移动端主导航">
        {[{ id: "home", label: "首页", icon: "⌂" }, { id: "projects", label: "机会", icon: "▤" }, { id: "calendar", label: "日历", icon: "□" }, { id: "my-projects", label: "我的机会", icon: "♡" }, { id: "profile", label: "我的", icon: "◎" }].map((item) => (
          <button key={item.id} className={`mobile-bottom-nav-item ${view === item.id ? "active" : ""}`} onClick={() => navigate(item.id as View)}>
            <span>{item.icon}</span><small>{item.label}</small>
          </button>
        ))}
      </nav>

      {selectedProject && <CenteredProjectModal project={selectedProject} userMajor={profile.major} isFavorite={favoriteIds.includes(selectedProject.id)} tracker={trackers[selectedProject.id]} reminderSettings={reminderSettings[selectedProject.id]} onClose={() => setSelectedProject(null)} onToggleFavorite={() => toggleFavorite(selectedProject)} onUpdateTracker={(status, note) => updateTracker(selectedProject, status, note)} onUpdateReminderSettings={(patch) => updateReminderSettings(selectedProject, patch)} onOpenCorrection={() => setCorrectionProject(selectedProject)} onNotify={notify} />}
      {correctionProject && <CorrectionModal project={correctionProject} onClose={() => setCorrectionProject(null)} onSubmit={(type, content) => submitCorrection(correctionProject, type, content)} />}
      {loginOpen && <LoginModal onClose={() => setLoginOpen(false)} onLogin={(user) => { setLoggedIn(true); setIsAdmin(user.role === "admin"); setCurrentUserPhone(user.phone); setProfile((current) => ({ ...current, name: user.name ?? user.phone ?? "当前账号" })); setLoginOpen(false); notify(user.role === "admin" ? "管理员登录成功" : "登录成功"); }} />}
      {profileOpen && <ProfileQuickPanel profile={profile} phone={currentUserPhone} isAdmin={isAdmin} onClose={() => setProfileOpen(false)} onEdit={() => { setProfileOpen(false); navigate("profile"); }} onMembership={() => { setProfileOpen(false); navigate("membership"); }} onAdmin={() => { setProfileOpen(false); navigate("admin"); }} onLogout={() => { setLoggedIn(false); setIsAdmin(false); setCurrentUserPhone(null); setProfileOpen(false); void fetch("/api/auth/logout", { method: "POST" }).finally(() => window.location.assign("/login")); }} />}
      {membershipExpired && view !== "membership" && !expiryPromptDismissed && <MembershipExpiryModal onClose={() => setExpiryPromptDismissed(true)} onOpenMembership={() => { setExpiryPromptDismissed(true); navigate("membership"); }} />}
      {toast && <div className={`toast ${toast.tone === "info" ? "toast-info" : ""}`}><span>{toast.tone === "info" ? "i" : "✓"}</span>{toast.message}</div>}
    </div>
  );
}

function Dashboard({ brand, summary, onNavigate, onBrowseProjects, onLogin, onOpen, onToggleFavorite, favoriteIds, profile, loggedIn, tasks }: { brand: BrandConfig; summary: CatalogSummary | null; onNavigate: (view: View) => void; onBrowseProjects: (scope: string) => void; onLogin: () => void; onOpen: (project: Project) => void; onToggleFavorite: (project: Project) => void; favoriteIds: string[]; profile: { name: string; major: string; degree: string; graduation: string }; loggedIn: boolean; tasks: PersonalTask[] }) {
  const profileCompletion = getProfileCompletion(profile);
  const focusProjects = projects.filter((project) => project.status === "ending" || project.recommended).slice(0, 4);
  const hotCompanies = Array.from(new Map(projects.map((project) => [project.company, project])).values()).slice(0, 4);
  const matchedCount = projects.filter((project) => ["明确匹配", "专业大类匹配", "不限专业"].includes(getMatch(project, profile.major))).length;
  const pendingTasks = tasks.filter((task) => task.status !== "已完成" && task.status !== "已取消");
  const leadExplanation = projects[0] ? explainMatch(projects[0], profile.major) : { level: "暂无匹配依据" as MatchLevel, evidence: "当前没有可用于匹配的招聘信息。", needsManualReview: true, risk: "" };
  const enterpriseCount = projects.filter((project) => ["央企", "地方国企"].includes(project.companyType)).length;
  const internetCount = projects.filter((project) => ["互联网公司", "科技企业", "知名企业"].includes(project.companyType)).length;
  const publishedToday = projects.filter((project) => project.publishedAt === new Date().toISOString().slice(0, 10)).length;
  return (
    <>
      <div className="welcome-row">
        <div><div className="eyebrow"><span className="eyebrow-line" />{brand.edition}求职季 · 早上好</div><h1>{brand.homeTitle}</h1><p className="hero-copy">{brand.homeSubtitle}</p><div className="hero-actions"><button className="primary-button" onClick={() => onNavigate("profile")}>填写专业，查看匹配 <span>→</span></button><button className="text-button" onClick={() => onNavigate("projects")}>查看近期机会 <span>↗</span></button></div></div>
        <div className="hero-illustration"><div className="orbit orbit-one" /><div className="orbit orbit-two" /><div className="radar-core"><span>⌁</span><small>SIGNPOST</small></div><span className="float-chip chip-one">央国企 <b>{enterpriseCount}</b></span><span className="float-chip chip-two">知名企业 <b>{internetCount}</b></span><span className="float-chip chip-three">今日新增 <b>{publishedToday}</b></span><span className="radar-signal signal-one" /><span className="radar-signal signal-two" /></div>
      </div>

      <div className="notice-strip"><span className="notice-icon">i</span><span>招聘信息来源于公开渠道，平台仅提供整理、筛选和提醒服务，最终信息请以招聘单位官方网站为准。</span><button onClick={() => onNavigate("about")}>了解详情 <span>→</span></button></div>

      <button className="source-directory-promo" onClick={() => onBrowseProjects("官方招聘入口")}><span className="source-directory-promo-icon">↗</span><span><strong>官方招聘入口</strong><small>已核验但尚未形成具体批次的来源，会以官方入口形式进入招聘信息，方便你直接跳转官网。</small></span><b>查看入口 →</b></button>

      {loggedIn ? <div className="weekly-action-board"><div><span className="section-kicker">THIS WEEK&apos;S ACTIONS</span><h2>本周求职清单</h2><p>登录后优先处理与你当前报名进度直接相关的事项。</p></div><div className="weekly-action-stats"><div><strong>{pendingTasks.length}</strong><span>待处理任务</span></div><div><strong>{projects.filter((project) => project.status === "ending").length}</strong><span>近期截止</span></div><div><strong>{projects.filter((project) => ["明确匹配", "专业大类匹配", "不限专业"].includes(getMatch(project, profile.major))).length}</strong><span>新增匹配</span></div></div><button className="weekly-action-link" onClick={() => onNavigate("my-projects")}>管理我的进度 <span>→</span></button></div> : <div className="guest-value-board"><div><span className="section-kicker">WHY RADAR</span><h2>不是职位堆积，而是下一步行动</h2><p>按专业解释匹配、按时间整理节点、按来源追溯公告，帮你减少筛选和错过。</p></div><div className="guest-value-points"><span>✦ 专业匹配有依据</span><span>◷ 招聘时间更清晰</span><span>↗ 官方来源可追溯</span><span>♡ 收藏与进度管理</span></div><button className="primary-button" onClick={onLogin}>填写专业，查看匹配 <span>→</span></button></div>}
      <div className="match-evidence-strip"><span className="match-evidence-icon">✦</span><div><strong>匹配结果有依据 · {leadExplanation.level}</strong><p>{leadExplanation.evidence}</p></div><small>{leadExplanation.needsManualReview ? "需要人工核实" : "规则已解释"}</small></div>

      <OpportunityHub onBrowse={onBrowseProjects} />

      <div className="stats-grid">
        <StatCard label="真实数据" value={String(summary?.total ?? projects.length).padStart(2, "0")} suffix="条" trend="官方来源已核验" icon="✦" accent="orange" />
        <StatCard label="正在招聘" value={String(summary?.recruiting ?? projects.filter((project) => project.status === "recruiting").length).padStart(2, "0")} suffix="个" trend="以官方页面为准" icon="◒" accent="teal" />
        <StatCard label="7天内截止" value={String(summary?.ending ?? projects.filter((project) => project.status === "ending").length).padStart(2, "0")} suffix="个" trend="未确认不补写日期" icon="◷" accent="coral" />
        <StatCard label="与我匹配" value={String(matchedCount).padStart(2, "0")} suffix="个" trend="基于你的资料" icon="✧" accent="violet" />
      </div>

      <div className="section-heading"><div><span className="section-kicker">TODAY&apos;S FOCUS</span><h2>今天值得关注</h2></div><button className="link-button" onClick={() => onNavigate("projects")}>查看全部 <span>→</span></button></div>
      <div className="focus-grid">
        {focusProjects.map((project) => <ProjectCard key={project.id} project={project} compact onOpen={onOpen} onToggleFavorite={onToggleFavorite} isFavorite={favoriteIds.includes(project.id)} profileMajor={profile.major} />)}
      </div>

      <div className="lower-grid">
        <div className="surface profile-summary"><div className="surface-heading"><div><span className="section-kicker">YOUR SIGNPOST</span><h3>你的求职路标</h3></div><button className="more-button" onClick={() => onNavigate("profile")}>编辑 <span>↗</span></button></div><div className="profile-line"><div className="profile-avatar-large">{profile.name.slice(0, 1) || "·"}</div><div><strong>{profile.major || "尚未选择专业"}</strong><span>{profile.degree} · {profile.graduation}届 · {profile.name || "登录后保存资料"}</span></div></div><div className="radar-progress"><div className="progress-label"><span>资料完善度</span><strong>{profileCompletion.score}%</strong></div><div className="progress-track"><i style={{ width: `${profileCompletion.score}%` }} /></div></div><div className="match-callout"><span>✦</span><p>已为你找到 <b>{matchedCount} 个</b>可重点关注的项目</p><button onClick={() => onNavigate("projects")}>去看看</button></div></div>
        <div className="surface company-trends"><div className="surface-heading"><div><span className="section-kicker">HOT COMPANIES</span><h3>近期热门企业</h3></div><button className="more-button" onClick={() => onNavigate("projects")}>更多 <span>↗</span></button></div><div className="company-list">{hotCompanies.length ? hotCompanies.map((project) => <button className="company-row" key={project.company} onClick={() => onOpen(project)}><span className={`company-mark tiny ${project.logoTone}`}>{project.shortName.slice(0, 1)}</span><span className="company-row-name"><strong>{project.company}</strong><small>{project.companyNature} · {project.companyType}</small></span><span className="company-row-count">{projects.filter((item) => item.company === project.company).length} 个项目 <span>›</span></span></button>) : <div className="empty-inline">暂无已发布企业</div>}</div></div>
      </div>
    </>
  );
}

function StatCard({ label, value, suffix, trend, icon, accent }: { label: string; value: string; suffix: string; trend: string; icon: string; accent: string }) {
  return <div className="stat-card"><div className={`stat-icon ${accent}`}>{icon}</div><span className="stat-label">{label}</span><div className="stat-value">{value}<small>{suffix}</small></div><span className="stat-trend">{trend}</span></div>;
}

function PaginatedProjectsView({ initialScope, search, setSearch, filterOpen, setFilterOpen, onOpen, onToggleFavorite, favoriteIds, profile, onNavigateProfile }: { initialScope: string; search: string; setSearch: (value: string) => void; filterOpen: boolean; setFilterOpen: (value: boolean) => void; onOpen: (project: Project) => void; onToggleFavorite: (project: Project) => void; favoriteIds: string[]; profile: { major: string }; onNavigateProfile: () => void }) {
  const [status, setStatus] = useState<"全部" | ProjectStatus>("全部");
  const [type, setType] = useState("全部类型");
  const [region, setRegion] = useState("全部地区");
  const [matchOnly, setMatchOnly] = useState(false);
  const [scope, setScope] = useState(initialScope);
  const [page, setPage] = useState(1);
  const [items, setItems] = useState<Project[]>([]);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(0);
  const [loading, setLoading] = useState(true);
  const [matchPromptOpen, setMatchPromptOpen] = useState(false);
  const query = useMemo(() => {
    const params = new URLSearchParams({ pageSize: "20", q: search.trim(), scope, status, companyType: type, region, matchOnly: String(matchOnly), major: profile.major.trim() });
    return params.toString();
  }, [search, scope, status, type, region, matchOnly, profile.major]);
  useEffect(() => { setPage(1); }, [query]);
  useEffect(() => {
    let active = true;
    setLoading(true);
    fetch(`/api/opportunities?page=${page}&${query}`)
      .then((response) => response.json() as Promise<{ ok?: boolean; items?: Project[]; total?: number; totalPages?: number }>)
      .then((payload) => {
        if (!active) return;
        setItems(payload.ok && Array.isArray(payload.items) ? payload.items : []);
        setTotal(payload.ok ? Number(payload.total ?? 0) : 0);
        setTotalPages(payload.ok ? Number(payload.totalPages ?? 0) : 0);
      })
      .catch(() => { if (active) { setItems([]); setTotal(0); setTotalPages(0); } })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [page, query]);
  const recruitmentTypes = [
    { value: "全部", label: "全部" }, { value: "秋招", label: "秋招" }, { value: "春招", label: "春招" },
    { value: "央企", label: "央企" }, { value: "国企", label: "国企" }, { value: "大厂", label: "大厂" },
  ];
  const quickFilters = [
    { value: "官方招聘入口", label: "官方入口" }, { value: "即将截止", label: "即将截止" }, { value: "不限专业", label: "不限专业" }, { value: "与我匹配", label: "与我匹配" },
  ];
  const scopeOptions = [...recruitmentTypes, ...quickFilters];
  const activeScopeLabel = scopeOptions.find((item) => item.value === scope)?.label ?? scope;
  const selectedFilters: { key: string; label: string; onClear: () => void }[] = [];
  if (scope !== "全部") selectedFilters.push({ key: "scope", label: activeScopeLabel, onClear: () => setScope("全部") });
  if (status !== "全部") selectedFilters.push({ key: "status", label: statusLabel[status], onClear: () => setStatus("全部") });
  if (type !== "全部类型") selectedFilters.push({ key: "type", label: type, onClear: () => setType("全部类型") });
  if (region !== "全部地区") selectedFilters.push({ key: "region", label: region, onClear: () => setRegion("全部地区") });
  if (matchOnly && scope !== "与我匹配") selectedFilters.push({ key: "match", label: "与我匹配", onClear: () => setMatchOnly(false) });
  function selectScope(value: string) {
    if (value === "与我匹配" && !profile.major.trim()) { setMatchPromptOpen(true); setFilterOpen(false); return; }
    setMatchPromptOpen(false);
    setScope(value);
  }
  function toggleMatchOnly(next: boolean) {
    if (next && !profile.major.trim()) { setMatchPromptOpen(true); setFilterOpen(false); return; }
    setMatchPromptOpen(false);
    setMatchOnly(next);
  }
  function resetFilters() {
    setScope("全部"); setStatus("全部"); setType("全部类型"); setRegion("全部地区"); setMatchOnly(false); setMatchPromptOpen(false);
  }
  return <>
    <div className="page-heading"><div><span className="eyebrow"><span className="eyebrow-line" />RECRUITMENT SIGNPOST</span><h1>校招机会</h1><p>把分散的校招机会，整理成一张清晰的清单。</p></div><button type="button" className={`filter-button ${filterOpen ? "selected" : ""}`} onClick={() => setFilterOpen(!filterOpen)}><span>☷</span> 更多筛选 <b>{[scope !== "全部", status !== "全部", type !== "全部类型", region !== "全部地区", matchOnly].filter(Boolean).length || ""}</b></button></div>
    <div className="opportunity-filters" aria-label="机会筛选"><section className="filter-group filter-group-types"><div className="filter-group-heading"><strong>招聘类型</strong><span>按官方招聘批次与机构类型浏览</span></div><div className="opportunity-type-tabs" aria-label="招聘类型筛选">{recruitmentTypes.map((item) => <button type="button" key={item.value} className={scope === item.value ? "active" : ""} aria-pressed={scope === item.value} onClick={() => selectScope(item.value)}>{item.label}</button>)}</div></section></div>
    {matchPromptOpen && <div className="match-filter-prompt" role="status"><span><strong>完善专业信息后</strong>，可查看与你更匹配的招聘机会。</span><button type="button" onClick={onNavigateProfile}>去完善资料</button><button type="button" className="match-filter-prompt-close" aria-label="关闭提示" onClick={() => setMatchPromptOpen(false)}>×</button></div>}
    {selectedFilters.length > 0 && <div className="selected-filters" aria-label="已选筛选条件"><strong>已选</strong>{selectedFilters.map((item) => <button type="button" className="selected-filter-chip" key={item.key} onClick={item.onClear}>{item.label}<span aria-hidden="true">×</span></button>)}<button type="button" className="clear-filters-button" onClick={resetFilters}>清除全部</button></div>}
    <div className="batch-caption"><span className="batch-caption-icon" aria-hidden="true">ⓘ</span><strong>批次说明</strong><span className="soft-text">春招、秋招仅按官方明确标注进行分类，实习及专项招聘单独统计。</span></div>
    <div className="list-toolbar"><div className="list-search"><span>⌕</span><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="搜索企业、招聘项目、专业关键词" /></div><div className="result-count">共 <strong>{total}</strong> 个项目</div></div>
    {filterOpen && <><div className="mobile-filter-backdrop" onClick={() => setFilterOpen(false)} /><div className="filter-panel"><div className="mobile-filter-sheet-heading"><strong>更多筛选</strong><button type="button" onClick={() => setFilterOpen(false)} aria-label="关闭筛选">×</button></div><FilterSelect label="招聘类型 / 条件" value={activeScopeLabel} onChange={(value) => selectScope(scopeOptions.find((item) => item.label === value)?.value ?? "全部")} options={scopeOptions.map((item) => item.label)} /><FilterSelect label="招聘状态" value={status === "全部" ? "全部状态" : statusLabel[status]} onChange={(value) => setStatus(value === "全部状态" ? "全部" : (Object.entries(statusLabel).find(([, label]) => label === value)?.[0] as ProjectStatus))} options={["全部状态", "招聘中", "即将开始", "即将截止", "已截止"]} /><FilterSelect label="企业类型" value={type} onChange={setType} options={["全部类型", "央企", "地方国企", "互联网公司", "科技企业", "制造业企业", "金融企业", "知名企业"]} /><FilterSelect label="工作地区" value={region} onChange={setRegion} options={["全部地区", ...regionOptions]} /><label className="match-filter"><input type="checkbox" checked={matchOnly} onChange={(event) => toggleMatchOnly(event.target.checked)} /><span className="fake-checkbox">✓</span>只看与我匹配</label><button type="button" className="reset-button" onClick={resetFilters}>重置</button><button type="button" className="mobile-filter-apply" onClick={() => setFilterOpen(false)}>查看结果</button></div></>}
    <div className="list-caption"><span>推荐排序</span><span className="caption-divider" /><span className="soft-text">优先展示与你专业匹配、近期截止的项目</span></div>
    {loading ? <div className="surface empty-state"><h3>正在读取招聘机会</h3><p>筛选条件将在数据库中处理。</p></div> : <div className="project-list">{items.length ? items.map((project) => <ProjectCard key={project.id} project={project} onOpen={onOpen} onToggleFavorite={onToggleFavorite} isFavorite={favoriteIds.includes(project.id)} profileMajor={profile.major} />) : <EmptyState onReset={() => { setSearch(""); resetFilters(); }} />}</div>}
    {totalPages > 1 && <div className="pagination-bar"><button type="button" disabled={page <= 1} onClick={() => setPage((current) => Math.max(1, current - 1))}>上一页</button><span>第 {page} / {totalPages} 页</span><button type="button" disabled={page >= totalPages} onClick={() => setPage((current) => Math.min(totalPages, current + 1))}>下一页</button></div>}
  </>;
}

function ProjectsView({ initialScope, search, setSearch, filterOpen, setFilterOpen, onOpen, onToggleFavorite, favoriteIds, profile, onNavigateProfile }: { initialScope: string; search: string; setSearch: (value: string) => void; filterOpen: boolean; setFilterOpen: (value: boolean) => void; onOpen: (project: Project) => void; onToggleFavorite: (project: Project) => void; favoriteIds: string[]; profile: { major: string }; onNavigateProfile: () => void }) {
  const [status, setStatus] = useState<"全部" | ProjectStatus>("全部");
  const [type, setType] = useState("全部类型");
  const [region, setRegion] = useState("全部地区");
  const [matchOnly, setMatchOnly] = useState(false);
  const [scope, setScope] = useState(initialScope);
  const [matchPromptOpen, setMatchPromptOpen] = useState(false);
  const filtered = useMemo(() => projects.filter((project) => {
    const query = search.trim().toLowerCase();
    const textMatch = !query || `${project.company} ${project.title} ${project.originalMajors} ${project.regions.join(" ")}`.toLowerCase().includes(query);
    const scopeMatch = matchesOpportunityScope(project, scope, profile.major);
    return textMatch && scopeMatch && (status === "全部" || project.status === status) && (type === "全部类型" || project.companyType === type) && (region === "全部地区" || project.regions.includes(region)) && (!matchOnly || ["明确匹配", "专业大类匹配", "不限专业"].includes(getMatch(project, profile.major)));
  }), [search, scope, status, type, region, matchOnly, profile.major]);
  const recruitmentTypes = [
    { value: "全部", label: "全部" },
    { value: "秋招", label: "秋招" },
    { value: "春招", label: "春招" },
    { value: "央企", label: "央企" },
    { value: "国企", label: "国企" },
    { value: "大厂", label: "大厂" },
  ];
  const quickFilters = [
    { value: "官方招聘入口", label: "官方入口" },
    { value: "即将截止", label: "即将截止" },
    { value: "不限专业", label: "不限专业" },
    { value: "与我匹配", label: "与我匹配" },
  ];
  const scopeOptions = [...recruitmentTypes, ...quickFilters];
  const activeScopeLabel = scopeOptions.find((item) => item.value === scope)?.label ?? scope;
  const selectedFilters: { key: string; label: string; onClear: () => void }[] = [];
  if (scope !== "全部") selectedFilters.push({ key: "scope", label: activeScopeLabel, onClear: () => setScope("全部") });
  if (status !== "全部") selectedFilters.push({ key: "status", label: statusLabel[status], onClear: () => setStatus("全部") });
  if (type !== "全部类型") selectedFilters.push({ key: "type", label: type, onClear: () => setType("全部类型") });
  if (region !== "全部地区") selectedFilters.push({ key: "region", label: region, onClear: () => setRegion("全部地区") });
  if (matchOnly && scope !== "与我匹配") selectedFilters.push({ key: "match", label: "与我匹配", onClear: () => setMatchOnly(false) });

  function selectScope(value: string) {
    if (value === "与我匹配" && !profile.major.trim()) {
      setMatchPromptOpen(true);
      setFilterOpen(false);
      return;
    }
    setMatchPromptOpen(false);
    setScope(value);
  }

  function toggleMatchOnly(next: boolean) {
    if (next && !profile.major.trim()) {
      setMatchPromptOpen(true);
      setFilterOpen(false);
      return;
    }
    setMatchPromptOpen(false);
    setMatchOnly(next);
  }

  function resetFilters() {
    setScope("全部");
    setStatus("全部");
    setType("全部类型");
    setRegion("全部地区");
    setMatchOnly(false);
    setMatchPromptOpen(false);
  }
  return <>
    <div className="page-heading"><div><span className="eyebrow"><span className="eyebrow-line" />RECRUITMENT SIGNPOST</span><h1>校招机会</h1><p>把分散的校招机会，整理成一张清晰的清单。</p></div><button type="button" className={`filter-button ${filterOpen ? "selected" : ""}`} onClick={() => setFilterOpen(!filterOpen)}><span>☷</span> 更多筛选 <b>{[scope !== "全部", status !== "全部", type !== "全部类型", region !== "全部地区", matchOnly].filter(Boolean).length || ""}</b></button></div>
    <div className="opportunity-filters" aria-label="机会筛选">
      <section className="filter-group filter-group-types">
        <div className="filter-group-heading"><strong>招聘类型</strong><span>按官方招聘批次与机构类型浏览</span></div>
        <div className="opportunity-type-tabs" aria-label="招聘类型筛选">{recruitmentTypes.map((item) => <button type="button" key={item.value} className={scope === item.value ? "active" : ""} aria-pressed={scope === item.value} onClick={() => selectScope(item.value)}>{item.label}</button>)}</div>
      </section>
    </div>
    {matchPromptOpen && <div className="match-filter-prompt" role="status"><span><strong>完善专业信息后</strong>，可查看与你更匹配的招聘机会。</span><button type="button" onClick={onNavigateProfile}>去完善资料</button><button type="button" className="match-filter-prompt-close" aria-label="关闭提示" onClick={() => setMatchPromptOpen(false)}>×</button></div>}
    {selectedFilters.length > 0 && <div className="selected-filters" aria-label="已选筛选条件"><strong>已选</strong>{selectedFilters.map((item) => <button type="button" className="selected-filter-chip" key={item.key} onClick={item.onClear}>{item.label}<span aria-hidden="true">×</span></button>)}<button type="button" className="clear-filters-button" onClick={resetFilters}>清除全部</button></div>}
    <div className="batch-caption"><span className="batch-caption-icon" aria-hidden="true">ⓘ</span><strong>批次说明</strong><span className="soft-text">春招、秋招仅按官方明确标注进行分类，实习及专项招聘单独统计。</span></div>
    <div className="list-toolbar"><div className="list-search"><span>⌕</span><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="搜索企业、招聘项目、专业关键词" /></div><div className="result-count">共 <strong>{filtered.length}</strong> 个项目</div></div>
    {filterOpen && <><div className="mobile-filter-backdrop" onClick={() => setFilterOpen(false)} /><div className="filter-panel"><div className="mobile-filter-sheet-heading"><strong>更多筛选</strong><button type="button" onClick={() => setFilterOpen(false)} aria-label="关闭筛选">×</button></div><FilterSelect label="招聘类型 / 条件" value={activeScopeLabel} onChange={(value) => selectScope(scopeOptions.find((item) => item.label === value)?.value ?? "全部")} options={scopeOptions.map((item) => item.label)} /><FilterSelect label="招聘状态" value={status === "全部" ? "全部状态" : statusLabel[status]} onChange={(value) => setStatus(value === "全部状态" ? "全部" : (Object.entries(statusLabel).find(([, label]) => label === value)?.[0] as ProjectStatus))} options={["全部状态", "招聘中", "即将开始", "即将截止", "已截止"]} /><FilterSelect label="企业类型" value={type} onChange={setType} options={["全部类型", "央企", "地方国企", "互联网公司", "科技企业", "制造业企业", "金融企业", "知名企业"]} /><FilterSelect label="工作地区" value={region} onChange={setRegion} options={["全部地区", ...regionOptions]} /><label className="match-filter"><input type="checkbox" checked={matchOnly} onChange={(event) => toggleMatchOnly(event.target.checked)} /><span className="fake-checkbox">✓</span>只看与我匹配</label><button type="button" className="reset-button" onClick={resetFilters}>重置</button><button type="button" className="mobile-filter-apply" onClick={() => setFilterOpen(false)}>查看结果</button></div></>}
    <div className="list-caption"><span>推荐排序</span><span className="caption-divider" /><span className="soft-text">优先展示与你专业匹配、近期截止的项目</span></div>
    <div className="project-list">{filtered.length ? filtered.map((project) => <ProjectCard key={project.id} project={project} onOpen={onOpen} onToggleFavorite={onToggleFavorite} isFavorite={favoriteIds.includes(project.id)} profileMajor={profile.major} />) : <EmptyState onReset={() => { setSearch(""); resetFilters(); }} />}</div>
  </>;
}

function FilterSelect({ label, value, onChange, options }: { label: string; value: string; onChange: (value: string) => void; options: string[] }) {
  return <label className="filter-select"><span>{label}</span><select value={value} onChange={(event) => onChange(event.target.value)}>{options.map((option) => <option key={option}>{option}</option>)}</select><b>⌄</b></label>;
}

function EmptyState({ onReset }: { onReset: () => void }) {
  return <div className="empty-state"><div className="empty-mark">⌁</div><h3>没有找到匹配的项目</h3><p>换个关键词或放宽筛选条件，再试一次。</p><button className="secondary-button" onClick={onReset}>清除筛选</button></div>;
}

function ProjectCard({ project, compact = false, onOpen, onToggleFavorite, isFavorite, profileMajor }: { project: Project; compact?: boolean; onOpen: (project: Project) => void; onToggleFavorite: (project: Project) => void; isFavorite: boolean; profileMajor: string }) {
  const match = getMatch(project, profileMajor);
  return <article className={`project-card ${compact ? "project-card-compact" : ""} ${project.pinned ? "is-pinned" : ""}`} onClick={() => onOpen(project)}>
    <div className="card-topline"><div className={`company-mark ${project.logoTone}`}>{project.shortName.slice(0, 1)}</div><div className="project-heading"><div className="company-name-line"><strong>{project.company}</strong><span className="official-tag">真实数据</span>{project.sourceLevel === "A级" && <span className="official-tag">官方来源</span>}</div><h3>{project.title}</h3></div><button className={`favorite-button ${isFavorite ? "hearted" : ""}`} aria-label={isFavorite ? "取消收藏" : "收藏项目"} onClick={(event) => { event.stopPropagation(); onToggleFavorite(project); }}>{isFavorite ? "♥" : "♡"}</button></div>
    <div className="project-tags"><span className={`status-tag ${statusClass[project.status]}`}><i />{project.displayType === "OFFICIAL_RECRUITMENT_ENTRY" ? "官方入口" : statusLabel[project.status]}</span><span className="plain-tag">{project.companyType}</span><span className="plain-tag">{project.batch}</span>{match !== "暂无匹配依据" && <span className={`match-tag ${match === "不限专业" ? "match-any" : ""}`}>✦ {match}</span>}</div>
    <p className="project-summary">{project.originalMajors}</p>
    <div className="project-meta"><span><i className="meta-icon">⌖</i>{project.regions.slice(0, 3).join(" · ")}</span><span><i className="meta-icon">▣</i>{project.degrees.join(" / ")}</span><span className={project.status === "ending" ? "deadline-hot" : ""}><i className="meta-icon">◷</i>截止 {formatDate(project.deadline)}</span></div>
    {!compact && <div className="card-footer"><span>来源：{project.sourceName} <b className="source-level">{project.sourceLevel}</b></span><span>最近核验 {formatDate(project.verifiedAt)}</span><span className="card-open">查看详情 <b>→</b></span></div>}
  </article>;
}

function isCalendarDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function calendarDateKey(value: Date): string {
  const year = value.getFullYear();
  const month = String(value.getMonth() + 1).padStart(2, "0");
  const day = String(value.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function CalendarView({ onOpen }: { onOpen: (project: Project) => void }) {
  const today = new Date();
  const todayKey = calendarDateKey(today);
  const [monthCursor, setMonthCursor] = useState(() => new Date(today.getFullYear(), today.getMonth(), 1));
  const year = monthCursor.getFullYear();
  const month = monthCursor.getMonth();
  const firstDayOffset = (new Date(year, month, 1).getDay() + 6) % 7;
  const days = Array.from({ length: 42 }, (_, index) => new Date(year, month, index - firstDayOffset + 1));
  const calendarEvents: Record<string, { type: "start" | "end"; project: Project }[]> = {};

  projects.forEach((project) => {
    const addEvent = (date: string, type: "start" | "end") => {
      if (!isCalendarDate(date)) return;
      const key = date;
      if (!calendarEvents[key]) calendarEvents[key] = [];
      calendarEvents[key].push({ type, project });
    };
    addEvent(project.startAt, "start");
    addEvent(project.deadline, "end");
  });

  const upcoming = projects
    .filter((project) => project.status !== "closed")
    .map((project) => {
      const hasDeadline = isCalendarDate(project.deadline);
      const date = hasDeadline ? project.deadline : isCalendarDate(project.startAt) ? project.startAt : "";
      return { project, date, type: hasDeadline ? "end" as const : "start" as const };
    })
    .filter((item) => item.date)
    .sort((left, right) => left.date.localeCompare(right.date))
    .slice(0, 4);

  return <>
    <div className="page-heading calendar-heading"><div><span className="eyebrow"><span className="eyebrow-line" />YOUR TIMELINE</span><h1>报名日历</h1><p>把明确的开始报名和报名截止时间放在同一张日历里，未公布日期的项目不会被虚构安排。</p></div><div className="calendar-month"><button aria-label="上个月" onClick={() => setMonthCursor(new Date(year, month - 1, 1))}>‹</button><strong>{year}年 {month + 1}月</strong><button aria-label="下个月" onClick={() => setMonthCursor(new Date(year, month + 1, 1))}>›</button></div></div>
    <div className="calendar-layout"><div className="surface calendar-surface"><div className="calendar-weekdays">{["一", "二", "三", "四", "五", "六", "日"].map((day) => <span key={day}>{day}</span>)}</div><div className="calendar-grid">{days.map((day) => { const key = calendarDateKey(day); const inMonth = day.getMonth() === month; const events = inMonth ? calendarEvents[key] ?? [] : []; return <div className={`calendar-day ${!inMonth ? "muted-day" : ""} ${key === todayKey ? "today-day" : ""}`} key={key}><span className="day-number">{day.getDate()}</span>{key === todayKey && <span className="today-label">今天</span>}<div className="day-events">{events.slice(0, 2).map((event) => <button key={`${event.project.id}-${event.type}-${key}`} className={`calendar-event ${event.type}`} onClick={() => onOpen(event.project)}><b>{event.type === "end" ? "截止" : "开始"}</b><span>{event.project.shortName}</span></button>)}</div></div>; })}</div></div><aside className="calendar-aside"><div className="surface upcoming-panel"><div className="surface-heading"><div><span className="section-kicker">UP NEXT</span><h3>接下来</h3></div><span className="date-count">{upcoming.length} 件</span></div>{upcoming.map(({ project, date, type }) => { const dateValue = new Date(`${date}T00:00:00`); return <button className="upcoming-row" key={project.id} onClick={() => onOpen(project)}><span className={`date-bullet ${type === "end" ? "hot" : ""}`}><b>{dateValue.getDate()}</b><small>{dateValue.getMonth() + 1}月</small></span><span><strong>{type === "end" ? "报名截止" : "开始报名"}</strong><small>{project.shortName}</small></span><i>›</i></button>; })}</div><div className="surface legend-panel"><h4>日历说明</h4><div><span className="legend-dot start" />开始报名</div><div><span className="legend-dot end" />报名截止</div><div><span className="legend-dot mine" />我的跟进</div></div></aside></div>
  </>;
}

function LegacyMyProjectsView({ projects: favoriteProjects, trackers, onOpen, onToggleFavorite, onUpdateTracker }: { projects: Project[]; trackers: Record<string, { status: ApplicationStatus; note: string }>; onOpen: (project: Project) => void; onToggleFavorite: (project: Project) => void; onUpdateTracker: (project: Project, status: ApplicationStatus, note?: string) => void }) {
  const [filter, setFilter] = useState<"全部" | ApplicationStatus>("全部");
  const list = favoriteProjects.filter((project) => filter === "全部" || trackers[project.id]?.status === filter);
  const statusList: ("全部" | ApplicationStatus)[] = ["全部", "准备报名", "已报名", "已完成测评", "已参加笔试", "已进入面试", "已结束"];
  return <><div className="page-heading"><div><span className="eyebrow"><span className="eyebrow-line" />MY TRACKER</span><h1>我的机会</h1><p>收藏、进度和备注都放在这里，按自己的节奏推进。</p></div><button className="secondary-button" onClick={() => setFilter("全部")}>导出清单 <span>↓</span></button></div><div className="tracker-summary"><div><strong>{favoriteProjects.length}</strong><span>已收藏</span></div><div><strong>{favoriteProjects.filter((project) => project.status === "ending").length}</strong><span>近期截止</span></div><div><strong>{Object.values(trackers).filter((item) => item.status === "已报名").length}</strong><span>已报名</span></div><div className="tracker-summary-note"><span>✦</span><p>建议先处理 <b>7天内截止</b> 的项目，避免错过窗口。</p></div></div><div className="status-tabs">{statusList.map((item) => <button key={item} className={filter === item ? "active" : ""} onClick={() => setFilter(item)}>{item}{item === "全部" && <small>{favoriteProjects.length}</small>}</button>)}</div><div className="project-list">{list.length ? list.map((project) => <article className="tracker-card" key={project.id} onClick={() => onOpen(project)}><div className={`company-mark ${project.logoTone}`}>{project.shortName.slice(0, 1)}</div><div className="tracker-main"><div className="company-name-line"><strong>{project.company}</strong><span className="official-tag">真实数据</span></div><h3>{project.title}</h3><div className="tracker-line"><span className={`status-tag ${statusClass[project.status]}`}><i />{statusLabel[project.status]}</span><span>截止 {formatDate(project.deadline)}</span><span>✦ {getMatch(project)}</span></div>{trackers[project.id]?.note && <div className="note-line"><span>▰</span>{trackers[project.id].note}</div>}</div><div className="tracker-actions"><select value={trackers[project.id]?.status ?? "暂未处理"} onClick={(event) => event.stopPropagation()} onChange={(event) => onUpdateTracker(project, event.target.value as ApplicationStatus)} aria-label={`${project.title}报名状态`}>{["暂未处理", "准备报名", "已报名", "已完成测评", "已参加笔试", "已进入面试", "已结束"].map((status) => <option key={status}>{status}</option>)}</select><button className="favorite-button hearted" onClick={(event) => { event.stopPropagation(); onToggleFavorite(project); }}>♥</button></div></article>) : <EmptyState onReset={() => setFilter("全部")} />}</div></>;
}

function MyProjectsView({ projects: favoriteProjects, trackers, tasks, onOpen, onToggleFavorite, onUpdateTracker, onAddTask, onToggleTask }: { projects: Project[]; trackers: Record<string, { status: ApplicationStatus; note: string }>; tasks: PersonalTask[]; onOpen: (project: Project) => void; onToggleFavorite: (project: Project) => void; onUpdateTracker: (project: Project, status: ApplicationStatus, note?: string) => void; onAddTask: (title: string, projectId?: string) => void; onToggleTask: (taskId: string) => void }) {
  return <><PersonalTasksPanel tasks={tasks} projects={favoriteProjects} onAddTask={onAddTask} onToggleTask={onToggleTask} /><LegacyMyProjectsView projects={favoriteProjects} trackers={trackers} onOpen={onOpen} onToggleFavorite={onToggleFavorite} onUpdateTracker={onUpdateTracker} /></>;
}

function PersonalTasksPanel({ tasks, projects: favoriteProjects, onAddTask, onToggleTask }: { tasks: PersonalTask[]; projects: Project[]; onAddTask: (title: string, projectId?: string) => void; onToggleTask: (taskId: string) => void }) {
  const [draft, setDraft] = useState("");
  const activeTasks = tasks.filter((task) => task.status !== "已取消");
  return <div className="surface personal-task-board"><div className="surface-heading"><div><span className="section-kicker">PERSONAL ACTIONS</span><h3>我的求职待办</h3></div><span className="task-count">{activeTasks.filter((task) => task.status !== "已完成").length} 项待处理</span></div><p className="task-board-copy">把收藏的招聘项目变成下一步行动，系统会根据报名状态给出简单提示。</p><div className="task-add-row"><input value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="添加待办，例如：修改技术岗位简历" onKeyDown={(event) => { if (event.key === "Enter" && draft.trim()) { onAddTask(draft.trim(), favoriteProjects[0]?.id); setDraft(""); } }} /><button className="primary-button" onClick={() => { if (draft.trim()) { onAddTask(draft.trim(), favoriteProjects[0]?.id); setDraft(""); } }}>＋ 添加待办</button></div><div className="personal-task-list">{activeTasks.slice(0, 5).map((task) => { const project = favoriteProjects.find((item) => item.id === task.projectId) ?? projects.find((item) => item.id === task.projectId); return <button className={`personal-task-row ${task.status === "已完成" ? "done" : ""}`} key={task.id} onClick={() => onToggleTask(task.id)}><span className="task-check">{task.status === "已完成" ? "✓" : ""}</span><span><strong>{task.title}</strong><small>{project ? project.shortName : "个人待办"} · {task.due ?? "自定义时间"}{task.suggested && <em>系统建议</em>}</small></span><b>{task.status === "已完成" ? "已完成" : task.status}</b></button>; })}</div></div>;
}

function MessagesView({ notifications, onRead }: { notifications: AppNotification[]; onRead: (id: string) => void }) {
  const messages = notifications.map((notification) => ({ id: notification.id, icon: "◷", title: notification.title, text: notification.body, time: notification.createdAt, unread: !notification.readAt, color: "teal" }));
  const hasMessages = messages.length > 0;
  return <><div className="page-heading"><div><span className="eyebrow"><span className="eyebrow-line" />INBOX</span><h1>提醒中心</h1><p>和你收藏的校招项目有关的重要变化，会在这里提醒你。</p></div></div>{hasMessages ? <><div className="message-banner"><div className="message-banner-icon">◷</div><div><strong>提醒已开启</strong><p>收藏项目的截止、开始和信息变化会在这里显示。</p></div><span className="plain-tag">站内提醒</span></div><div className="message-list">{messages.map((notification) => <article className={`message-card ${notification.unread ? "unread" : ""}`} key={notification.id}><div className={`message-icon ${notification.color}`}>{notification.icon}</div><div className="message-copy"><div><strong>{notification.title}</strong>{notification.unread && <span className="unread-dot" />}</div><p>{notification.text}</p><small>{notification.time}</small></div>{notification.unread && <button className="message-arrow" onClick={() => onRead(notification.id)} aria-label="标记已读">✓</button>}</article>)}</div></> : <div className="surface empty-state"><div className="empty-state-icon">◌</div><h3>暂无提醒</h3><p>收藏招聘后，我们会在重要报名时间前提醒你。</p></div>}</>;
}

type PublicSourceRecord = {
  id: string;
  name: string;
  category: string | null;
  categoryLabel: string;
  sourceUrl: string | null;
  sourceDomain: string | null;
  level: string;
  discoveryStatus: string;
  statusLabel: string;
  normalFrequency: string;
  lastVerifiedAt: string | null;
  requiresManualReview: boolean;
  automationAllowed: boolean;
  note: string;
  opportunityCount: number;
};

function PublicSourceDirectory({ onOpenRecruitment }: { onOpenRecruitment: (sourceName: string) => void }) {
  const [sources, setSources] = useState<PublicSourceRecord[]>([]);
  const [summary, setSummary] = useState({ total: 0, verified: 0, needsReview: 0, enterprise: 0, nationalAndProvincial: 0, stateOwned: 0 });
  const [category, setCategory] = useState("全部");
  const [query, setQuery] = useState("");
  const [state, setState] = useState<"loading" | "ready" | "unavailable">("loading");
  const categoryOptions = [
    { value: "全部", label: "全部" },
    { value: "ENTERPRISE", label: "重点企业" },
    { value: "NATIONAL_CIVIL_SERVICE", label: "国考" },
    { value: "PROVINCIAL_CIVIL_SERVICE", label: "省考" },
    { value: "CENTRAL_SOE", label: "央企" },
    { value: "LOCAL_SOE", label: "地方国企" },
    { value: "ENTERPRISE_DISCOVERY", label: "企业发现" },
  ];

  useEffect(() => {
    let active = true;
    fetch("/api/source-directory")
      .then((response) => response.json() as Promise<{ ok?: boolean; sources?: PublicSourceRecord[]; summary?: typeof summary }>)
      .then((payload) => {
        if (!active) return;
        if (!payload.ok || !Array.isArray(payload.sources)) {
          setState("unavailable");
          return;
        }
        setSources(payload.sources);
        if (payload.summary) setSummary(payload.summary);
        setState("ready");
      })
      .catch(() => { if (active) setState("unavailable"); });
    return () => { active = false; };
  }, []);

  const visible = sources.filter((source) => {
    const text = `${source.name} ${source.categoryLabel} ${source.sourceDomain ?? ""} ${source.note}`.toLowerCase();
    return (category === "全部" || source.category === category) && (!query.trim() || text.includes(query.trim().toLowerCase()));
  });

  return <>
    <div className="page-heading source-directory-heading"><div><span className="eyebrow"><span className="eyebrow-line" />PUBLIC SOURCE DIRECTORY</span><h1>全国来源目录</h1><p>公开整理重点企业、国考、省考、央企和地方国企的官方信息入口。</p></div><span className="source-directory-status">来源档案公开展示</span></div>
    <div className="source-directory-guard"><span>i</span><div><strong>请先看清：来源目录不等同于招聘岗位</strong><p>这里只展示来源及核验状态。已有正式招聘项目的来源会标出数量并可直接查看；没有具体公告的来源不会被伪装成招聘岗位。</p></div></div>
    <div className="source-directory-summary"><div><strong>{summary.total}</strong><span>已登记来源</span></div><div><strong>{summary.verified}</strong><span>已核验入口</span></div><div><strong>{summary.needsReview}</strong><span>待人工核验</span></div><div><strong>{summary.enterprise}</strong><span>重点企业</span></div><div><strong>{summary.nationalAndProvincial}</strong><span>国考 / 省考</span></div><div><strong>{summary.stateOwned}</strong><span>央企 / 地方国企</span></div></div>
    <div className="source-directory-toolbar"><div className="list-search"><span>⌕</span><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索来源名称、地区或域名" /></div><div className="source-directory-count">显示 <strong>{visible.length}</strong> 条</div></div>
    <div className="source-directory-filters" aria-label="来源分类">{categoryOptions.map((item) => <button key={item.value} className={category === item.value ? "active" : ""} onClick={() => setCategory(item.value)}>{item.label}</button>)}</div>
    {state === "loading" && <div className="surface empty-state"><h3>正在读取来源目录</h3><p>只展示生产数据库中的正式来源档案。</p></div>}
    {state === "unavailable" && <div className="surface empty-state"><h3>来源目录暂时不可用</h3><p>数据库读取失败，平台不会用静态样例替代正式来源目录。</p></div>}
    {state === "ready" && <div className="source-directory-list">{visible.length ? visible.map((source) => <article className="source-directory-card" key={source.id}><div className="source-directory-card-top"><div><span className={`source-level-badge level-${source.level.slice(0, 1)}`}>{source.level}来源</span><strong>{source.name}</strong><small>{source.categoryLabel} · {source.sourceDomain ?? "官方入口待人工核验"}</small></div><span className={`source-directory-state ${source.discoveryStatus === "VERIFIED" ? "verified" : "pending"}`}><i />{source.statusLabel}</span></div><div className="source-directory-card-meta"><span>检查频率：{source.normalFrequency === "EVERY_7_DAYS" ? "每7天" : source.normalFrequency === "DAILY" ? "每日" : "人工检查"}</span><span>自动采集：{source.automationAllowed ? "允许" : "禁止"}</span><span>人工审核：{source.requiresManualReview ? "必须" : "否"}</span>{source.lastVerifiedAt && <span>最近核验：{source.lastVerifiedAt.slice(0, 10)}</span>}{source.opportunityCount > 0 && <span className="source-opportunity-count">已发布招聘：{source.opportunityCount} 个</span>}</div><p>{source.note || "暂无管理员备注"}</p><div className="source-directory-card-footer"><span>{source.opportunityCount > 0 ? "已关联正式招聘信息" : "仅作公开来源索引，不代表已有招聘岗位"}</span><div className="source-directory-card-actions">{source.opportunityCount > 0 && <button className="source-recruitment-link" onClick={() => onOpenRecruitment(source.name)}>查看招聘信息 →</button>}{source.sourceUrl ? <a href={source.sourceUrl} target="_blank" rel="noreferrer">打开官方入口 ↗</a> : <b>待人工补充官方入口</b>}</div></div></article>) : <div className="surface empty-state"><h3>没有匹配的来源</h3><p>换个关键词或切换来源分类。</p></div>}</div>}
  </>;
}

/** 意向招聘类型：与校招机会页「企业类型」筛选同口径。 */
const INTENT_RECRUITMENT_TYPES = ["央企", "地方国企", "互联网公司", "科技企业", "制造业企业", "金融企业", "知名企业"];

/** 毕业年份选项：按当前年份动态生成，保留已保存的年份。 */
function graduationYearOptions(current: string): string[] {
  const thisYear = new Date().getFullYear();
  const years = new Set<string>();
  for (let offset = -1; offset <= 3; offset += 1) years.add(String(thisYear + offset));
  if (/^\d{4}$/.test(current)) years.add(current);
  return [...years].sort();
}

function ProfileView({ profile, onChange, onSave, saving }: { profile: UserProfile; onChange: (profile: UserProfile) => void; onSave: () => void; saving: boolean }) {
  const profileCompletion = getProfileCompletion(profile);
  const cityOptions = regionOptions.filter((region) => region !== "全国");
  const directoryMajors = useMemo(() => majorOptions.flatMap((group) => group.majors), []);
  const majorCategory = majorOptions.find((group) => group.majors.includes(profile.major.trim()))?.category ?? "";
  const savedCustomMajor = Boolean(profile.major.trim()) && !directoryMajors.includes(profile.major.trim());
  const [category, setCategory] = useState(majorCategory);
  const [customMajor, setCustomMajor] = useState(savedCustomMajor);
  const nameMissing = !profile.name.trim();
  const saveLabel = saving ? "保存中…" : "保存资料";

  // 登录后加载或外部改动专业时，同步「学科门类」与「手动填写」状态，避免选择器显示错位。
  useEffect(() => {
    setCategory(majorCategory);
    setCustomMajor(savedCustomMajor);
  }, [majorCategory, savedCustomMajor]);

  const scoreVerdict = profileCompletion.score >= 100
    ? "资料已完善"
    : profileCompletion.score >= 60
      ? "资料完成得不错"
      : profileCompletion.score > 0
        ? "再补几项会更准"
        : "先填几项基础信息";
  const scoreNote = profileCompletion.missing.length
    ? `还差：${profileCompletion.missing.join("、")}`
    : "你的资料已经完整，可以获得更精准的岗位匹配。";

  function toggleCity(city: string) {
    onChange({
      ...profile,
      regions: profile.regions.includes(city) ? profile.regions.filter((item) => item !== city) : [...profile.regions, city].slice(0, 10),
    });
  }

  function toggleIntentType(type: string) {
    onChange({
      ...profile,
      recruitmentTypes: profile.recruitmentTypes.includes(type)
        ? profile.recruitmentTypes.filter((item) => item !== type)
        : [...profile.recruitmentTypes, type],
    });
  }

  function selectCategory(next: string) {
    setCategory(next);
    setCustomMajor(false);
    if (!next) return;
    // 切换门类时不清空已选专业；只有专业确实不属于新门类时才清空，避免误伤。
    const majors = majorOptions.find((group) => group.category === next)?.majors ?? [];
    if (profile.major && !majors.includes(profile.major)) onChange({ ...profile, major: "" });
  }

  function selectMajor(next: string) {
    if (next === "__custom__") {
      setCustomMajor(true);
      onChange({ ...profile, major: "" });
      return;
    }
    setCustomMajor(false);
    onChange({ ...profile, major: next });
  }

  return <>
    <div className="page-heading">
      <div><span className="eyebrow"><span className="eyebrow-line" />YOUR PROFILE</span><h1>求职资料</h1><p>告诉我们你的方向，校招路标会用规则帮你找到值得关注的项目。</p></div>
      <button className="primary-button" onClick={onSave} disabled={saving}>{saveLabel} <span>✓</span></button>
    </div>
    <div className="profile-layout">
      <div className="surface form-surface">
        <div className="form-section">
          <div className="form-section-title"><span className="form-number">01</span><div><h3>基础信息</h3><p>用于计算毕业年份和学历匹配。</p></div></div>
          <div className="form-grid">
            <label className="field">
              <span>称呼{nameMissing && <em className="field-required">必填</em>}</span>
              <input className={nameMissing ? "input-invalid" : undefined} value={profile.name} maxLength={20} placeholder="例如：小林" onChange={(event) => onChange({ ...profile, name: event.target.value })} />
              {nameMissing && <small className="field-error">填写后保存，方便我们称呼你</small>}
            </label>
            <label className="field"><span>毕业年份</span><select value={profile.graduation} onChange={(event) => onChange({ ...profile, graduation: event.target.value })}>{graduationYearOptions(profile.graduation).map((year) => <option key={year} value={year}>{year} 届</option>)}</select></label>
            <label className="field"><span>当前学历</span><select value={profile.degree} onChange={(event) => onChange({ ...profile, degree: event.target.value })}><option>大专</option><option>本科</option><option>硕士</option><option>博士</option></select></label>
          </div>
          <div className="field field-wide">
            <span>意向招聘类型 <small className="field-hint">{profile.recruitmentTypes.length ? `已选 ${profile.recruitmentTypes.length} 类` : "不选表示不限"}</small></span>
            <div className="region-picker" role="group" aria-label="意向招聘类型">
              {INTENT_RECRUITMENT_TYPES.map((type) => (
                <button type="button" key={type} className={profile.recruitmentTypes.includes(type) ? "selected" : ""} aria-pressed={profile.recruitmentTypes.includes(type)} onClick={() => toggleIntentType(type)}>{type}{profile.recruitmentTypes.includes(type) && <span>✓</span>}</button>
              ))}
            </div>
          </div>
        </div>
        <div className="form-section">
          <div className="form-section-title"><span className="form-number">02</span><div><h3>专业方向</h3><p>匹配结果仅作筛选参考，以官方要求为准。</p></div></div>
          <div className="form-grid">
            <label className="field">
              <span>学科门类</span>
              <select value={category} onChange={(event) => selectCategory(event.target.value)}>
                <option value="">请选择学科门类</option>
                {majorOptions.map((group) => <option key={group.category} value={group.category}>{group.category}</option>)}
              </select>
            </label>
            <label className="field">
              <span>具体专业</span>
              <select value={customMajor ? "__custom__" : profile.major} onChange={(event) => selectMajor(event.target.value)}>
                <option value="">请选择具体专业</option>
                {majorOptions.filter((group) => !category || group.category === category).map((group) => (
                  <optgroup key={group.category} label={group.category}>
                    {group.majors.map((major) => <option key={major} value={major}>{major}</option>)}
                  </optgroup>
                ))}
                <option value="__custom__">其他专业（手动填写）</option>
              </select>
            </label>
          </div>
          {customMajor && <label className="field field-wide">
            <span>手动填写专业 <small className="field-hint">目录里没有时填这里，最多 60 字</small></span>
            <input value={profile.major} maxLength={60} placeholder="例如：智能科学与技术" onChange={(event) => onChange({ ...profile, major: event.target.value })} />
          </label>}
          {!customMajor && <small className="field-hint field-hint-inline">选择学科门类后，具体专业只显示该门类下的专业。</small>}
          <label className="check-row"><input type="checkbox" checked={profile.acceptAnyMajor} onChange={(event) => onChange({ ...profile, acceptAnyMajor: event.target.checked })} /><span className="fake-checkbox">✓</span><span><strong>愿意查看不限专业的招聘</strong><small>在匹配结果中展示不限专业项目</small></span></label>
        </div>
        <div className="form-section">
          <div className="form-section-title"><span className="form-number">03</span><div><h3>地区偏好</h3><p>选择想关注的城市；勾选「全国均可」表示不限地区。</p></div></div>
          <label className="check-row"><input type="checkbox" checked={profile.nationwide} onChange={(event) => onChange({ ...profile, nationwide: event.target.checked })} /><span className="fake-checkbox">✓</span><span><strong>全国均可</strong><small>不限制城市，匹配结果包含所有地区</small></span></label>
          {!profile.nationwide && <div className="region-picker profile-region-picker" role="group" aria-label="意向城市">
            {cityOptions.map((city) => (
              <button type="button" key={city} className={profile.regions.includes(city) ? "selected" : ""} aria-pressed={profile.regions.includes(city)} onClick={() => toggleCity(city)}>{city}{profile.regions.includes(city) && <span>✓</span>}</button>
            ))}
          </div>}
        </div>
      </div>
      <aside className="profile-aside">
        <div className="profile-score">
          <span className="score-label">PROFILE SCORE</span>
          <div className="score-ring"><strong>{profileCompletion.score}</strong><small>/ 100</small></div>
          <h3>{scoreVerdict}</h3>
          <p>{scoreNote}</p>
          <button onClick={onSave} disabled={saving}>{saving ? "保存中…" : "保存并更新资料"} <span>→</span></button>
        </div>
        <div className="tip-list"><h4>填写小提示</h4><div><span>01</span>专业选择越具体，匹配结果越有参考价值</div><div><span>02</span>信息仅用于筛选，不代表最终报名资格</div></div>
      </aside>
    </div>
    <div className="profile-mobile-save">
      <span>完成度 {profileCompletion.score} / 100</span>
      <button className="primary-button" onClick={onSave} disabled={saving}>{saveLabel}</button>
    </div>
  </>;
}

function MembershipCenter({ onNotify, onMembershipChange }: { onNotify: (message: string) => void; onMembershipChange: (membership: MembershipInfo) => void }) {
  const [snapshot, setSnapshot] = useState<{ membership: MembershipInfo; enforcementEnabled: boolean; customerService: { wechat: string | null; qrAvailable: boolean } } | null>(null);
  const [loading, setLoading] = useState(true);
  const [code, setCode] = useState("");
  const [redeeming, setRedeeming] = useState(false);
  const [error, setError] = useState("");
  const [serviceOpen, setServiceOpen] = useState(false);
  const [clock, setClock] = useState(Date.now());

  async function refresh() {
    const response = await fetch("/api/membership");
    const payload = await response.json().catch(() => ({})) as { ok?: boolean; membership?: MembershipInfo; enforcementEnabled?: boolean; customerService?: { wechat: string | null; qrAvailable: boolean } };
    if (!response.ok || !payload.ok || !payload.membership) throw new Error("会员信息暂时无法读取");
    const next = { membership: payload.membership, enforcementEnabled: payload.enforcementEnabled === true, customerService: payload.customerService ?? { wechat: null, qrAvailable: false } };
    setSnapshot(next);
    onMembershipChange(next.membership);
  }

  useEffect(() => {
    let active = true;
    fetch("/api/membership")
      .then(async (response) => ({ response, payload: await response.json().catch(() => ({})) as { ok?: boolean; membership?: MembershipInfo; enforcementEnabled?: boolean; customerService?: { wechat: string | null; qrAvailable: boolean } } }))
      .then(({ response, payload }) => {
        if (!active) return;
        if (!response.ok || !payload.ok || !payload.membership) throw new Error("会员信息暂时无法读取");
        const next = { membership: payload.membership, enforcementEnabled: payload.enforcementEnabled === true, customerService: payload.customerService ?? { wechat: null, qrAvailable: false } };
        setSnapshot(next);
        onMembershipChange(next.membership);
      })
      .catch((cause) => { if (active) setError(cause instanceof Error ? cause.message : "会员信息暂时无法读取"); })
      .finally(() => { if (active) setLoading(false); });
    const timer = window.setInterval(() => setClock(Date.now()), 60_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [onMembershipChange]);

  async function redeem(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!code.trim()) return;
    setRedeeming(true);
    setError("");
    try {
      const response = await fetch("/api/membership/redeem", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code }) });
      const payload = await response.json().catch(() => ({})) as { ok?: boolean; error?: string; membership?: MembershipInfo; message?: string };
      if (!response.ok || !payload.ok) {
        const errors: Record<string, string> = {
          activation_code_invalid: "激活码格式不正确，请检查后重试。",
          activation_code_invalid_or_used: "激活码无效、已使用或已禁用，请联系购买渠道核实。",
          admin_membership_exempt: "管理员账号无需兑换会员。",
        };
        throw new Error(errors[payload.error ?? ""] ?? "兑换暂时失败，请稍后重试。");
      }
      setCode("");
      await refresh();
      onNotify(payload.message ?? "会员已激活");
      window.setTimeout(() => window.location.reload(), 700);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "兑换暂时失败，请稍后重试。");
    } finally {
      setRedeeming(false);
    }
  }

  const member = snapshot?.membership;
  const expiry = member?.status === "active" ? member.membershipEndsAt : member?.trialEndsAt;
  const totalMinutes = expiry ? Math.max(0, Math.ceil((Date.parse(expiry) - clock) / 60_000)) : 0;
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const statusLabel = member?.status === "admin" ? "管理员永久豁免" : member?.status === "active" ? "会员有效" : member?.status === "trial" ? "免费试用中" : "免费试用已结束";
  const service = snapshot?.customerService;

  return <section className="membership-page">
    <div className="page-heading"><div><span className="eyebrow"><span className="eyebrow-line" />MEMBERSHIP</span><h1>会员中心</h1><p>管理试用状态、会员期限，或使用客服提供的激活码。</p></div></div>
    {loading && <div className="surface membership-loading">正在读取会员状态…</div>}
    {!loading && !member && <div className="surface membership-loading" role="alert">{error || "会员信息暂时无法读取，请稍后刷新。"}</div>}
    {member && <>
      <article className={`membership-hero membership-${member.status}`}>
        <span className="membership-eyebrow">YOUR ACCESS</span>
        <h2>{statusLabel}</h2>
        {member.status === "admin" && <p>管理员账号永久拥有全部系统功能。</p>}
        {member.status === "trial" && <><p>试用从注册时刻开始计算，共 72 小时。</p><div className="membership-countdown"><strong>{days}</strong><span>天</span><strong>{hours}</strong><span>小时</span><strong>{minutes}</strong><span>分钟</span><small>剩余试用时间</small></div><p className="membership-end-date">试用截止：{member.trialEndsAt ? new Date(member.trialEndsAt).toLocaleString("zh-CN", { hour12: false }) : "待初始化"}</p></>}
        {member.status === "active" && <><p>当前套餐：{MEMBERSHIP_PLANS[member.currentPlan as MembershipPlanKey]?.label ?? "会员套餐"}</p><div className="membership-countdown"><strong>{days}</strong><span>天</span><strong>{hours}</strong><span>小时</span><strong>{minutes}</strong><span>分钟</span><small>剩余会员时间</small></div><p className="membership-end-date">会员截止：{member.membershipEndsAt ? new Date(member.membershipEndsAt).toLocaleString("zh-CN", { hour12: false }) : "—"}</p></>}
        {member.status === "expired" && <p>账号仍可登录。添加客服微信购买后，输入激活码即可恢复招聘浏览、收藏与提醒等功能。</p>}
        {snapshot?.enforcementEnabled === false && member.status !== "admin" && <div className="membership-observation">当前为观察模式：会员状态照常显示，但尚未启用功能拦截。</div>}
      </article>
      <div className="membership-plan-grid">
        {(Object.values(MEMBERSHIP_PLANS)).map((plan) => <article className="surface membership-plan-card" key={plan.key}><span>{plan.label}</span><strong>¥{plan.price.toFixed(1)}</strong><small>{plan.durationDays} 天</small><button className="secondary-button" onClick={() => setServiceOpen(true)}>添加客服微信</button></article>)}
      </div>
      {member.status !== "admin" && <div className="surface membership-redeem"><div><h3>已有激活码？</h3><p>输入客服提供的激活码，会员时长会从当前有效期之后接续。</p></div><form onSubmit={redeem}><input value={code} onChange={(event) => setCode(event.target.value.toUpperCase())} autoCapitalize="characters" autoComplete="off" placeholder="例如 M-ABCD-2345" aria-label="会员激活码" /><button className="primary-button" disabled={redeeming || !code.trim()}>{redeeming ? "正在兑换…" : "兑换激活码"}</button></form>{error && <p className="membership-error" role="alert">{error}</p>}</div>}
    </>}
    {serviceOpen && <div className="customer-service-backdrop" role="presentation" onMouseDown={() => setServiceOpen(false)}><section className="customer-service-modal" role="dialog" aria-modal="true" aria-labelledby="customer-service-title" onMouseDown={(event) => event.stopPropagation()}><button className="customer-service-close" onClick={() => setServiceOpen(false)} aria-label="关闭">×</button><span className="membership-eyebrow">CUSTOMER SERVICE</span><h2 id="customer-service-title">添加客服微信</h2>{service?.qrAvailable && <img src="/customer-service-wechat.png" alt="客服微信二维码" />}{service?.wechat ? <><p>客服微信号</p><code>{service.wechat}</code><button className="primary-button" onClick={() => { void navigator.clipboard?.writeText(service.wechat!).then(() => onNotify("客服微信号已复制")).catch(() => onNotify("请手动复制客服微信号")); }}>复制微信号</button></> : <p>客服微信暂未配置，请稍后再试。</p>}</section></div>}
  </section>;
}

function MembershipExpiryModal({ onClose, onOpenMembership }: { onClose: () => void; onOpenMembership: () => void }) {
  return <div className="membership-expiry-backdrop" role="presentation" onMouseDown={onClose}><section className="membership-expiry-modal" role="dialog" aria-modal="true" aria-labelledby="membership-expiry-title" onMouseDown={(event) => event.stopPropagation()}><span className="membership-expiry-mark">◇</span><span className="membership-eyebrow">TRIAL ENDED</span><h2 id="membership-expiry-title">免费试用已结束</h2><p>你的账号仍可登录。购买会员并兑换激活码后，即可继续查看招聘、收藏机会和使用提醒。</p><div><button className="secondary-button" onClick={onClose}>稍后再看</button><button className="primary-button" onClick={onOpenMembership}>查看套餐并兑换</button></div></section></div>;
}

function AboutView({ brand }: { brand: BrandConfig }) {
  return <><div className="page-heading"><div><span className="eyebrow"><span className="eyebrow-line" />ABOUT SIGNPOST</span><h1>关于{brand.name}</h1><p>{brand.marketingCopy}</p></div></div><div className="about-layout"><div className="surface about-main"><div className="about-quote">“少一点错过，多一点准备。”</div><p>{brand.marketingCopy}平台聚合企业、央国企及后续招录模块的公开信息，帮助你按专业、学历、地区和时间筛选机会，也可以收藏、设置提醒和记录申请进度。</p><div className="about-points"><div><span>01</span><strong>公开来源</strong><small>信息来自企业官网、官方账号与高校就业渠道</small></div><div><span>02</span><strong>规则匹配</strong><small>匹配结果帮助筛选，不替代招聘方审核</small></div><div><span>03</span><strong>保持更新</strong><small>展示最近核验时间和信息变更记录</small></div></div></div><div className="surface disclaimer-card"><span className="notice-icon">i</span><h3>重要说明</h3><p>{brand.disclaimer}</p><div className="source-legend"><strong>信息来源级别</strong><span><b>A</b> 企业官方招聘网站或政府网站</span><span><b>B</b> 企业官方公众号、官方招聘账号</span><span><b>C</b> 高校就业网站转载</span><span><b>D</b> 第三方平台或用户提交</span></div></div></div></>;
}

function CenteredProjectModal({ project, userMajor, isFavorite, tracker, reminderSettings, onClose, onToggleFavorite, onUpdateTracker, onUpdateReminderSettings, onOpenCorrection, onNotify }: { project: Project; userMajor: string; isFavorite: boolean; tracker?: { status: ApplicationStatus; note: string }; reminderSettings?: ReminderSettings; onClose: () => void; onToggleFavorite: () => void; onUpdateTracker: (status: ApplicationStatus, note?: string) => void; onUpdateReminderSettings: (patch: Partial<ReminderSettings>) => void; onOpenCorrection: () => void; onNotify: (message: string) => void }) {
  const [note, setNote] = useState(tracker?.note ?? "");
  const match = getMatch(project, userMajor);
  const announcementUrl = safeExternalUrl(project.announcementUrl);
  const applicationUrl = safeExternalUrl(project.applicationUrl);
  const recruitmentTypeLabel = project.displayType === "OFFICIAL_RECRUITMENT_ENTRY" ? "官方招聘入口" : "校园招聘";
  const batchLabel = project.graduationYears.length ? project.graduationYears.map((year) => `${year}届`).join("、") : project.batch || "招聘批次待确认";

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [onClose]);

  return (
    <div className="job-detail-modal-backdrop" role="presentation" onClick={onClose}>
      <section className="job-detail-modal" role="dialog" aria-modal="true" aria-labelledby="job-detail-title" onClick={(event) => event.stopPropagation()}>
        <header className="job-detail-modal-header">
          <button className="job-detail-mobile-back" onClick={onClose} aria-label="返回校招机会">←</button>
          <div className={`company-mark large ${project.logoTone}`}>{project.shortName.slice(0, 1)}</div>
          <div className="job-detail-modal-heading">
            <div className="job-detail-company-line"><strong>{project.company}</strong><span className="official-tag">真实数据</span><span className="official-tag">{project.sourceLevel}来源</span></div>
            <h2 id="job-detail-title">{project.title}</h2>
            <div className="project-tags"><span className={`status-tag ${statusClass[project.status]}`}><i />{project.displayType === "OFFICIAL_RECRUITMENT_ENTRY" ? "官方入口" : statusLabel[project.status]}</span><span className="plain-tag">{recruitmentTypeLabel}</span><span className="plain-tag">{batchLabel}</span></div>
          </div>
          <button className="job-detail-modal-close" onClick={onClose} aria-label="关闭招聘详情">×</button>
        </header>

        <main className="job-detail-modal-main">
          <section className="job-detail-section">
            <div className="detail-title"><span>01</span><h3>基本信息</h3></div>
            <div className="job-detail-info-grid">
              <div><span>招聘单位</span><strong>{project.company}</strong></div>
              <div><span>工作地区</span><strong>{project.regions.join(" · ") || "以官方公告为准"}</strong></div>
              <div><span>招聘对象</span><strong>{project.graduationYears.length ? project.graduationYears.map((year) => `${year}届毕业生`).join("、") : "以官方公告为准"}</strong></div>
              <div><span>招聘批次</span><strong>{batchLabel}</strong></div>
              <div><span>学历要求</span><strong>{project.degrees.join(" / ") || "以官方公告为准"}</strong></div>
              <div><span>发布时间</span><strong>{project.displayType === "OFFICIAL_RECRUITMENT_ENTRY" ? "以官方公告为准" : formatDate(project.publishedAt)}</strong></div>
              <div><span>截止时间</span><strong>{project.displayType === "OFFICIAL_RECRUITMENT_ENTRY" ? "以官方公告为准" : formatDateWithWeekday(project.deadline)}</strong></div>
              <div><span>信息状态</span><strong className="job-detail-status-value">{project.displayType === "OFFICIAL_RECRUITMENT_ENTRY" ? "官方入口，人工核验" : statusLabel[project.status]}</strong></div>
            </div>
          </section>

          <section className="job-detail-section">
            <div className="detail-title"><span>02</span><h3>招聘简介</h3></div>
            <div className="job-detail-copy-card"><p className="job-detail-description">{project.intro || "暂无详细招聘简介，请查看官方公告获取完整招聘内容。"}</p></div>
          </section>

          <section className="job-detail-section">
            <div className="detail-title"><span>03</span><h3>专业要求</h3></div>
            <div className="job-detail-major-card"><p className="job-detail-description">{project.originalMajors || "专业要求以官方招聘公告及岗位详情为准。"}</p>{project.majors.length > 0 ? <div className="job-detail-major-tags">{project.majors.map((major) => <span key={major}>{major}</span>)}</div> : <span className="job-detail-major-empty">暂未获取完整专业原文</span>}</div>
          </section>

          <section className="job-detail-section match-result">
            <div className="detail-title"><span>04</span><h3>我的专业匹配</h3></div>
            <div className={`match-result-box ${match === "不限专业" ? "any" : ""}`}><span className="match-result-icon">✦</span><div className="match-result-content"><div className="match-result-heading"><span>匹配结果</span><strong>{match}</strong></div><p>{match === "明确匹配" ? "你的专业出现在招聘标准专业标签中。" : match === "不限专业" ? "该项目未限制专业，值得直接查看具体岗位。" : "根据你的专业大类与招聘原文进行匹配，仅供筛选参考。"}</p><small>最终报名资格以招聘单位官方审核结果为准。</small></div></div>
          </section>

          <section className="job-detail-section">
            <div className="detail-title"><span>05</span><h3>我的跟进</h3></div>
            <div className="job-detail-tracker-card"><label className="job-detail-control-field"><span>当前状态</span><select value={tracker?.status ?? "暂未处理"} onChange={(event) => onUpdateTracker(event.target.value as ApplicationStatus)} aria-label="报名状态"><option>暂未处理</option><option>准备报名</option><option>已报名</option><option>已完成测评</option><option>已参加笔试</option><option>已进入面试</option><option>已结束</option></select></label><label className="job-detail-note-field"><span>个人备注</span><textarea value={note} onChange={(event) => setNote(event.target.value)} placeholder="添加个人备注，例如投递时间、笔试时间、岗位偏好" /></label><button className="job-detail-save-note" onClick={() => { onUpdateTracker(tracker?.status ?? "准备报名", note); onNotify("个人备注已保存"); }}>保存备注</button></div>
          </section>

          <ReminderControls project={project} isFavorite={isFavorite} settings={reminderSettings} onUpdate={onUpdateReminderSettings} />
        </main>

        <footer className="job-detail-modal-footer">
          <div className="job-detail-source"><strong>数据来源</strong><span>{project.sourceName || "官方招聘来源"}</span><small>最近核验：{formatDate(project.verifiedAt)}</small></div>
          <div className="job-detail-modal-actions">
            <button className="text-button correction-button" onClick={onOpenCorrection}>提交纠错</button>
            <button className={`secondary-button favorite-action ${isFavorite ? "active" : ""}`} onClick={onToggleFavorite}>{isFavorite ? "♥ 已收藏" : "♡ 收藏"}</button>
            {announcementUrl && <a className="secondary-button" href={announcementUrl} target="_blank" rel="noopener noreferrer">查看官方公告 <span>↗</span></a>}
            {applicationUrl && <a className="primary-button" href={applicationUrl} target="_blank" rel="noopener noreferrer">前往官方报名 <span>↗</span></a>}
          </div>
        </footer>
      </section>
    </div>
  );
}


function ReminderControls({ project, isFavorite, settings, onUpdate }: { project: Project; isFavorite: boolean; settings?: ReminderSettings; onUpdate: (patch: Partial<ReminderSettings>) => void }) {
  const eligible = hasExplicitDeadline(project);
  if (!eligible) return <section className="job-detail-section job-detail-reminder-section"><div className="detail-title"><span>06</span><h3>报名截止提醒</h3></div><div className="reminder-note"><span>◷</span><div><strong>{project.deadline ? "截止时间需要人工复核" : "暂未公布明确截止日期"}</strong><small>{project.deadline ? "当前不会生成固定日期倒计时提醒。" : "收藏后，时间更新并核验后才会生成截止提醒。"}</small></div></div></section>;
  const current = settings ?? DEFAULT_REMINDER_SETTINGS;
  return <section className="job-detail-section job-detail-reminder-section reminder-controls"><div className="detail-title"><span>06</span><h3>报名截止提醒</h3><span className={isFavorite && current.enabled ? "reminder-enabled" : "reminder-disabled"}>{isFavorite && current.enabled ? "已开启提醒" : "收藏后自动开启"}</span></div><div className="reminder-options"><label><input type="checkbox" checked={current.remind7Days} disabled={!isFavorite} onChange={(event) => onUpdate({ remind7Days: event.target.checked })} /><span>截止前7天</span></label><label><input type="checkbox" checked={current.remind3Days} disabled={!isFavorite} onChange={(event) => onUpdate({ remind3Days: event.target.checked })} /><span>截止前3天</span></label><label><input type="checkbox" checked={current.remind1Day} disabled={!isFavorite} onChange={(event) => onUpdate({ remind1Day: event.target.checked })} /><span>截止前1天</span></label><label><input type="checkbox" checked={current.remindSameDay} disabled={!isFavorite} onChange={(event) => onUpdate({ remindSameDay: event.target.checked })} /><span>当天提醒</span></label><label><input type="checkbox" checked={current.changeNotificationEnabled} disabled={!isFavorite} onChange={(event) => onUpdate({ changeNotificationEnabled: event.target.checked })} /><span>招聘信息变更</span></label></div><small className="reminder-footnote">{isFavorite ? "站内消息会在这里展示；取消收藏后，未来未发送提醒会被取消。" : "收藏这个项目后，系统会按选中的时间点创建站内提醒。"}</small></section>;
}

function CorrectionModal({ project, onClose, onSubmit }: { project: Project; onClose: () => void; onSubmit: (type: string, description: string) => Promise<{ ok: boolean; error?: string }> }) {
  const [type, setType] = useState("");
  const [description, setDescription] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !submitting) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose, submitting]);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    if (!type) {
      setError("请选择纠错类型");
      return;
    }
    const cleanDescription = description.trim();
    if (!cleanDescription) {
      setError("请填写补充说明");
      return;
    }
    if (cleanDescription.length > 500) {
      setError("补充说明不能超过500字");
      return;
    }

    setSubmitting(true);
    const result = await onSubmit(type, cleanDescription);
    setSubmitting(false);
    if (!result.ok) {
      setError(result.error ?? "提交失败，请稍后重试");
      return;
    }
    setSubmitted(true);
    window.setTimeout(onClose, 1300);
  }

  const requestClose = () => { if (!submitting) onClose(); };
  return <div className="correction-submit-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) requestClose(); }}>
    <section className="correction-submit-modal" role="dialog" aria-modal="true" aria-labelledby="correction-modal-title" onMouseDown={(event) => event.stopPropagation()}>
      <button className="correction-submit-close" type="button" aria-label="关闭纠错弹窗" disabled={submitting} onClick={requestClose}>×</button>
      {submitted ? <div className="correction-submit-success" role="status"><span>✓</span><h2>已提交</h2><p>感谢反馈，我们会尽快核验这条招聘信息。</p></div> : <>
        <header className="correction-submit-header"><span className="correction-submit-icon">✎</span><h2 id="correction-modal-title">提交信息纠错</h2><p>帮助我们保持招聘信息准确</p></header>
        <div className="correction-submit-opportunity"><span>当前招聘</span><strong title={project.title}>{project.title}</strong></div>
        <form onSubmit={(event) => void submit(event)}>
          <label className="correction-submit-field"><span>纠错类型 <b>*</b></span><select required value={type} disabled={submitting} onChange={(event) => setType(event.target.value)}><option value="">请选择纠错类型</option><option>官方链接失效</option><option>招聘已截止</option><option>招聘信息错误</option><option>招聘信息重复</option><option>招聘已取消</option><option>专业/岗位信息错误</option><option>时间信息错误</option><option>其他</option></select></label>
          <label className="correction-submit-field"><span>补充说明 {type === "其他" && <b>*</b>}</span><textarea required maxLength={500} rows={4} disabled={submitting} value={description} onChange={(event) => setDescription(event.target.value)} placeholder="请描述具体问题，例如官网链接已失效、截止时间有误、招聘已经结束等。" /><small>{description.length} / 500</small></label>
          {error && <p className="correction-submit-error" role="alert">{error}</p>}
          <footer className="correction-submit-actions"><button className="secondary-button" type="button" disabled={submitting} onClick={requestClose}>取消</button><button className="primary-button" type="submit" disabled={submitting || !type || !description.trim()}>{submitting ? "正在提交..." : <>提交纠错 <span>→</span></>}</button></footer>
        </form>
      </>}
    </section>
  </div>;
}


function LoginModal({ onClose, onLogin }: { onClose: () => void; onLogin: (user: AuthUser) => void }) {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [phone, setPhone] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const response = await fetch(`/api/auth/${mode}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(mode === "register" ? { phone, password, confirmPassword, name } : { phone, password }) });
      const payload = await response.json().catch(() => ({})) as { ok?: boolean; user?: AuthUser; error?: string };
      if (!response.ok || !payload.ok || !payload.user) throw new Error(payload.error ?? (mode === "register" ? "注册失败" : "登录失败"));
      onLogin(payload.user);
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : "操作失败，请稍后重试";
      const messages: Record<string, string> = { invalid_mainland_phone: "请输入正确的中国大陆手机号", password_too_short: "密码至少需要 8 位", password_confirmation_mismatch: "两次密码不一致", phone_already_registered: "该手机号已经注册，请直接登录", invalid_credentials: "手机号或密码错误", role_must_not_be_submitted: "注册请求不允许提交角色" };
      setError(messages[message] ?? message);
    } finally {
      setBusy(false);
    }
  }

  return <div className="modal-backdrop" onMouseDown={onClose}><div className="login-modal" onMouseDown={(event) => event.stopPropagation()}><button className="modal-close" onClick={onClose}>×</button><div className="login-mark">⌁</div><h2>{mode === "login" ? "欢迎回到校招路标" : "注册校招路标"}</h2><p>{mode === "login" ? "使用手机号和密码登录，继续管理你的求职机会。" : "手机号注册后默认为普通求职者账号，可免费试用 3 天。"}</p><div className="login-tabs"><button className={mode === "login" ? "active" : ""} onClick={() => { setMode("login"); setError(""); }}>手机号登录</button><button className={mode === "register" ? "active" : ""} onClick={() => { setMode("register"); setError(""); }}>注册账号</button></div><form onSubmit={submit}><label className="login-field"><span>手机号</span><input value={phone} onChange={(event) => setPhone(event.target.value)} placeholder="请输入中国大陆手机号" inputMode="tel" autoComplete="tel" required /></label>{mode === "register" && <label className="login-field"><span>姓名/昵称（可选）</span><input value={name} onChange={(event) => setName(event.target.value)} placeholder="请输入姓名或昵称" autoComplete="name" /></label>}<label className="login-field"><span>密码</span><input value={password} onChange={(event) => setPassword(event.target.value)} placeholder="请输入密码" type="password" autoComplete={mode === "login" ? "current-password" : "new-password"} required /></label>{mode === "register" && <label className="login-field"><span>确认密码</span><input value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} placeholder="请再次输入密码" type="password" autoComplete="new-password" required /></label>}{error && <p className="login-error" role="alert">{error}</p>}<button className="primary-button login-submit" type="submit" disabled={busy}>{busy ? "处理中…" : mode === "login" ? "登录并继续" : "注册并登录"} <span>→</span></button></form><small className="login-terms">登录即代表你同意《用户协议》和《隐私政策》</small></div></div>;
}

function ProfileQuickPanel({ profile, phone, isAdmin, onClose, onEdit, onMembership, onAdmin, onLogout }: { profile: { name: string; major: string; degree: string; graduation: string }; phone: string | null; isAdmin: boolean; onClose: () => void; onEdit: () => void; onMembership: () => void; onAdmin: () => void; onLogout: () => void }) {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  return <div className="user-popover-layer" onMouseDown={onClose} role="presentation"><aside className="user-popover" role="dialog" aria-label="账号菜单" onMouseDown={(event) => event.stopPropagation()}><div className="user-popover-header"><div className="user-popover-avatar">{getAvatarText({ name: profile.name, phone })}</div><div className="user-popover-identity"><strong>{profile.name || "当前账号"}</strong><span>{profile.graduation}届 · {profile.degree}</span><small>{profile.major || "尚未选择专业"}</small></div><button className="user-popover-close" onClick={onClose} aria-label="关闭账号菜单">×</button></div>{!profile.major ? <button className="user-popover-complete" onClick={onEdit}><span>尚未选择专业</span><b>去完善 <i>›</i></b></button> : <div className="user-popover-major"><span>专业方向</span><strong>{profile.major}</strong></div>}<div className="user-popover-divider" /><div className="user-popover-section"><span className="user-popover-section-label">个人账户</span><div className="user-popover-links"><button className="user-menu-item" onClick={onEdit}><span className="user-menu-icon">◎</span><span>求职资料</span><b>›</b></button><button className="user-menu-item" onClick={onMembership}><span className="user-menu-icon">◇</span><span>会员中心</span><b>›</b></button><button className="user-menu-item" onClick={onClose}><span className="user-menu-icon">◌</span><span>提醒设置</span><b>›</b></button></div></div>{isAdmin && <div className="user-popover-admin"><span className="user-popover-section-label">管理员</span><button className="user-menu-item user-menu-item-admin" onClick={onAdmin}><span className="user-menu-icon">▦</span><span>运营后台</span><b>管理员</b></button></div>}<div className="user-popover-divider" /><div className="user-popover-links user-popover-account-links"><button className="user-menu-item" onClick={onClose}><span className="user-menu-icon">◫</span><span>隐私与账号</span><b>›</b></button><button className="user-menu-item user-menu-item-logout" onClick={onLogout}><span className="user-menu-icon">↪</span><span>退出当前账号</span></button></div></aside></div>;
}
