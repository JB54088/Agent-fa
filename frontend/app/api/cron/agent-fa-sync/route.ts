import { NextResponse } from "next/server";
import { createNeonClient, getDatabaseUrl } from "../../../../../backend/db";
import { verifyBearerToken } from "../../../../../backend/lib/auth/bearer";
import { runWithJobLock } from "../../../../../backend/lib/jobs/lock";
import { ensureOfficialUrlLifecycle } from "../../../../../backend/lib/official-url-lifecycle";
import { syncAgentFaSources } from "../../../../../backend/lib/agent-fa-source-sync";

export async function POST(request: Request) {
  if (!(await verifyBearerToken(request, process.env.CRON_SECRET))) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  try {
    const sql = createNeonClient(getDatabaseUrl());
    const outcome = await runWithJobLock(sql, "cron:agent-fa-sync", async () => {
      await ensureOfficialUrlLifecycle(sql);
      return syncAgentFaSources(sql);
    }, 900);
    if (!outcome.acquired) return NextResponse.json({ ok: false, error: "job_already_running" }, { status: 409 });
    return NextResponse.json({ ok: true, mode: "agent_fa_daily_sync", executedAt: new Date().toISOString(), summary: outcome.value });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Agent-fa 来源同步失败";
    return NextResponse.json({ ok: false, error: message }, { status: 503 });
  }
}
