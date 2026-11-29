import { NextResponse } from "next/server";
import { getAppUser } from "../../chatgpt-auth";
import { getPublishedOpportunitySummary, listPublishedProjects } from "../../../../backend/lib/opportunities";
import { requireMembership } from "../../../../backend/lib/membership/guard";

const MAX_IDS = 100;
const MAX_MATCH_VALUES = 10;

function splitValues(raw: string | null): string[] {
  if (!raw) return [];
  return raw.split(",").map((item) => item.trim()).filter(Boolean).slice(0, MAX_MATCH_VALUES);
}

export async function GET(request: Request) {
  const user = await getAppUser();
  if (!user) return NextResponse.json({ ok: false, error: "authentication_required", projects: [] }, { status: 401 });
  const membershipResponse = requireMembership(user);
  if (membershipResponse) return membershipResponse;
  try {
    const params = new URL(request.url).searchParams;
    const ids = params.get("ids")?.split(",").map((id) => id.trim()).filter(Boolean).slice(0, MAX_IDS);
    const result = await listPublishedProjects({
      page: Number(params.get("page") ?? "1"),
      pageSize: Number(params.get("pageSize") ?? "20"),
      search: params.get("q") ?? params.get("search") ?? "",
      scope: params.get("scope") ?? "全部",
      status: params.get("status") ?? "全部",
      companyType: params.get("companyType") ?? "全部类型",
      region: params.get("region") ?? "全部地区",
      matchOnly: params.get("matchOnly") === "true",
      major: params.get("major") ?? "",
      // 「只看与我匹配」时叠加求职资料里的地区与意向类型
      matchRegions: splitValues(params.get("matchRegions")),
      matchTypes: splitValues(params.get("matchTypes")),
      nationwide: params.get("nationwide") === "true",
      ids,
    });
    const summary = params.get("summary") === "1" ? await getPublishedOpportunitySummary() : undefined;
    return NextResponse.json({ ok: true, source: "database", items: result.items, projects: result.items, page: result.page, pageSize: result.pageSize, total: result.total, totalPages: result.totalPages, ...(summary ? { summary } : {}) });
  } catch (error) {
    const message = error instanceof Error ? error.message : "数据库读取失败";
    return NextResponse.json({ ok: false, source: "database", error: message, projects: [] }, { status: 503 });
  }
}
