import { readAccountOverview, AccountOverviewReplayError } from "@newbeing/application";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    return Response.json(readAccountOverview(), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof AccountOverviewReplayError) {
      return Response.json({ error: error.message }, { status: 409, headers: { "Cache-Control": "no-store" } });
    }
    return Response.json({ error: error instanceof Error ? error.message : "Account overview is unavailable." }, { status: 500, headers: { "Cache-Control": "no-store" } });
  }
}
