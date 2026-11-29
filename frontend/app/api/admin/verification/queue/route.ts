import { eq } from "drizzle-orm";
import { neon } from "@neondatabase/serverless";
import { NextResponse } from "next/server";
import { getAppUser } from "../../../../chatgpt-auth";
import { getDatabaseUrl, getDb, schema } from "../../../../../../backend/db";

/**
 * 信息复核队列：列出每日复核产出的待处理任务，并支持“已核验 / 忽略”。
 * 任务只记录待办，不会自动改写已发布的招聘信息。
 */

const RESOLVE_STATUSES = new Set(["resolved", "dismissed"]);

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

export async function GET() {
  try {
    const admin = await requireAdmin();
    if (!admin) return NextResponse.json({ ok: false, error: "admin_authentication_required" }, { status: 403 });

    const sql = neon(getDatabaseUrl());
    const rows = await sql`
      SELECT t.id::text AS id,
             t.opportunity_id::text AS opportunity_id,
             t.reason, t.status, t.priority, t.batch, t.note,
             t.due_at, t.created_at,
             o.title, o.deadline_at, o.last_verified_at, o.official_page_status,
             o.official_announcement_url, o.official_application_url,
             org.name AS organization_name
      FROM verification_tasks t
      JOIN opportunities o ON o.id = t.opportunity_id
      LEFT JOIN organizations org ON org.id = o.organization_id
      WHERE t.status IN ('open', 'in_progress') AND t.deleted_at IS NULL
      ORDER BY CASE t.priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,
               t.due_at NULLS LAST,
               t.created_at
      LIMIT 200
    `;

    const items = rows.map((row) => ({
      id: String(row.id),
      opportunityId: String(row.opportunity_id),
      reason: String(row.reason),
      status: String(row.status),
      priority: String(row.priority),
      batch: row.batch as string | null,
      note: row.note as string | null,
      dueAt: row.due_at ? new Date(row.due_at as string).toISOString() : null,
      createdAt: new Date(row.created_at as string).toISOString(),
      title: String(row.title),
      organizationName: (row.organization_name as string | null) ?? "未匹配单位",
      deadlineAt: row.deadline_at ? new Date(row.deadline_at as string).toISOString() : null,
      lastVerifiedAt: row.last_verified_at ? new Date(row.last_verified_at as string).toISOString() : null,
      officialPageStatus: String(row.official_page_status),
      officialAnnouncementUrl: (row.official_announcement_url as string | null) ?? null,
      officialApplicationUrl: (row.official_application_url as string | null) ?? null,
    }));

    const counts = {
      total: items.length,
      deadlineSoon: items.filter((item) => item.reason === "DEADLINE_SOON").length,
      verificationOverdue: items.filter((item) => item.reason === "VERIFICATION_OVERDUE").length,
      linkInvalid: items.filter((item) => item.reason === "LINK_INVALID").length,
      pageChanged: 0,
    };

    return NextResponse.json({ ok: true, items, counts });
  } catch (error) {
    const message = error instanceof Error ? error.message : "复核队列读取失败";
    return NextResponse.json({ ok: false, error: message }, { status: 503 });
  }
}

export async function PATCH(request: Request) {
  try {
    const admin = await requireAdmin();
    if (!admin) return NextResponse.json({ ok: false, error: "admin_authentication_required" }, { status: 403 });

    const body = await request.json().catch(() => ({})) as { id?: string; status?: string; note?: string };
    const id = String(body.id ?? "").trim();
    const status = String(body.status ?? "").trim();
    if (!id || !RESOLVE_STATUSES.has(status)) {
      return NextResponse.json({ ok: false, error: "invalid_verification_task_update" }, { status: 400 });
    }

    const sql = neon(getDatabaseUrl());
    const updated = await sql`
      UPDATE verification_tasks
      SET status = ${status},
          note = COALESCE(${body.note?.trim() || null}, note),
          resolved_at = now(),
          resolved_by = ${admin.userId},
          updated_at = now()
      WHERE id = ${id} AND status IN ('open', 'in_progress')
      RETURNING id::text AS id
    `;
    if (!updated[0]) return NextResponse.json({ ok: false, error: "verification_task_not_found" }, { status: 404 });

    return NextResponse.json({ ok: true, id: String(updated[0].id), status });
  } catch (error) {
    const message = error instanceof Error ? error.message : "复核任务更新失败";
    return NextResponse.json({ ok: false, error: message }, { status: 503 });
  }
}
