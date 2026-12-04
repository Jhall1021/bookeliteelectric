import { pilotLog } from "@/lib/electrical/pilotLog";
import { resolveRouteWithDerivedPricing } from "@/lib/electrical/resolveWithDerivedPricing";
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getOrCreateSessionId } from "@/lib/session";
import {
  loadServiceForResolution,
  loadPricingSettings,
  resolveRoute,
  contractorIdForService,
} from "@/lib/routeResolver";
import { requireSiteFromRequest, withSite } from "@/lib/siteRouting";
import { findOpenVisit, findOrCreateOpenVisit } from "@/lib/openVisit";
import { selectPrimary, reconcilePrimary } from "@/lib/visitPrimary";
import { planNewLine, NEW_LINE } from "@/lib/visitLinePlanning";
import { categorySlug, requireContractorCategory } from "@/lib/categories";
import { sameVisitAvailable } from "@/lib/sameVisit";
import { resolveRepeatLocation } from "@/lib/repeatLocationServer";
import { requestsDedicatedCircuitPriceRange } from "@/lib/electrical/dedicatedCircuitPriceRange";
import { requestsTileEndpointEstimate } from "@/lib/electrical/tileOutletLabor";
import { requestsConditionalEstimate } from "@/lib/conditionalEstimate";

// POST body: { serviceId, computedPriceCents, isPrimary, answersSnapshot,
//              photos?: { url, label }[] }
// Each call creates a new LineItem row — adding the same service twice
// (e.g. two outlet replacements in different rooms) is intentional and
// supported. Quantity is derived by grouping on GET, not stored directly.
//
// `photos` is only sent by the price-locked PHOTO_REVIEW path, where the
// customer uploads prep photos and books in the same step. Those rows are
// created together with the line item so a partial write can't leave photos
// orphaned in R2 with nothing pointing at them.
export async function POST(req: Request) {
  // ADR §2.2. The site identifier the caller carries decides the tenant. The
  // old shape read the requested service and took ITS contractor, which
  // authorises access to a resource using that same resource.
  let site;
  try {
    site = await requireSiteFromRequest(req);
  } catch {
    return NextResponse.json({ error: "Unknown storefront." }, { status: 404 });
  }
  return withSite(site, async (db) => {
  const sessionId = getOrCreateSessionId();
  const body = await req.json();
  const { serviceId, photos } = body;
  let answersSnapshot = body.answersSnapshot;

  if (!serviceId) {
    return NextResponse.json({ error: "Missing serviceId" }, { status: 400 });
  }

  // A same-room continuation names only its previous line and the new
  // segment facts. Rebuild the authoritative snapshot from that line here;
  // the browser cannot claim inherited answers or a cheaper control path.
  if (body.repeatLocation !== undefined) {
    if (body.answersSnapshot !== undefined) {
      return NextResponse.json(
        { error: "A continuation cannot also supply an answer snapshot." },
        { status: 400 },
      );
    }
    const repeat = await resolveRepeatLocation(db, {
      contractorId: site.contractorId,
      sessionId,
      requestedServiceId: serviceId,
      input: body.repeatLocation,
    });
    if (!repeat.ok) return NextResponse.json({ error: repeat.error }, { status: repeat.status });
    answersSnapshot = repeat.answers;
  }

  // Deliberately NOT read from the body: computedPriceCents, isPrimary,
  // crew count, crew-hours, duration, component increments. The browser
  // used to send the price and this route stored it after a typeof check,
  // which made dev tools an authority on what Elite charges.
  if ("computedPriceCents" in body) {
    console.warn(
      `[visit] client sent computedPriceCents for ${serviceId} — ignored. ` +
        `Something is still on the old contract.`
    );
  }

  const service = await loadServiceForResolution(db, serviceId);
  if (!service || !service.active) {
    return NextResponse.json({ error: "Unknown service" }, { status: 404 });
  }

  // ADR-011. The contractor comes from the resolved site, never from the
  // session — see lib/openVisit.ts for why the cookie cannot identify a
  // tenant. This is also what proves the visit for the derived creates below.
  const visit = await findOrCreateOpenVisit(db, site.contractorId, sessionId);

  // Primary is a fact about the visit, not a claim the client gets to make,
  // and no longer a fact about what was added first.
  //
  // This used to be `existingCount === 0`. The first service added carried
  // the full standalone price and everything after it got the add-on rate,
  // so the order a customer happened to click in decided what they paid:
  // ethernet then sconce was $545, sconce then ethernet was $610. Harmless
  // while people added one thing at a time; systematic the moment the
  // service finder can hand over two at once, because then the ordering
  // inside a model's JSON output sets the price.
  //
  // lib/visitPrimary.ts picks by the smallest gap between a service's
  // standalone and add-on price, which is provably the cheapest arrangement
  // and depends only on WHICH services are on the visit, never on their
  // order. See POLICY[visit.primary_selection].
  const existing = await db.lineItem.findMany({
    where: { visitId: visit.id },
    select: {
      id: true,
      serviceId: true,
      isPrimary: true,
      answersSnapshot: true,
      computedPriceCents: true,
      service: { select: { slug: true, basePrice: true, whileWeThereBasePrice: true, pricingMethod: true } },
    },
    orderBy: { id: "asc" },
  });

  // Placement, derived placement prices, primary selection and pricing — the
  // same read-only plan POST /api/price-evaluation shows the homeowner before
  // this write, so the displayed and stored price cannot diverge by code.
  const plan = await planNewLine(db, { contractorId: site.contractorId, service, answersSnapshot, existing });

  if (plan.kind === "REVIEW_BEFORE_PLACEMENT") {
    const verdict = plan.verdict;
    pilotLog("homeowner_price", { contractorId: site.contractorId, serviceId, step: "visit", outcome: "REVIEW",
      code: verdict?.derivedRefusalCode ?? null });
    return NextResponse.json(
      {
        error: "REVIEW_REQUIRED",
        reason: verdict && "reason" in verdict ? verdict.reason : "This job needs a quick review before it can be priced",
        photoLabels: verdict && "photoLabels" in verdict ? verdict.photoLabels : [],
        floorPriceCents: null,
      },
      { status: 409 }
    );
  }

  if (plan.kind === "UNRESOLVABLE") {
    // No valid arrangement — usually two services that both lack an add-on
    // price. A catalog gap rather than a customer problem, so it reads as a
    // system fault and nothing is written.
    console.error(`[visit] cannot place ${service.slug} on visit ${visit.id}: ${plan.conflict}`);
    return NextResponse.json(
      {
        error: "PRIMARY_UNRESOLVABLE",
        message:
          "We can't combine those services on one visit just now. Please give us a call and we'll sort it out.",
      },
      { status: 409 }
    );
  }

  const { candidates, isPrimary, settings, answers, resolved } = plan;
  const NEW = NEW_LINE;
  if ((service as { pricingMethod?: string }).pricingMethod === "DERIVED_RESOLVED_SCOPE") {
    pilotLog("homeowner_price", { contractorId: site.contractorId, serviceId, step: "visit",
      outcome: resolved.status === "PRICED" ? "PRICED" : "REVIEW",
      code: resolved.derivedRefusalCode ?? (resolved.status === "PRICED" ? null : resolved.status),
      totalCents: resolved.status === "PRICED" ? resolved.priceCents : null });
  }

  if (resolved.status === "INVALID") {
    // Loud in the logs, vague to the customer — the reason names internal
    // structure, and a broken tree is our problem to fix, not theirs to read.
    console.error(`[visit] cannot resolve ${service.slug}: ${resolved.reason}`);
    return NextResponse.json(
      {
        error: "ROUTE_UNRESOLVED",
        message:
          "Something's not right with this service just now. Nothing has been added — please try again, or send us a couple of photos and we'll price it directly.",
      },
      { status: 422 }
    );
  }

  if (resolved.status === "REROUTE") {
    return NextResponse.json(
      { error: "REROUTE_REQUIRED", targetServiceId: resolved.targetServiceId },
      { status: 409 }
    );
  }

  if (resolved.status === "REVIEW") {
    // A blocking review isn't a booking. It goes through /api/quotes, which
    // collects photos and contact details and holds a place in the visit.
    return NextResponse.json(
      {
        error: "REVIEW_REQUIRED",
        reason: resolved.reason,
        photoLabels: resolved.photoLabels,
        floorPriceCents: resolved.floorPriceCents,
      },
      { status: 409 }
    );
  }

  if (resolved.conditionalEstimate && body.expectedEstimateMaximumCents !== resolved.priceCents) {
    return NextResponse.json({ error: "ESTIMATE_CHANGED" }, { status: 409 });
  }

  // Only now — with the new line known to be addable — work out what has to
  // change on the lines already there.
  //
  // Order matters here. Every early return above happens BEFORE any existing
  // line is touched, so an add that fails leaves the visit exactly as it was.
  // Demoting first and discovering the new service can't be priced would
  // leave the customer's existing item repriced for a service that never
  // arrived.
  //
  // REPLAY, don't guess — the same rule DELETE follows when it promotes. A
  // line's standalone price depends on its own answers, and the snapshot is
  // sitting right there.
  const reconciled = reconcilePrimary(candidates);
  const repricings: { id: string; isPrimary: boolean; priceCents: number | null; minutes: number | null; crewHours: number | null; crewCount: number | null }[] = [];

  if (reconciled.ok) {
    for (const change of reconciled.changes) {
      const ref = change.candidate.ref;
      if (ref === NEW) continue; // handled by the create below
      const li = existing.find((e) => e.id === ref);
      if (!li) continue;

      const svc = await loadServiceForResolution(db, li.serviceId);
      if (!svc) continue;
      // Every line on a visit belongs to the same contractor. Compared
      // against the SITE rather than against the other service: deriving the
      // expected contractor from one of the resources being checked would be
      // the §2.2 shape again, in miniature. The guard already makes this
      // unreachable — both loads are scoped — which is why it stays: an
      // invariant that costs nothing and would catch the guard being removed.
      if (contractorIdForService(svc) !== site.contractorId) {
        console.error(
          `[visit] ${svc.slug} and ${service.slug} belong to different ` +
            `contractors on visit ${visit.id} — refusing to reprice.`
        );
        continue;
      }
      const liAnswers = (li.answersSnapshot ?? {}) as Record<string, string>;
      const r = await resolveRouteWithDerivedPricing(db, svc, liAnswers, change.shouldBePrimary, settings);

      if (r.status === "PRICED") {
        repricings.push({
          id: li.id,
          isPrimary: change.shouldBePrimary,
          priceCents: r.priceCents,
          minutes: r.config.estimatedMinutes,
          crewHours: r.config.fieldLaborHours,
          crewCount: r.config.techCount,
        });
      } else {
        // Same precedent as DELETE's promotion path: flip the flag so the
        // visit stays coherent, but leave the line unpriced so scheduling
        // blocks and the office sees it, rather than inventing a figure.
        console.error(
          `[visit] flipped ${svc.slug} to ${change.shouldBePrimary ? "primary" : "add-on"} ` +
            `but could not reprice it: ` +
            ("reason" in r ? r.reason : r.status)
        );
        repricings.push({
          id: li.id,
          isPrimary: change.shouldBePrimary,
          priceCents: null,
          minutes: null,
          crewHours: null,
          crewCount: null,
        });
      }
    }
  }

  const incomingPhotos: { url: string; label: string }[] = Array.isArray(photos)
    ? photos.filter(
        (ph: unknown): ph is { url: string; label: string } =>
          !!ph &&
          typeof (ph as { url?: unknown }).url === "string" &&
          (ph as { url: string }).url.length > 0 &&
          typeof (ph as { label?: unknown }).label === "string"
      )
    : [];

  // Entry-service PROVENANCE ONLY — read server-side from this browser's own
  // active GuidedFlowSession for this exact (contractor, session, service),
  // same lookup key findOrCreateActiveSession uses. Never accepted from the
  // request body: a client-claimed entryServiceId would be exactly the
  // "arbitrary cross-contractor service id from browser storage" the design
  // explicitly rules out trusting. No session (or none found) simply means
  // no provenance to stamp — booking proceeds identically either way; this
  // never gates or alters pricing/eligibility.
  const guidedFlowSession = await db.guidedFlowSession.findFirst({
    where: { contractorId: site.contractorId, sessionId, serviceId, status: "ACTIVE" },
    select: { entryServiceId: true, entryServiceSlug: true },
  });

  // UNGUARDED CLIENT, DELIBERATELY. LineItem derives its owner through Visit
  // (ADR-010), so it has no contractorId to stamp and the guard refuses a
  // direct create rather than inventing one. The proof the guard cannot do is
  // already done: `visit` came back from the GUARDED client above, so another
  // contractor's visit would have been null and we would never have got here.
  const lineItem = await prisma.$transaction(async (tx) => {
    const created = await tx.lineItem.create({
      data: {
        visitId: visit.id,
        serviceId,
        entryServiceId: guidedFlowSession?.entryServiceId ?? null,
        entryServiceSlug: guidedFlowSession?.entryServiceSlug ?? null,
        isPrimary: resolved.isPrimary,
        answersSnapshot: answers,
        // Server-derived, every one of them.
        computedPriceCents: resolved.priceCents,
        // The RESOLVED duration, not the service default. A six-light
        // recessed job consumed the same calendar slot as a one-light job
        // because this used to snapshot service.estimatedMinutes.
        estimatedMinutes: resolved.config.estimatedMinutes,
        resolvedCrewHours: resolved.config.fieldLaborHours,
        resolvedCrewCount: resolved.config.techCount,
        // WHY THIS CUSTOMER GOT THIS PRICE. Null for a legacy line, whose
        // price is the published base plus approved increments and needs no
        // basis. For a derived line, the approved economics it was computed
        // under and the package-aware material cost actually used — immutable
        // with the rest of the snapshot, so a cost edited next month changes
        // no booked price and still leaves this one explainable.
        resolvedEconomicBasis: resolved.derivedBasisFingerprint ?? null,
        resolvedMaterialCostCents: resolved.derivedMaterialCostCents ?? null,
        resolvedAccessClass: resolved.config.accessClass,
        resolvedComponentKeys: resolved.config.components.map((c) => c.key),
      },
    });

    // Demotions and promotions land in the SAME transaction as the create,
    // so a visit can never be observed with two primaries or none.
    for (const r of repricings) {
      await tx.lineItem.update({
        where: { id: r.id },
        data: {
          isPrimary: r.isPrimary,
          computedPriceCents: r.priceCents,
          ...(r.priceCents !== null
            ? {
                estimatedMinutes: r.minutes,
                resolvedCrewHours: r.crewHours,
                resolvedCrewCount: r.crewCount,
              }
            : {}),
        },
      });
    }

    if (incomingPhotos.length > 0) {
      // contractorId is stamped EXPLICITLY. Photo is a direct-owned model, but
      // this is a nested write inside a transaction and Prisma never fires the
      // guard's extension for it, so nothing else would set the owner. Do not
      // rely on the guard here — scripts/verify-booking-tenancy.ts is the
      // backstop that checks the stamped owner against the line item's.
      await tx.photo.createMany({
        data: incomingPhotos.map((ph) => ({
          contractorId: site.contractorId,
          lineItemId: created.id,
          url: ph.url,
          label: ph.label,
          source: "CUSTOMER_PRE_BOOKING" as const,
        })),
      });
    }

    return created;
  });

  return NextResponse.json({
    visitId: visit.id,
    lineItemId: lineItem.id,
    // Returned so the client can show what was added — not so it can
    // influence it.
    priceCents: resolved.priceCents,
    isPrimary: resolved.isPrimary,
    // True when adding this service changed what an existing line costs —
    // the cart should re-fetch rather than patch its own state.
    repricedExistingLines: repricings.length,
  });
  });
}

// DELETE ?lineItemId=... — removes ONE instance. If the customer added 3
// outlet replacements and wants 2, this removes a single row, not the
// whole group.
//
// If this delete removes the LAST primary line item while add-ons remain,
// something still has to be the reason a technician is coming out. Rather
// than repricing every remaining item to full rate, exactly ONE remaining
// item is promoted to primary (full standalone price) and becomes the new
// anchor for the visit — everything else keeps its existing While We're
// There price, since that discount is still legitimate relative to the new
// anchor job.
//
// Which one gets promoted is decided by lib/visitPrimary.ts, the same rule
// POST uses. It used to be the earliest-added remaining line, which meant
// deleting the primary could leave a visit priced differently from an
// identical visit built in another order.
export async function DELETE(req: Request) {
  // ADR §2.2. The site identifier the caller carries decides the tenant. The
  // old shape read the requested service and took ITS contractor, which
  // authorises access to a resource using that same resource.
  let site;
  try {
    site = await requireSiteFromRequest(req);
  } catch {
    return NextResponse.json({ error: "Unknown storefront." }, { status: 404 });
  }
  return withSite(site, async (db) => {
  const sessionId = getOrCreateSessionId();
  const { searchParams } = new URL(req.url);
  const lineItemId = searchParams.get("lineItemId");

  if (!lineItemId) {
    return NextResponse.json({ error: "Missing lineItemId" }, { status: 400 });
  }

  // Guarded: LineItem derives through Visit, so another contractor's line
  // item id comes back null here rather than being deleted. The session check
  // below is now about WHOSE cart within this contractor, not about tenancy —
  // tenancy was settled by the site before this line ran.
  const lineItem = await db.lineItem.findUnique({
    where: { id: lineItemId },
    include: { visit: true },
  });

  if (!lineItem || lineItem.visit.sessionId !== sessionId || lineItem.visit.status !== "OPEN") {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const visitId = lineItem.visitId;
  await db.lineItem.delete({ where: { id: lineItemId } });

  const remaining = await db.lineItem.findMany({
    where: { visitId },
    include: {
      service: { select: { slug: true, basePrice: true, whileWeThereBasePrice: true } },
    },
    orderBy: { id: "asc" },
  });

  const hasPrimaryLeft = remaining.some((li) => li.isPrimary);
  let pricingAdjusted = false;

  if (!hasPrimaryLeft && remaining.length > 0) {
    // Skip lines still awaiting a quote — promoting one would price
    // something the office hasn't looked at.
    const promotable = remaining.filter((li) => li.computedPriceCents !== null);

    const chosen = selectPrimary(
      promotable.map((li) => ({
        ref: li.id,
        slug: li.service.slug,
        basePrice: li.service.basePrice,
        whileWeThereBasePrice: li.service.whileWeThereBasePrice,
      }))
    );

    const newAnchor = chosen.ok
      ? promotable.find((li) => li.id === chosen.primary.ref)
      : undefined;

    if (!chosen.ok && promotable.length > 0) {
      console.error(`[visit] no promotable anchor on visit ${visitId}: ${chosen.conflict}`);
    }

    if (newAnchor) {
      // REPLAY, don't guess.
      //
      // This used to assign service.basePrice, which is only correct for a
      // service with no tree. A finished-wall outlet or a six-light recessed
      // job has a standalone price that depends on its own answers — the
      // stored snapshot is exactly what's needed to work it out, and it was
      // sitting there unread.
      //
      // Same authority rule as POST: the price comes from replaying the
      // route, not from a constant.
      const service = await loadServiceForResolution(db, newAnchor.serviceId);
      const settings = service
        ? await loadPricingSettings(db, site.contractorId)
        : null;

      if (service && settings) {
        const answers = (newAnchor.answersSnapshot ?? {}) as Record<string, string>;
        const resolved = await resolveRouteWithDerivedPricing(db, service, answers, true, settings);

        if (resolved.status === "PRICED") {
          pricingAdjusted = true;
          await db.lineItem.update({
            where: { id: newAnchor.id },
            data: {
              isPrimary: true,
              computedPriceCents: resolved.priceCents,
              estimatedMinutes: resolved.config.estimatedMinutes,
              resolvedCrewHours: resolved.config.fieldLaborHours,
              resolvedCrewCount: resolved.config.techCount,
            },
          });
        } else {
          // The line can't be repriced as a standalone job — its route may
          // only have been valid as an add-on, or the tree may have changed.
          // Promote it anyway so the visit has an anchor, but leave it
          // unpriced so scheduling blocks and the office sees it, rather than
          // inventing a figure.
          console.error(
            `[visit] promoted ${service.slug} but could not reprice it: ` +
              ("reason" in resolved ? resolved.reason : resolved.status)
          );
          pricingAdjusted = true;
          await db.lineItem.update({
            where: { id: newAnchor.id },
            data: { isPrimary: true, computedPriceCents: null },
          });
        }
      }
    }
  }

  return NextResponse.json({ ok: true, pricingAdjusted });
  });
}

// GET the current open visit, grouped by service + primary/add-on so
// multiples of the same service show as a quantity instead of repeated rows.
//
// IMPORTANT: within a group, units are NOT all the same price. The first
// unit of any service keeps whatever it was originally priced at (full
// standalone rate if it's the primary job, or the WWT rate if it was itself
// an add-on). Every unit ADDED AFTER that — even a second of the exact same
// service — is priced at the service's While We're There rate, since the
// technician is already on-site either way. `whileWeThereBasePrice` is
// exposed per group so the client's "+" button knows what to charge for
// the next unit; `totalPriceCents` is a true sum of each line item's actual
// stored price, not unitPrice × quantity, since prices can differ within
// the group.
export async function GET(req: Request) {
  // ADR §2.2. The site identifier the caller carries decides the tenant. The
  // old shape read the requested service and took ITS contractor, which
  // authorises access to a resource using that same resource.
  let site;
  try {
    site = await requireSiteFromRequest(req);
  } catch {
    return NextResponse.json({ error: "Unknown storefront." }, { status: 404 });
  }
  return withSite(site, async (db) => {
  const sessionId = getOrCreateSessionId();

  const visit = await db.visit.findFirst({
    where: { contractorId: site.contractorId, sessionId, status: "OPEN" },
    include: {
      lineItems: {
        include: {
          service: {
            select: {
              id: true,
              name: true,
              slug: true,
              whileWeThereBasePrice: true,
              contractorCategory: { select: { canonicalCategory: { select: { slug: true } } } },
              _count: { select: { questions: true } },
            },
          },
        },
        orderBy: { id: "asc" },
      },
    },
  });

  if (!visit) {
    return NextResponse.json({
      lineItems: [], totalCents: 0,
      sameVisitAvailable: await sameVisitAvailable(db, site.contractorId),
    });
  }

  // Only what's actually priced. An unpriced line contributes nothing to the
  // subtotal rather than counting as zero — the customer should see what they
  // owe so far, not a total that's quietly missing an item.
  const totalCents = visit.lineItems.reduce((sum, li) => sum + (li.computedPriceCents ?? 0), 0);
  const awaitingQuote = visit.lineItems.filter((li) => li.computedPriceCents === null).length;

  const groups = new Map<
    string,
    {
      serviceId: string;
      serviceName: string;
      serviceSlug: string;
      categorySlug: string;
      requiresQualification: boolean;
      isPrimary: boolean;
      whileWeThereBasePrice: number | null;
      awaitingQuote: boolean;
      priceIsMaximum: boolean;
      floorPriceCents: number | null;
      firstUnitPriceCents: number;
      totalPriceCents: number;
      lineItemIds: string[];
    }
  >();

  for (const li of visit.lineItems) {
    const storedAnswers = li.answersSnapshot && typeof li.answersSnapshot === "object" && !Array.isArray(li.answersSnapshot)
      ? li.answersSnapshot as Record<string, string>
      : {};
    const priceIsMaximum = requestsDedicatedCircuitPriceRange(storedAnswers) || requestsConditionalEstimate(storedAnswers)
      || requestsTileEndpointEstimate(li.service.slug, storedAnswers);
    // Unpriced lines are grouped separately from priced ones for the same
    // service — they're different states, and merging them would show a
    // quantity of two against a single price.
    const key = `${li.service.id}:${li.isPrimary}:${li.computedPriceCents === null ? "quote" : priceIsMaximum ? "maximum" : "priced"}`;
    const existing = groups.get(key);
    if (existing) {
      existing.lineItemIds.push(li.id);
      existing.totalPriceCents += li.computedPriceCents ?? 0;
    } else {
      groups.set(key, {
        serviceId: li.service.id,
        serviceName: li.service.name,
        serviceSlug: li.service.slug,
        categorySlug: categorySlug(
          requireContractorCategory(li.service.slug, li.service.contractorCategory)
        ),
        // Another unit of this can't just be incremented — its price came
        // from answers about one specific location.
        requiresQualification: li.service._count.questions > 0,
        isPrimary: li.isPrimary,
        whileWeThereBasePrice: li.service.whileWeThereBasePrice,
        awaitingQuote: li.computedPriceCents === null,
        priceIsMaximum,
        floorPriceCents: li.floorPriceCents,
        firstUnitPriceCents: li.computedPriceCents ?? 0,
        totalPriceCents: li.computedPriceCents ?? 0,
        lineItemIds: [li.id],
      });
    }
  }

  return NextResponse.json({
    visitId: visit.id,
    // Whether a SECOND service could be placed on this visit at all. The cart
    // asks "anything else while we're there?", and a contractor with two or
    // more services that can only ever be primary cannot answer yes to any of
    // them — the add is refused as PRIMARY_UNRESOLVABLE. Derived server-side
    // so the promise and the placement rule cannot drift apart.
    sameVisitAvailable: await sameVisitAvailable(db, site.contractorId),
    lineItems: Array.from(groups.values()).map((g) => ({
      serviceId: g.serviceId,
      serviceName: g.serviceName,
      serviceSlug: g.serviceSlug,
      categorySlug: g.categorySlug,
      requiresQualification: g.requiresQualification,
      isPrimary: g.isPrimary,
      whileWeThereBasePrice: g.whileWeThereBasePrice,
      awaitingQuote: g.awaitingQuote,
      priceIsMaximum: g.priceIsMaximum,
      floorPriceCents: g.floorPriceCents,
      quantity: g.lineItemIds.length,
      totalPriceCents: g.totalPriceCents,
      // Front end removes the last-added instance by popping this list.
      lineItemIds: g.lineItemIds,
    })),
    totalCents,
    // Scheduling is blocked while this is above zero. The customer can keep
    // building the visit; they just can't pick a time until every line has a
    // price, because a technician can't be dispatched against an unknown.
    awaitingQuote,
  });
  });
}
