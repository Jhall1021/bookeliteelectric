import { readFile } from "node:fs/promises";
import path from "node:path";
import { NextResponse } from "next/server";

import { calculateCircuitPackage } from "@/lib/electrical/circuitPackagePricing";
import { lookupPilotFootprint } from "@/lib/electrical/pilotFootprint";
import { siteByHostedSlug, withSite } from "@/lib/siteRouting";

export const dynamic = "force-dynamic";
type Context = { params: { site: string } };
const ELITE_STOREFRONT = "elite-electric";

function gate({ params }: Context) {
  const isPreviewOrDevelopment = process.env.NODE_ENV === "development" || process.env.VERCEL_ENV === "preview";
  const pilotSite = isPreviewOrDevelopment
    ? process.env.DEDICATED_CIRCUIT_PILOT_SITE ?? ELITE_STOREFRONT
    : ELITE_STOREFRONT;
  if (params.site !== pilotSite || (!isPreviewOrDevelopment && process.env.VERCEL_ENV !== "production")) {
    return new Response(null, { status: 404 });
  }
  return null;
}

export async function GET(_req: Request, ctx: Context) {
  const blocked = gate(ctx);
  if (blocked) return blocked;
  const demo = await readFile(path.join(process.cwd(), "app/dev-fixtures/dedicated-circuit-pilot/pilot.html"), "utf8");
  const html = demo.replace("const answers={};", "const answers={}; window.connectedPilot=true;");
  return new Response(html, { headers: {
    "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow",
    "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
  } });
}

const review = () => NextResponse.json({ outcome: "REVIEW" });

export async function POST(req: Request, ctx: Context) {
  const blocked = gate(ctx);
  if (blocked) return blocked;
  if (!req.headers.get("content-type")?.startsWith("application/json")) return review();
  const raw = await req.text();
  if (raw.length > 2048) return review();
  let body;
  try { body = JSON.parse(raw); } catch { return review(); }
  if (!body || typeof body !== "object") return review();

  if (body.action === "footprint" && typeof body.address === "string" && body.address.length <= 160) {
    return NextResponse.json({ outline: await lookupPilotFootprint(body.address) });
  }
  if (body.action !== "price" || !Number.isInteger(body.feet) || body.feet < 1 || body.feet > 75
      || !["window_ac", "fridge_freezer"].includes(body.equipment)
      || !["concealed", "conduit"].includes(body.method)
      || !["split", "standard"].includes(body.layout)
      || !["open", "finished"].includes(body.panelCeiling)) return review();
  if (body.method === "conduit" && (!Number.isInteger(body.garageFeet) || body.garageFeet < 1 || body.garageFeet > body.feet)) return review();

  try {
    const site = await siteByHostedSlug(ctx.params.site);
    if (!site) return review();
    return await withSite(site, async db => {
      const service = await db.service.findFirst({
        where: { contractorId: site.contractorId, slug: "dedicated-120v-circuit-outlet", active: true, pricingMethod: "DERIVED_RESOLVED_SCOPE" },
      });
      if (!service) return review();

      const results = await Promise.all([body.feet, body.feet + 10].map(feet =>
        calculateCircuitPackage(db, service, {
          dedicated_equipment: body.equipment,
          dedicated_finish_ack: "accepted",
          dedicated_route_access: body.method === "conduit" ? "accessible" : "finished",
          dedicated_distance: String(feet),
          dedicated_floor_changes_full: body.layout === "split" ? "1" : "2",
          dedicated_floor_changes_half: body.layout === "split" ? "1" : "0",
          dedicated_vertical_attic: "no",
          dedicated_vertical_from_basement: "yes",
          dedicated_panel_end: body.panelCeiling,
          ...(body.method === "conduit" ? {
            dedicated_surface_conduit: "yes",
            dedicated_garage_emt_feet: String(body.garageFeet + feet - body.feet),
          } : {}),
        }, true, true),
      ));
      const [low, high] = results;
      if (low.kind !== "PRICED" || high.kind !== "PRICED" || high.totalCents < low.totalCents) return review();
      return NextResponse.json({ outcome: "PRICED", lowCents: low.totalCents, highCents: high.totalCents });
    });
  } catch {
    return review();
  }
}
