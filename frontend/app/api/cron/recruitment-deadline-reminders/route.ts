import { NextResponse } from "next/server";
import { createNeonClient, getDatabaseUrl } from "../../../../../backend/db";
import { verifyBearerToken } from "../../../../../backend/lib/auth/bearer";
import { runWithJobLock } from "../../../../../backend/lib/jobs/lock";
import { getReminderStore } from "../../../../../backend/lib/reminders/store";
import { runDeadlineReminderJob } from "../../../../../backend/lib/reminders/scheduler";

export async function POST(request: Request) {
  if (!(await verifyBearerToken(request, process.env.CRON_SECRET))) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  try {
    const sql = createNeonClient(getDatabaseUrl());
    const outcome = await runWithJobLock(
      sql,
      "cron:recruitment-deadline-reminders",
      () => runDeadlineReminderJob(getReminderStore().reminderJobRepository()),
      600,
    );
    if (!outcome.acquired) return NextResponse.json({ ok: false, error: "job_already_running" }, { status: 409 });
    return NextResponse.json({ ok: true, timezone: "Asia/Shanghai", ...outcome.value });
  } catch (error) {
    const unavailable = error instanceof Error && error.message.includes("not configured");
    return NextResponse.json({ ok: false, error: "reminder_job_unavailable", message: unavailable ? "提醒服务尚未连接。" : "提醒任务执行失败。" }, { status: unavailable ? 503 : 500 });
  }
}
