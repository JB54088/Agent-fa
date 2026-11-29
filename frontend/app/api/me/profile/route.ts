import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getAppUser } from "../../../chatgpt-auth";
import { getDb, schema } from "../../../../../backend/db";
import { regionOptions } from "../../../../../shared/data";

/** 意向招聘类型（与校招机会页「企业类型」筛选保持同一套口径）。 */
const RECRUITMENT_TYPES = ["央企", "地方国企", "互联网公司", "科技企业", "制造业企业", "金融企业", "知名企业"] as const;
const DEGREES = ["大专", "本科", "硕士", "博士"] as const;
/** 地区白名单：沿用站点地区选项，去掉「全国」（用 acceptNationwide 表达）。 */
const REGION_WHITELIST = regionOptions.filter((region) => region !== "全国");
const MAX_NAME = 20;
const MAX_MAJOR = 60;
const MAX_REGIONS = 10;

type ProfilePayload = {
  name: string;
  graduation: string;
  degree: string;
  major: string;
  regions: string[];
  nationwide: boolean;
  acceptAnyMajor: boolean;
  recruitmentTypes: string[];
};

const EMPTY_PROFILE: ProfilePayload = {
  name: "",
  graduation: "",
  degree: "本科",
  major: "",
  regions: [],
  nationwide: false,
  acceptAnyMajor: true,
  recruitmentTypes: [],
};

function toStringArray(value: unknown, allowed: readonly string[], limit: number): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || !allowed.includes(trimmed)) continue;
    seen.add(trimmed);
    if (seen.size >= limit) break;
  }
  return [...seen];
}

/**
 * text[] 在不同驱动下可能是数组，也可能是 Postgres 数组字面量字符串（如 `{北京,杭州}`），
 * 这里统一还原成 string[]，避免读写不一致。
 */
function parseTextArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  if (typeof value !== "string") return [];
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return [];
  const body = trimmed.slice(1, -1).trim();
  if (!body) return [];
  return body.split(",").map((item) => item.trim().replace(/^"(.*)"$/, "$1").replace(/\\(.)/g, "$1"));
}

function unavailable(error: unknown) {
  const message = error instanceof Error ? error.message : "profile_unavailable";
  const status = message.includes("not configured") ? 503 : 500;
  return NextResponse.json({ ok: false, error: "profile_unavailable" }, { status });
}

export async function GET() {
  const user = await getAppUser();
  if (!user?.id) return NextResponse.json({ ok: false, error: "authentication_required" }, { status: 401 });

  try {
    const db = getDb();
    const rows = await db.select({
      displayName: schema.userProfiles.displayName,
      graduationYear: schema.userProfiles.graduationYear,
      degree: schema.userProfiles.degree,
      majorName: schema.majors.name,
      otherMajor: schema.userProfiles.otherMajor,
      pendingMajorText: schema.userProfiles.pendingMajorText,
      regions: schema.userProfiles.regions,
      acceptNationwide: schema.userProfiles.acceptNationwide,
      acceptAnyMajor: schema.userProfiles.acceptAnyMajor,
      preferenceTypes: schema.userProfiles.preferenceTypes,
    })
      .from(schema.userProfiles)
      .leftJoin(schema.majors, eq(schema.majors.id, schema.userProfiles.majorId))
      .where(eq(schema.userProfiles.userId, user.id))
      .limit(1);

    const row = rows[0];
    const profile: ProfilePayload = row ? {
      name: row.displayName ?? "",
      graduation: row.graduationYear ? String(row.graduationYear) : "",
      degree: row.degree || EMPTY_PROFILE.degree,
      major: row.majorName ?? row.otherMajor ?? row.pendingMajorText ?? "",
      regions: parseTextArray(row.regions),
      nationwide: row.acceptNationwide,
      acceptAnyMajor: row.acceptAnyMajor,
      recruitmentTypes: Array.isArray(row.preferenceTypes) ? row.preferenceTypes : [],
    } : { ...EMPTY_PROFILE };

    return NextResponse.json({
      ok: true,
      profile,
      options: { degrees: DEGREES, recruitmentTypes: RECRUITMENT_TYPES },
    });
  } catch (error) {
    return unavailable(error);
  }
}

export async function PUT(request: Request) {
  const user = await getAppUser();
  if (!user?.id) return NextResponse.json({ ok: false, error: "authentication_required" }, { status: 401 });

  let raw: Record<string, unknown>;
  try {
    raw = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ ok: false, error: "invalid_body" }, { status: 400 });
  }

  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const graduation = typeof raw.graduation === "string" ? raw.graduation.trim() : "";
  const degree = typeof raw.degree === "string" ? raw.degree.trim() : "";
  const major = typeof raw.major === "string" ? raw.major.trim() : "";

  if (name.length > MAX_NAME) return NextResponse.json({ ok: false, error: "name_too_long" }, { status: 400 });
  if (major.length > MAX_MAJOR) return NextResponse.json({ ok: false, error: "major_too_long" }, { status: 400 });
  if (degree && !(DEGREES as readonly string[]).includes(degree)) return NextResponse.json({ ok: false, error: "degree_invalid" }, { status: 400 });
  if (graduation && !/^\d{4}$/.test(graduation)) return NextResponse.json({ ok: false, error: "graduation_invalid" }, { status: 400 });

  try {
    const db = getDb();
    // 专业：优先关联官方专业目录（majors），查不到时存为「其他专业」文本，避免丢用户输入。
    let majorId: string | null = null;
    if (major) {
      const matched = await db.select({ id: schema.majors.id }).from(schema.majors).where(eq(schema.majors.name, major)).limit(1);
      majorId = matched[0]?.id ?? null;
    }
    const majorSelectionStatus = majorId ? "selected" : major ? "other" : "unselected";
    const graduationYear = /^\d{4}$/.test(graduation) ? Number(graduation) : new Date().getFullYear();

    const values = {
      graduationYear,
      degree: degree || EMPTY_PROFILE.degree,
      majorId,
      otherMajor: majorId ? null : (major || null),
      pendingMajorText: majorId ? null : (major || null),
      majorSelectionStatus,
      displayName: name || null,
      regions: toStringArray(raw.regions, REGION_WHITELIST, MAX_REGIONS),
      acceptNationwide: raw.nationwide === true,
      acceptAnyMajor: raw.acceptAnyMajor !== false,
      preferenceTypes: toStringArray(raw.recruitmentTypes, RECRUITMENT_TYPES, RECRUITMENT_TYPES.length),
    };

    await db.insert(schema.userProfiles)
      .values({ userId: user.id, ...values })
      .onConflictDoUpdate({
        target: schema.userProfiles.userId,
        set: { ...values, updatedAt: new Date() },
      });

    return NextResponse.json({
      ok: true,
      profile: {
        name,
        graduation: String(graduationYear),
        degree: values.degree,
        major,
        regions: values.regions,
        nationwide: values.acceptNationwide,
        acceptAnyMajor: values.acceptAnyMajor,
        recruitmentTypes: values.preferenceTypes,
      } satisfies ProfilePayload,
    });
  } catch (error) {
    return unavailable(error);
  }
}
