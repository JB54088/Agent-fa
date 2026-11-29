import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getAppUser } from "../../../../chatgpt-auth";
import { getDb, schema } from "../../../../../../backend/db";
import { runInitialSyncBatch } from "../../../../../../backend/lib/collection/initial-sync";
import { clearPublishedProjectsCache } from "../../../../../../backend/lib/opportunities";

async function requireAdmin() {
  const user = await getAppUser();
  if (!user || user.role !== "admin") return null;
  const db = getDb();
  const rows = await db.select({ userId: schema.users.id })
    .from(schema.users)
    .innerJoin(schema.adminUsers, eq(schema.adminUsers.userId, schema.users.id))
    .where(eq(schema.users.email, user.email))
    .limit(1);
  return rows[0]?.userId ?? null;
}

export async function POST(request: Request) {
  try {
    const adminId = await requireAdmin();
    if (!adminId) return NextResponse.json({ ok: false, error: "admin_authentication_required" }, { status: 403 });
    // 「目标单位 100 家核验」（scope=target_100）已下线，这里只跑常规监控批次。
    const body = await request.json().catch(() => ({})) as { batchSize?: number; batchName?: string };
    const result = await runInitialSyncBatch({ adminId, batchSize: body.batchSize, batchName: body.batchName, scope: "monitoring" });
    clearPublishedProjectsCache();
    return NextResponse.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "INITIAL_SYNC批次执行失败";
    return NextResponse.json({ ok: false, error: message }, { status: 503 });
  }
}
