import { NextResponse } from "next/server";
import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { getUsageByTag } from "@/lib/usage/callLogs";
import { sanitizeErrorMessage } from "@omniroute/open-sse/utils/error";

/**
 * GET /api/usage/by-tag — usage aggregated by `x-omniroute-tag`.
 *
 * Query params:
 *   since        ISO timestamp, inclusive lower bound
 *   until        ISO timestamp, inclusive upper bound
 *   metadataKey  additionally group by this `x-omniroute-metadata` field
 *                (e.g. metadataKey=environment => one row per tag+environment)
 *   limit        1..500, default 100
 *
 * Untagged rows are excluded — see getUsageByTag for why.
 */
export async function GET(request: Request) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;

  try {
    const { searchParams } = new URL(request.url);
    const rows = getUsageByTag({
      since: searchParams.get("since"),
      until: searchParams.get("until"),
      metadataKey: searchParams.get("metadataKey"),
      limit: searchParams.get("limit")
        ? parseInt(searchParams.get("limit") as string, 10)
        : undefined,
    });

    return NextResponse.json({
      tags: rows,
      totalRequests: rows.reduce((sum, row) => sum + row.requests, 0),
      groupedByMetadataKey: searchParams.get("metadataKey") || null,
    });
  } catch (error) {
    return NextResponse.json({ error: sanitizeErrorMessage(error) }, { status: 500 });
  }
}
