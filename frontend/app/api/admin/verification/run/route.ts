import { eq } from "drizzle-orm";
import { neon } from "@neondatabase/serverless";
import { NextResponse } from "next/server";
import { getAppUser } from "../../../../chatgpt-auth";
import { getDatabaseUrl, getDb, schema } from "../../../../../../backend/db";

/**
 * 运行每日复核：只产出复核任务，不直接覆盖已发布的招聘信息。
 *
 * 三类候选：
 *   DEADLINE_SOON        7 天内截止（固定日期）的已发布招聘
 *   VERIFICATION_OVERDUE 超过 30 天未核验或从未核验
 *   LINK_INVALID         官方页面状态为不可访问 / 被拦截 / 已过期
 */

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

export async function POST() {
  try {
    const admin = await requireAdmin();
    if (!admin) return NextResponse.json({ ok: false, error: "admin_authentication_required" }, { status: 403 });

    const sql = neon(getDatabaseUrl());
    const batch = `DAILY_REVIEW_${new Date().toISOString().slice(0, 10)}`;

    const created = await sql`
      WITH candidates AS (
        SELECT o.id AS opportunity_id, 'DEADLINE_SOON'::text AS reason, o.deadline_at AS due_at, 'high'::text AS priority
        FROM opportunities o
        WHERE o.publication_status = 'published' AND o.is_demo = false AND o.deleted_at IS NULL
          AND o.deadline_type = 'FIXED_DATE' AND o.deadline_at IS NOT NULL
          AND o.deadline_at BETWEEN now() AND now() + interval '7 days'
        UNION ALL
        SELECT o.id, 'VERIFICATION_OVERDUE', o.deadline_at, 'medium'
        FROM opportunities o
        WHERE o.publication_status = 'published' AND o.is_demo = false AND o.deleted_at IS NULL
          AND (o.last_verified_at IS NULL OR o.last_verified_at < now() - interval '30 days')
        UNION ALL
        SELECT o.id, 'LINK_INVALID', NULL::timestamptz, 'high'
        FROM opportunities o
        WHERE o.publication_status = 'published' AND o.is_demo = false AND o.deleted_at IS NULL
          AND o.official_page_status IN ('unreachable', 'blocked', 'expired')
      )
      INSERT INTO verification_tasks (opportunity_id, reason, due_at, priority, batch, note)
      SELECT c.opportunity_id, c.reason, c.due_at, c.priority, ${batch}, '每日复核自动生成'
      FROM candidates c
      WHERE NOT EXISTS (
        SELECT 1 FROM verification_tasks t
        WHERE t.opportunity_id = c.opportunity_id
          AND t.reason = c.reason
          AND t.status IN ('open', 'in_progress')
      )
      RETURNING id
    `;

    const scanned = await sql`
      SELECT count(*)::int AS total
      FROM opportunities o
      WHERE o.publication_status = 'published' AND o.is_demo = false AND o.deleted_at IS NULL
    `;

    return NextResponse.json({
      ok: true,
      batch,
      scanned: Number(scanned[0]?.total ?? 0),
      created: created.length,
      safety: { publishedOpportunitiesChanged: false, overwritten: false },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "运行每日复核失败";
    return NextResponse.json({ ok: false, error: message }, { status: 503 });
  }
}
