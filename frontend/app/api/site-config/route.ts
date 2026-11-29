import { eq } from "drizzle-orm";
import { neon } from "@neondatabase/serverless";
import { NextResponse } from "next/server";
import { getAppUser } from "../../chatgpt-auth";
import { getDatabaseUrl, getDb, schema } from "../../../../backend/db";
import { siteConfig } from "../../../../shared/data";

/**
 * 站点品牌配置：读写 system_configs 里的 brand_config。
 *
 * - GET 公开只读：前台首屏渲染后用它刷新品牌信息（名称、Logo、首页文案等）。
 * - PUT 需要管理员：运营后台「站点配置」保存后立即生效，不再只存在浏览器 localStorage。
 */

type BrandPayload = {
  name: string;
  logoText: string;
  edition: string;
  homeTitle: string;
  homeSubtitle: string;
  marketingCopy: string;
  disclaimer: string;
  cutoffDays: number;
};

const LIMITS: Record<keyof BrandPayload, number> = {
  name: 40,
  logoText: 3,
  edition: 20,
  homeTitle: 60,
  homeSubtitle: 160,
  marketingCopy: 240,
  disclaimer: 300,
  cutoffDays: 90,
};

const DEFAULT_BRAND: BrandPayload = {
  name: siteConfig.name,
  logoText: siteConfig.logoText,
  edition: siteConfig.edition,
  homeTitle: siteConfig.homeTitle,
  homeSubtitle: siteConfig.homeSubtitle,
  marketingCopy: siteConfig.marketingCopy,
  disclaimer: siteConfig.disclaimer,
  cutoffDays: siteConfig.cutoffDays,
};

async function requireAdmin() {
  const user = await getAppUser();
  if (!user || user.role !== "admin") return null;
  const db = getDb();
  const rows = await db.select({ userId: schema.users.id })
    .from(schema.users)
    .innerJoin(schema.adminUsers, eq(schema.adminUsers.userId, schema.users.id))
    .where(eq(schema.users.email, user.email))
    .limit(1);
  return rows[0] ?? null;
}

/** 把任意输入收敛成合法品牌配置；缺字段/类型不对时回落到代码默认值。 */
function normalizeBrand(input: unknown): BrandPayload {
  const raw = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const text = (key: keyof BrandPayload) => {
    const value = raw[key];
    if (typeof value !== "string") return DEFAULT_BRAND[key] as string;
    const trimmed = value.replace(/\s+/g, " ").trim();
    return trimmed ? trimmed.slice(0, LIMITS[key]) : (DEFAULT_BRAND[key] as string);
  };
  const cutoff = Number(raw.cutoffDays);
  return {
    name: text("name"),
    logoText: text("logoText"),
    edition: text("edition"),
    homeTitle: text("homeTitle"),
    homeSubtitle: text("homeSubtitle"),
    marketingCopy: text("marketingCopy"),
    disclaimer: text("disclaimer"),
    cutoffDays: Number.isFinite(cutoff) && cutoff > 0 && cutoff <= LIMITS.cutoffDays ? Math.round(cutoff) : DEFAULT_BRAND.cutoffDays,
  };
}

export async function GET() {
  try {
    const sql = neon(getDatabaseUrl());
    const rows = await sql`SELECT value FROM system_configs WHERE key = 'brand_config' LIMIT 1`;
    const stored = rows[0]?.value ?? null;
    return NextResponse.json({ ok: true, brand: normalizeBrand(stored), source: stored ? "database" : "default" });
  } catch (error) {
    // 数据库未连接时仍然返回默认配置，避免前台首屏因为配置读取失败而空白。
    return NextResponse.json(
      { ok: true, brand: DEFAULT_BRAND, source: "default", warning: error instanceof Error ? error.message : "config_unavailable" },
      { status: 200 },
    );
  }
}

export async function PUT(request: Request) {
  try {
    const admin = await requireAdmin();
    if (!admin) return NextResponse.json({ ok: false, error: "admin_authentication_required" }, { status: 403 });

    const body = await request.json().catch(() => ({})) as { brand?: unknown };
    const brand = normalizeBrand(body.brand);
    const sql = neon(getDatabaseUrl());

    await sql`
      INSERT INTO system_configs (key, value, description, created_at, updated_at)
      VALUES ('brand_config', ${JSON.stringify(brand)}::jsonb, '前台站点品牌配置', now(), now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, description = EXCLUDED.description, updated_at = now()
    `;
    // 兼容历史遗留的 site_name 键，保持两处一致。
    await sql`
      INSERT INTO system_configs (key, value, description, created_at, updated_at)
      VALUES ('site_name', ${JSON.stringify(brand.name)}::jsonb, '前台产品名称', now(), now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
    `;

    return NextResponse.json({ ok: true, brand, savedBy: admin.userId });
  } catch (error) {
    const message = error instanceof Error ? error.message : "站点配置保存失败";
    return NextResponse.json({ ok: false, error: message }, { status: 503 });
  }
}
