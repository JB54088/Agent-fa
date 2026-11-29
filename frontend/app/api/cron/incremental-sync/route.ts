import { NextResponse } from "next/server";
import { createNeonClient, getDatabaseUrl } from "../../../../../backend/db";
import { verifyBearerToken } from "../../../../../backend/lib/auth/bearer";
import { runWithJobLock } from "../../../../../backend/lib/jobs/lock";
import { runIncrementalSync } from "../../../../../backend/lib/collection/incremental-sync";

export async function POST(request: Request) {
  if (!(await verifyBearerToken(request, process.env.CRON_SECRET))) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  try {
    const sql = createNeonClient(getDatabaseUrl());
    const outcome = await runWithJobLock(
      sql,
      "cron:incremental-sync",
      () => runIncrementalSync({ triggerType: "cron_endpoint" }),
      600,
    );
    if (!outcome.acquired) return NextResponse.json({ ok: false, error: "job_already_running" }, { status: 409 });
    return NextResponse.json(outcome.value);
  } catch (error) {
    const message = error instanceof Error ? error.message : "增量同步失败";
    return NextResponse.json({ ok: false, error: message }, { status: 503 });
  }
}
