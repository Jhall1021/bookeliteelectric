/**
 * The customer-facing verdict for a derived service.
 *
 * `resolveRoute` is pure and synchronous by design: routing receives resolved
 * facts and never queries mid-walk. A derived price cannot be computed that
 * way — it needs the takeoff, the contractor's declarations and the standing
 * approval, none of which are known until the route's components are. So the
 * physical resolution happens first, and the money happens here.
 *
 * A LEGACY service passes straight through untouched. That is the whole
 * compatibility story: this function is a no-op for every service that exists
 * today, and a service only reaches the derived path by carrying the pricing
 * method that says so.
 *
 * EVERY CUSTOMER-FACING CALL SITE MUST USE THIS, NOT resolveRoute. The first
 * authenticated HTTP pass found /api/visit and /api/quotes still calling the
 * pure resolver, which for a derived service returns the pending sentinel — so
 * the earlier "homeowner receives PRICED" proof held for the library and not
 * for the route a homeowner actually hits.
 */
import type { PrismaClient } from "@prisma/client";
import { createHash } from "node:crypto";
import { DERIVED_PRICING_PENDING, resolveRoute } from "../routeResolver";
import { loadAndPriceDerivedScope } from "./loadDerivedScope";
import { elapsedMinutesFromCrewHours } from "./derivedScopePricing";
import { loadPilotEligibility } from "./pilotEligibility";
import { SURFACE_DOOR_DETOUR_FEET, SURFACE_KEYS } from "../../prisma/_surfaceRouteModule";
import { CEILING_FAN_FINISHED_KEYS } from "../../prisma/_ceilingFanFinishedRouteModule";
import { calculateCircuitPackage, isCircuitPackageService } from "./circuitPackagePricing";
import { fixtureHeightLaborMultiplier, laborRateForService } from "../pricing";
import { fanControlNeedsNewSwitchLeg, fanSwitchLegComponentKey } from "./ceilingFanControl";
import { DOORWAY_DETOUR_FEET, measuredLegHasDoorway } from "./doorwayRouting";
import { outletEndpointMaterialRole } from "./outletLoad";
import { LEGACY_ETHERNET_FINISHED_COMPONENT } from "./lowVoltageDistance";
import { planConditionalEstimate, requestsConditionalEstimate, type ConditionalEstimate } from "../conditionalEstimate";
import { BATH_FAN_FIT_LABOR_KEYS, bathFanFitLaborHours } from "./bathFanFitEstimate";
import { QUAD_OUTLET_SLUG } from "./quadOutlet";
import { CONCEALED_TILE_OUTLET_SURFACE, TILE_ENDPOINT_OPENINGS, TILE_OUTLET_OPENINGS, TILE_OUTLET_SURFACE, TILE_OUTLET_TASKS, requestsTileEndpointEstimate, tileOutletLaborHours } from "./tileOutletLabor";

type Resolved = ReturnType<typeof resolveRoute>;

export type DerivedVerdict = Resolved & {
  conditionalEstimate?: ConditionalEstimate;
  /** Present on a derived PRICED verdict — recorded on the booked line. */
  derivedBasisFingerprint?: string;
  derivedMaterialCostCents?: number;
  /** Present on a derived REVIEW verdict — the specific readiness refusal. */
  derivedRefusalCode?: string;
  derivedRefusalDetail?: string[];
};

const num = (v: string | undefined, measured = false): number => {
  const n = Number(v);
  return Number.isFinite(n) && (measured || Number.isSafeInteger(n)) && n >= 0 ? n : 0;
};

/**
 * Route geometry from the homeowner's own answers.
 *
 * Derived here so no call site has to know which questions carry route
 * length. Only the surface raceway takeoff exists today; a derived service
 * whose route is not a surface route produces an incomplete takeoff and
 * therefore REVIEW — the fail-closed outcome, not a guess.
 */
export function routeShapeFromAnswers(answers: Record<string, string>) {
  const legacyGeometry = [SURFACE_KEYS.inside, SURFACE_KEYS.outside, SURFACE_KEYS.flat]
    .some((key) => answers[key] !== undefined);
  const doorwayDetour = answers[SURFACE_KEYS.doorBetween] === "yes" ? SURFACE_DOOR_DETOUR_FEET : 0;
  const inferredTurns =
    2 +
    (answers[SURFACE_KEYS.doorBetween] === "yes" ? 2 : 0) +
    (answers[SURFACE_KEYS.sameWall] === "no" ? 1 : 0);
  return {
    routeFeet:
      num(answers[SURFACE_KEYS.feet] ?? answers[CEILING_FAN_FINISHED_KEYS.feet] ?? answers.extension_route_feet, true) +
      (answers[SURFACE_KEYS.feet] !== undefined ? doorwayDetour : 0),
    turnCount: legacyGeometry
      ? num(answers[SURFACE_KEYS.inside]) + num(answers[SURFACE_KEYS.outside]) + num(answers[SURFACE_KEYS.flat])
      : answers[SURFACE_KEYS.sameWall] !== undefined
        ? inferredTurns
        : 0,
  };
}

export function normalizeSelectedComponents(
  selected: { key: string; quantity: number }[],
  answers: Record<string, string>,
) {
  const totals = new Map<string, number>();
  for (const component of selected) {
    totals.set(component.key, (totals.get(component.key) ?? 0) + component.quantity);
  }
  if (answers[SURFACE_KEYS.feet] !== undefined && answers[SURFACE_KEYS.doorBetween] === "yes") {
    totals.set("SURFACE_ROUTE_FT", (totals.get("SURFACE_ROUTE_FT") ?? 0) + SURFACE_DOOR_DETOUR_FEET);
  }
  if (answers.concealed_route_feet !== undefined && measuredLegHasDoorway(answers, "concealed_route_feet")) {
    totals.set("CONCEALED_ROUTE_FT", (totals.get("CONCEALED_ROUTE_FT") ?? 0) + DOORWAY_DETOUR_FEET);
  }
  return [...totals.entries()].map(([key, quantity]) => ({ key, quantity }));
}

export async function resolveRouteWithDerivedPricing(
  db: PrismaClient,
  service: Parameters<typeof resolveRoute>[0],
  answers: Record<string, string>,
  isPrimary: boolean,
  settings: Parameters<typeof resolveRoute>[3],
  routeShape?: { routeFeet: number; turnCount: number },
): Promise<DerivedVerdict> {
  const endpointTile = service.pricingMethod === "DERIVED_RESOLVED_SCOPE"
    && requestsTileEndpointEstimate(service.slug, answers);
  const conditional = requestsConditionalEstimate(answers);
  if (!conditional && !endpointTile) {
    return resolveSingleRoutePrice(db, service, answers, isPrimary, settings, routeShape);
  }

  const plan = conditional ? planConditionalEstimate(service, answers)
    : { kind: "COMPLETE" as const, question: "Tile openings for the new outlet or jack", scenarios: [{ label: "", answers, tileCleanup: undefined, bathFanAdaptation: undefined }] };
  const unavailable = { status: "INVALID", reason: "One or more outcomes could not be priced as part of this estimate." } as const;
  if (plan.kind !== "COMPLETE") return unavailable;
  const contractor = await db.contractor.findUnique({ where: { id: service.contractorId }, select: { pricingStrategy: true } });
  if (contractor?.pricingStrategy !== "FLAT_RATE") return unavailable;

  const scenarios = endpointTile ? plan.scenarios.flatMap((scenario) => [
    { ...scenario, label: [scenario.label, "Tile cutting with a shorter cleanup"].filter(Boolean).join(" · "), tileCleanup: "low" as const },
    { ...scenario, label: [scenario.label, "Tile cutting with a longer cleanup"].filter(Boolean).join(" · "), tileCleanup: "high" as const },
  ]) : plan.scenarios;
  const tileEstimate = scenarios.some(({ tileCleanup }) => tileCleanup !== undefined);
  const fanFitEstimate = scenarios.some(({ bathFanAdaptation }) => bathFanAdaptation);
  const laborKeys = [
    ...(tileEstimate ? TILE_OUTLET_TASKS.map(({ key }) => key) : []),
    ...(fanFitEstimate ? BATH_FAN_FIT_LABOR_KEYS : []),
  ];
  const specialtyDecisions = laborKeys.length ? await db.contractorLaborOperationDecision.findMany({
    where: { contractorId: service.contractorId, trade: "electrical", operationKey: { in: laborKeys } },
    select: { operationKey: true, hoursPerUnit: true },
    orderBy: { operationKey: "asc" },
  }) : [];
  const openings = service.slug === QUAD_OUTLET_SLUG ? 1 : Number(answers[endpointTile ? TILE_ENDPOINT_OPENINGS : TILE_OUTLET_OPENINGS] ?? "1");
  const tileHours = tileEstimate ? tileOutletLaborHours(openings, specialtyDecisions) : null;
  const fanFitHours = fanFitEstimate ? bathFanFitLaborHours(specialtyDecisions) : null;
  if (fanFitEstimate && fanFitHours === null) return resolveSingleRoutePrice(db, service, answers, isPrimary, settings);
  if (tileEstimate && !tileHours) {
    if (!endpointTile) return resolveSingleRoutePrice(db, service, answers, isPrimary, settings);
    return unavailable;
  }

  const results = await Promise.all(scenarios.map(async (scenario) => ({
    label: scenario.label,
    verdict: await resolveSingleRoutePrice(db, service, scenario.answers, isPrimary, settings, conditional ? undefined : routeShape,
      scenario.tileCleanup && tileHours ? tileHours[scenario.tileCleanup]
        : scenario.bathFanAdaptation ? fanFitHours ?? undefined : undefined),
  })));
  const priced = results.flatMap(({ label, verdict }) => verdict.status === "PRICED"
    ? [{ label, verdict }]
    : []);
  if (priced.length !== results.length) return results.find(({ verdict }) => verdict.status === "REVIEW")?.verdict ?? unavailable;

  priced.sort((a, b) => a.verdict.priceCents - b.verdict.priceCents);
  const low = priced[0];
  const high = priced[priced.length - 1];
  const labelsAtPrice = (cents: number) => [...new Set(priced.filter(({ verdict }) => verdict.priceCents === cents).map(({ label }) => label))];
  return {
    ...high.verdict,
    ...((tileEstimate || fanFitEstimate) ? { derivedBasisFingerprint: createHash("sha256").update(JSON.stringify({
      route: high.verdict.derivedBasisFingerprint, openings, specialtyDecisions,
    })).digest("hex") } : {}),
    conditionalEstimate: {
      question: tileEstimate && (answers[TILE_OUTLET_SURFACE] === "tile" || answers[CONCEALED_TILE_OUTLET_SURFACE] === "tile") ? "Tile openings for the new outlet" : plan.question,
      low: { label: labelsAtPrice(low.verdict.priceCents).join(" / "), priceCents: low.verdict.priceCents },
      high: { label: labelsAtPrice(high.verdict.priceCents).join(" / "), priceCents: high.verdict.priceCents },
      disclosures: [...new Set([
        ...priced.flatMap(({ verdict }) => verdict.disclaimers ?? []),
        ...(fanFitEstimate ? ["This range covers reusing the existing duct with ordinary access. New ductwork, exterior vent work, ceiling repairs and structural changes are priced separately."] : []),
        ...(tileEstimate && service.slug === QUAD_OUTLET_SLUG
          ? ["The tile price covers enlarging one opening in tile over a hollow wall. Tile repair or replacement is separate."]
          : tileEstimate ? ["Tile pricing covers the opening for the new outlet or jack in tile over a hollow wall. Additional access cuts through tile, solid masonry, specialty finishes, and tile repair or replacement are priced separately."] : []),
      ])],
    },
  };
}

async function resolveSingleRoutePrice(
  db: PrismaClient,
  service: Parameters<typeof resolveRoute>[0],
  answers: Record<string, string>,
  isPrimary: boolean,
  settings: Parameters<typeof resolveRoute>[3],
  routeShape?: { routeFeet: number; turnCount: number },
  additionalLaborHours?: number,
): Promise<DerivedVerdict> {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const originalService = service as any;
  const exposedLowVoltageCompatibility =
    (originalService.slug === "new-coax-line" || originalService.slug === "new-ethernet-line") &&
    answers[`${originalService.slug}_route_access`] === "exposed_baseboard";
  // Elite's older installed low-voltage rows predate service-wide derived
  // pricing, but their exposed route has always had its own measured labor
  // and material package. Resolve that one branch through the same server
  // pricing authority instead of treating a missing legacy anchor as a quote.
  const resolutionService = exposedLowVoltageCompatibility && originalService.pricingMethod !== "DERIVED_RESOLVED_SCOPE"
    ? { ...service, pricingMethod: "DERIVED_RESOLVED_SCOPE" as const, materialCostResolved: true }
    : service;
  const resolved = resolveRoute(resolutionService, answers, isPrimary, settings) as DerivedVerdict;
  const svc = resolutionService as any;
  if (svc.pricingMethod !== "DERIVED_RESOLVED_SCOPE") {
    if (resolved.status !== "PRICED" || additionalLaborHours === undefined) return resolved;
    const rate = laborRateForService(svc, settings);
    const step = Math.max(settings.roundingIncrementCents, 1);
    const priceCents = resolved.priceCents + Math.ceil(additionalLaborHours * rate / step) * step;
    const minutes = elapsedMinutesFromCrewHours(additionalLaborHours, resolved.config.techCount ?? 1);
    const estimatedMinutes = resolved.config.estimatedMinutes == null ? null : resolved.config.estimatedMinutes + minutes;
    if (![priceCents, estimatedMinutes ?? 0].every((value) => Number.isSafeInteger(value) && value <= 2_147_483_647)) {
      return { status: "INVALID", reason: "This labor allowance is outside the range we can estimate online." };
    }
    return {
      ...resolved, priceCents,
      config: {
        ...resolved.config, estimatedMinutes,
        fieldLaborHours: resolved.config.fieldLaborHours == null ? null : resolved.config.fieldLaborHours + additionalLaborHours,
      },
    };
  }

  // Anything that is not the sentinel is a verdict the pure resolver reached on
  // its own — INVALID for a broken tree, REROUTE, PHOTO_REVIEW. Those are
  // physical and routing conclusions and they stand.
  if (resolved.status !== "REVIEW" || (resolved as any).reason !== DERIVED_PRICING_PENDING) {
    return resolved;
  }

  const r = resolved as any;

  // FIXED-PRICE PILOT ONLY. Derived pricing produces a fixed total; for a
  // contractor this pilot does not support (time and materials, or a strategy
  // that cannot be read), no derived price is computed at all — so /api/visit
  // and /api/quotes cannot record one, and nothing downstream can mistake it
  // for what that contractor's storefront offers. Fails closed to REVIEW with
  // the named code. The homeowner-facing reason stays neutral: the limitation
  // is the pilot's, not something to explain to a customer.
  const eligibility = await loadPilotEligibility(db, svc.contractorId);
  if (!eligibility.eligible) {
    return {
      ...r,
      status: "REVIEW",
      reason: "This job needs a quick review before it can be priced",
      floorPriceCents: null,
      derivedRefusalCode: eligibility.code,
    } as DerivedVerdict;
  }

  if (isCircuitPackageService(svc.slug)) {
    const circuit = await calculateCircuitPackage(db, svc, answers, isPrimary, true, additionalLaborHours);
    if (circuit.kind === "PRICED") {
      return {
        status: "PRICED",
        priceCents: circuit.totalCents,
        isPrimary,
        config: {
          ...r.config,
          fieldLaborHours: circuit.laborHours,
          techCount: circuit.techCount,
          estimatedMinutes: circuit.estimatedMinutes,
        },
        photoLabels: r.photoLabels ?? [],
        photoSafetyNotes: r.photoSafetyNotes ?? [],
        disclaimers: r.disclaimers ?? [],
        consumed: r.consumed ?? [],
        derivedBasisFingerprint: circuit.basisFingerprint,
        derivedMaterialCostCents: circuit.materialCostCents,
      } as unknown as DerivedVerdict;
    }
    if (circuit.kind === "REVIEW") {
      return {
        ...r,
        status: "REVIEW",
        reason: circuit.reason,
        floorPriceCents: null,
        derivedRefusalCode: circuit.code,
      } as DerivedVerdict;
    }
    if (svc.slug === "new-ethernet-line" && r.config.components.some((component: { key: string }) => component.key === LEGACY_ETHERNET_FINISHED_COMPONENT)) {
      return { ...r, reason: "This Ethernet route is outside the measured pricing package", floorPriceCents: null } as DerivedVerdict;
    }
  }

  const components = normalizeSelectedComponents(
    [...((r.config?.components ?? []) as { key: string; quantity: number }[])],
    answers,
  );
  if (svc.slug === "new-ceiling-fan" && fanControlNeedsNewSwitchLeg(answers.lighting_control)) {
    const switchLegKey = fanSwitchLegComponentKey(answers.fixture_height);
    if (!switchLegKey) {
      return { ...r, status: "REVIEW", reason: "Confirm the ceiling height before pricing the new switch leg", floorPriceCents: null } as DerivedVerdict;
    }
    if (!components.some((component) => component.key === switchLegKey)) {
      components.push({ key: switchLegKey, quantity: 1 });
    }
  }
  const shape = routeShape ?? routeShapeFromAnswers(answers);

  const priced = await loadAndPriceDerivedScope(db, {
    contractorId: svc.contractorId,
    serviceId: svc.id,
    components,
    routeFeet: shape.routeFeet,
    turnCount: shape.turnCount,
    outletMaterialRole: outletEndpointMaterialRole(answers),
    laborMultiplier: fixtureHeightLaborMultiplier(answers.fixture_height, settings),
    additionalLaborHours,
    context: {
      isPrimary,
      isPrimaryEligible: svc.isPrimaryEligible ?? true,
      servicePermitAdminEstablished: svc.permitAdminCents !== null && svc.permitAdminCents !== undefined,
    },
    service: {
      slug: svc.slug,
      materialMultiplier: svc.materialMultiplier ?? null,
      permitAdminCents: svc.permitAdminCents ?? null,
      otherDirectCostCents: svc.otherDirectCostCents ?? null,
      isPrimaryEligible: svc.isPrimaryEligible ?? true,
      laborCrewType: svc.laborCrewType ?? "ELECTRICIAN",
    },
  });

  if (priced.kind === "PRICED") {
    const estimatedMinutes = elapsedMinutesFromCrewHours(priced.laborHours, priced.techCount);
    const maxStoredInteger = 2_147_483_647;
    if (additionalLaborHours !== undefined
      && (priced.totalCents > maxStoredInteger || estimatedMinutes > maxStoredInteger
        || !Number.isSafeInteger(priced.totalCents) || !Number.isSafeInteger(estimatedMinutes))) {
      return { status: "INVALID", reason: "This number of openings is outside the range we can estimate online." };
    }
    return {
      status: "PRICED",
      priceCents: priced.totalCents,
      isPrimary,
      // The labor that priced the job is the labor that schedules it. The pure
      // resolver's config carries the SERVICE's legacy fieldLaborHours and
      // estimatedMinutes (null for a derived service), which is how a booking
      // priced from 1.42 known crew-hours stored no duration at all. Everything
      // downstream (/api/visit's snapshot, checkout and schedule duration sums)
      // already reads these three fields.
      config: {
        ...r.config,
        fieldLaborHours: priced.laborHours,
        techCount: priced.techCount,
        estimatedMinutes,
      },
      photoLabels: r.photoLabels ?? [],
      photoSafetyNotes: r.photoSafetyNotes ?? [],
      disclaimers: r.disclaimers ?? [],
      consumed: r.consumed ?? [],
      derivedBasisFingerprint: priced.basisFingerprint,
      derivedMaterialCostCents: priced.materialCostCents,
    } as unknown as DerivedVerdict;
  }

  // Fails closed with the specific reason, never a fallback price. No legacy
  // base, no V1 component increments, no zero.
  return {
    ...r,
    status: "REVIEW",
    reason: priced.reason,
    floorPriceCents: null,
    derivedRefusalCode: priced.code,
    derivedRefusalDetail: "detail" in priced ? priced.detail : undefined,
  } as DerivedVerdict;
}

/**
 * The standalone and add-on prices a derived service would carry on a visit.
 *
 * Visit composition (lib/visitPrimary) chooses the primary service from each
 * candidate's PUBLISHED base and add-on prices. A derived service publishes
 * neither, so it was rejected as "neither a standalone nor an add-on price"
 * and could never be placed on a visit at all — found by the first
 * authenticated HTTP pass, which got PRIMARY_UNRESOLVABLE before pricing began.
 *
 * It does have both prices; they are computed rather than published. The
 * standalone price is the primary context (service-call minimum applies) and
 * the add-on price is the While-We're-There context (it never does). Each is
 * null when it cannot be computed right now — incomplete setup, stale
 * approval — which leaves the existing composition rules to refuse, exactly as
 * they do for a service with no published price. Nothing here invents a price.
 */
export async function derivedPlacementPrices(
  db: PrismaClient,
  service: Parameters<typeof resolveRoute>[0],
  answers: Record<string, string>,
  settings: Parameters<typeof resolveRoute>[3],
): Promise<{ basePrice: number | null; whileWeThereBasePrice: number | null }> {
  const standalone = await resolveRouteWithDerivedPricing(db, service, answers, true, settings);
  const addOn = await resolveRouteWithDerivedPricing(db, service, answers, false, settings);
  /* eslint-disable @typescript-eslint/no-explicit-any */
  return {
    basePrice: standalone.status === "PRICED" ? (standalone as any).priceCents : null,
    whileWeThereBasePrice: addOn.status === "PRICED" ? (addOn as any).priceCents : null,
  };
}
