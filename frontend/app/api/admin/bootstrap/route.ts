import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getAppUser } from "../../../chatgpt-auth";
import { hasAdminRole } from "../../../../../backend/lib/auth/admin";
import { getDb, schema } from "../../../../../backend/db";

/**
 * 管理员身份探测。
 *
 * GET 只读（HTTP 语义要求 GET 无副作用，也不能被缓存中间件重放）：
 *  - 判断当前账号是否具备 admin 角色；
 *  - 检查 users.role 与历史 admin_users 映射是否一致，不一致时返回 needsLegacyMapping。
 * POST 负责幂等补齐映射（仍然只允许“已经是 admin 的账号”调用，创建管理员只能走 CLI）。
 */
export async function GET() {
  try {
    const user = await getAppUser();
    if (!user) return NextResponse.json({ ok: false, error: "authentication_required" }, { status: 401 });
    if (!hasAdminRole(user)) return NextResponse.json({ ok: false, error: "admin_authentication_required" }, { status: 403 });

    const db = getDb();
    const mapping = await db.select({ userId: schema.adminUsers.userId })
      .from(schema.adminUsers)
      .where(eq(schema.adminUsers.userId, user.id))
      .limit(1);

    return NextResponse.json({
      ok: true,
      isAdmin: true,
      role: "admin",
      canBootstrap: false,
      needsLegacyMapping: !mapping[0],
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "管理员初始化检查失败";
    return NextResponse.json({ ok: false, error: message }, { status: 503 });
  }
}

export async function POST() {
  try {
    const user = await getAppUser();
    if (!user) return NextResponse.json({ ok: false, error: "authentication_required" }, { status: 401 });
    if (!hasAdminRole(user)) return NextResponse.json({ ok: false, error: "admin_creation_cli_only" }, { status: 403 });

    // users.role 是权威来源；这里只补齐历史 admin_users 映射，让仍按映射鉴权的接口可用。
    const db = getDb();
    await db.insert(schema.adminUsers)
      .values({ userId: user.id, role: "admin" })
      .onConflictDoUpdate({ target: schema.adminUsers.userId, set: { role: "admin", updatedAt: new Date() } });

    return NextResponse.json({ ok: true, isAdmin: true, role: "admin", repaired: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : "管理员映射修复失败";
    return NextResponse.json({ ok: false, error: message }, { status: 503 });
  }
}
