import { NextResponse } from "next/server";
import { createNeonClient, getDatabaseUrl } from "../../../../../backend/db";
import { verifyBearerToken } from "../../../../../backend/lib/auth/bearer";
import { runWithJobLock } from "../../../../../backend/lib/jobs/lock";
import { runBatch1 } from "../../admin/initial-sync/route";

export async function POST(request: Request) {
  if (!(await verifyBearerToken(request, process.env.INITIAL_SYNC_SECRET))) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  try {
    // This endpoint is intentionally scoped to BATCH 1. Later batches require
    // a separate, explicit implementation and are not reachable here.
    const sql = createNeonClient(getDatabaseUrl());
    const outcome = await runWithJobLock(sql, "cron:initial-sync", () => runBatch1(null), 900);
    if (!outcome.acquired) return NextResponse.json({ ok: false, error: "job_already_running" }, { status: 409 });
    return NextResponse.json(outcome.value);
  } catch (error) {
    const message = error instanceof Error ? error.message : "BATCH 1 执行失败";
    return NextResponse.json({ ok: false, error: message }, { status: 503 });
  }
}
