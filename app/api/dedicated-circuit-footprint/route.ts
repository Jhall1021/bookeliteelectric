import { NextResponse } from "next/server";

import { DEDICATED_CIRCUIT_FOOTPRINT_SITE } from "@/lib/electrical/dedicatedCircuitFootprintSite";
import { lookupDedicatedCircuitFootprint } from "@/lib/electrical/dedicatedCircuitFootprint";
import { requireSiteFromRequest } from "@/lib/siteRouting";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const site = await requireSiteFromRequest(req).catch(() => null);
  if (site?.hostedSlug !== DEDICATED_CIRCUIT_FOOTPRINT_SITE) {
    return new Response(null, { status: 404 });
  }

  const body: { address?: unknown } | null = await req.json().catch(() => null);
  if (typeof body?.address !== "string" || body.address.length > 160) {
    return NextResponse.json({ error: "Enter a street address, town, and state." }, { status: 400 });
  }

  return NextResponse.json(
    { outline: await lookupDedicatedCircuitFootprint(body.address) },
    { headers: { "Cache-Control": "no-store" } },
  );
}
