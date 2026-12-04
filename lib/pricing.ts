/**
 * Pricing model — handoff §3, §4.
 *
 * ONE place computes suggested prices. Nothing here writes to the database or
 * touches a published price: everything returns a recommendation. Publishing
 * is an explicit admin action (§5, §31).
 *
 * The rules, in order:
 *
 *   labor    = fieldLaborHours x the global CREW-hour rate.
 *
 *              A crew-hour is one Elite van for one hour. Every van carries a
 *              lead electrician and a helper, so both are already inside the
 *              rate — the figure is NOT multiplied by the people on board.
 *              Doing so bills a second time for labor that was always there.
 *              For a PRIMARY service the labor component is the GREATER of
 *              that and the service-call minimum, whatever the duration. The
 *              minimum recovers mobilization, truck, travel and the overhead
 *              of originating a visit, and is set independently of the rate —
 *              lowering the hourly rate must never lower the floor.
 *              While We're There pricing never applies the minimum: the
 *              technician is already on site, so there is no visit to
 *              originate (§3.4).
 *   material = assembled direct cost, marked up progressively:
 *              30% of the first $750, 20% above it. Applied ONCE to the
 *              whole package, never per part.
 *   plus       permit/admin and other direct costs
 *   rounded    up to the global increment
 */

import {
  PRIMARY_SLOT,
  writeSlot,
  type AccessBySlot,
  type AccessSlot,
} from "./accessSlots";

export type PricingSettings = {
  /** One van with an electrician and helper (the original crew-hour rate). */
  crewHourRateCents: number;
  /** One van with one electrician. Optional only for pre-migration callers. */
  electricianHourRateCents?: number;
  fixtureHeight12Percent?: number;
  fixtureHeight14Percent?: number;
  primaryMinimumCents: number;
  roundingIncrementCents: number;
  defaultPermitAdminCents: number;
};

export type ServicePricingInputs = {
  fieldLaborHours: number | null;
  wwtLaborHours: number | null;
  requiresTechCount: number;
  materialCostCents: number | null;
  /** Nullable override; the tier is derived when this is null. */
  materialMultiplier: number | null;
  permitAdminCents: number | null;
  otherDirectCostCents: number | null;
  /** False for add-on-only items, which never originate a visit. */
  isPrimaryEligible: boolean;
  /** Which one-van rate prices this service. Prepared services start with one electrician. */
  laborCrewType?: "ELECTRICIAN" | "ELECTRICIAN_AND_HELPER" | string | null;
};

export function laborRateForService(
  svc: Pick<ServicePricingInputs, "laborCrewType">,
  settings: PricingSettings,
): number {
  if (svc.laborCrewType === "ELECTRICIAN_AND_HELPER") {
    return settings.crewHourRateCents;
  }
  // Missing legacy values follow the prepared-catalog baseline: one electrician.
  return settings.electricianHourRateCents ?? settings.crewHourRateCents;
}

/** Labor multiplier selected by the shared fixture-height answer. */
export function fixtureHeightLaborMultiplier(
  answer: string | undefined,
  settings: Pick<PricingSettings, "fixtureHeight12Percent" | "fixtureHeight14Percent">,
): number {
  if (answer === "11_12") return 1 + (settings.fixtureHeight12Percent ?? 15) / 100;
  if (answer === "13_14" || answer === "over_12") {
    return 1 + (settings.fixtureHeight14Percent ?? 30) / 100;
  }
  return 1;
}

/**
 * Handoff §4 — global markup tiers, superseding the older per-service
 * schedule. Applied to the ASSEMBLED material cost for the service, not to
 * each connector and fitting separately.
 *
 * Boundaries are inclusive on the 30% tier: exactly $10.00 and exactly
 * $750.00 both use 1.30x.
 */
/**
 * What a material package sells for.
 *
 * 30% on the first $750 of direct cost, 20% on everything above it. Applied
 * ONCE to the assembled package — never to individual screws, connectors or
 * receptacles, which would compound the markup on a job with many small parts.
 *
 *   $2    ->  $2.60
 *   $10   ->  $13.00
 *   $22   ->  $28.60
 *   $750  ->  $975.00
 *   $751  ->  $976.20
 *   $1000 ->  $1,275.00
 *
 * WHY THIS REPLACED THE TIER TABLE
 *
 * The old rule had bands: 3.00x under $10, 1.30x to $750, 1.20x above. Bands
 * create cliffs, and this one ran backwards — a package costing $9.99 sold
 * for $29.97, while one costing $10.01 sold for $13.01. Elite's cost rising
 * by two cents dropped the customer's price by seventeen dollars.
 *
 * Progressive markup can't do that: the sell price rises monotonically with
 * cost, everywhere.
 *
 * Customer-supplied equipment contributes nothing — the customer's own device
 * isn't Elite's material — unless Elite supplies parts alongside it.
 */
export function calculateMaterialSellCents(directCostCents: number): number {
  if (directCostCents <= 0) return 0;
  const BREAK = 75000;
  if (directCostCents <= BREAK) {
    return Math.round(directCostCents * 1.3);
  }
  return Math.round(BREAK * 1.3 + (directCostCents - BREAK) * 1.2);
}

/**
 * The blended markup, for display only.
 *
 * Above $750 there is no single multiplier — the number here is a summary of
 * what happened, not an input to it. Never calculate from this.
 */
export function effectiveMaterialMarkup(directCostCents: number): number {
  if (directCostCents <= 0) return 0;
  return calculateMaterialSellCents(directCostCents) / directCostCents;
}

function roundUp(cents: number, increment: number): number {
  if (increment <= 0) return Math.round(cents);
  return Math.ceil(cents / increment) * increment;
}

export type PriceBreakdown = {
  /** Null when fieldLaborHours hasn't been established — see below. */
  totalCents: number | null;
  laborCents: number;
  materialCents: number;
  permitCents: number;
  otherCents: number;
  actualTechHours: number;
  /** Blended rate actually applied. Above $750 this is a summary, not an input. */
  multiplierUsed: number;
  multiplierIsOverride: boolean;
  /** True when the $250 service-call minimum set the labor component. */
  minimumApplied: boolean;
  /** Populated instead of a price when the inputs can't support one. */
  unavailableReason?: string;
};

function compute(
  hours: number | null,
  /** Elite vans dispatched. One van = lead + helper. Almost always 1. */
  crewUnits: number,
  svc: ServicePricingInputs,
  settings: PricingSettings,
  isPrimary: boolean,
  specialtyLaborHours = 0,
): PriceBreakdown {
  const materialCost = svc.materialCostCents ?? 0;
  const multiplierIsOverride = svc.materialMultiplier != null;
  // A legacy override still wins where one survives, but it's flagged in the
  // reconciliation rather than trusted — an imported multiplier is
  // unvalidated data, not a decision. Everything else uses the progressive
  // markup, applied once to the assembled package.
  const materialSell =
    svc.materialMultiplier !== null && svc.materialMultiplier !== undefined
      ? Math.round(materialCost * svc.materialMultiplier)
      : calculateMaterialSellCents(materialCost);
  const materialCents = materialSell;
  const permitCents = svc.permitAdminCents ?? settings.defaultPermitAdminCents ?? 0;
  const otherCents = svc.otherDirectCostCents ?? 0;

  // A null here is not zero. It means nobody has established how long this job
  // actually takes, and §3.1 forbids inventing a number to fill the gap — the
  // existing labor units are exactly what happens when you do. Return no price
  // so the editor can say "not yet established" instead of showing a
  // confident figure derived from nothing.
  if (hours == null) {
    return {
      totalCents: null,
      laborCents: 0,
      materialCents,
      permitCents,
      otherCents,
      actualTechHours: 0,
      multiplierUsed: effectiveMaterialMarkup(materialCost),
      multiplierIsOverride,
      minimumApplied: false,
      unavailableReason: isPrimary
        ? "Actual field labor hours not established for this service"
        : "While We're There labor hours not established for this service",
    };
  }

  // POLICY[same_visit]: ACTUAL_INCREMENTAL_LABOR
  // POLICY[crew.composition]: ONE_VAN_LEAD_PLUS_HELPER
  //
  // Crew-hours, not person-hours.
  //
  // This was `hours * techCount`, which charged again for the helper who
  // rides in every van as standard. crewUnits survives because a genuine
  // second van is a real thing — but it is 1 for every service in the
  // catalog, and normal staffing must never touch it.
  const crews = Math.max(crewUnits, 1);
  const rate = laborRateForService(svc, settings);
  const actualTechHours = (hours + specialtyLaborHours) * crews;
  const rawLabor = hours * crews * rate;

  // The minimum is a FLOOR on the first service, not a rule about short jobs.
  //
  // It used to apply only when the work was an hour or less, which was
  // invisible while the rate and the minimum were both $250 — one crew-hour
  // met the floor exactly. Drop the rate to $100 and the flaw appears: a
  // 1.0-hour job floors at $300, a 1.25-hour job prices at $125, and the
  // price FALLS as the work grows.
  //
  // So it floors every visit-originating service regardless of duration.
  // A first service is never cheaper than the minimum; past that point
  // actual hours take over on their own, because the labor exceeds it.
  //
  // Still never applies to an add-on-only item (isPrimaryEligible false) —
  // a $50 TV mount can't be the reason a van is dispatched, and flooring it
  // would price it at the minimum.
  const minimumEligible = isPrimary && svc.isPrimaryEligible;
  const baseLaborCents = minimumEligible
    ? Math.max(rawLabor, settings.primaryMinimumCents)
    : rawLabor;
  const laborCents = baseLaborCents + specialtyLaborHours * crews * rate;

  return {
    totalCents: roundUp(
      laborCents + materialCents + permitCents + otherCents,
      settings.roundingIncrementCents
    ),
    laborCents,
    materialCents,
    permitCents,
    otherCents,
    actualTechHours,
    multiplierUsed: effectiveMaterialMarkup(materialCost),
    multiplierIsOverride,
    minimumApplied: minimumEligible && rawLabor < settings.primaryMinimumCents,
  };
}

/** Suggested standalone price. Recommendation only — never auto-published. */
export function suggestPrimaryPrice(
  svc: ServicePricingInputs,
  settings: PricingSettings,
  overrides?: { techCount?: number | null; fieldLaborHours?: number | null }
): PriceBreakdown {
  return compute(
    overrides?.fieldLaborHours ?? svc.fieldLaborHours,
    overrides?.techCount ?? svc.requiresTechCount,
    svc,
    settings,
    true
  );
}

/**
 * Suggested While We're There price. No service-call minimum (§3.4) — the
 * visit is already paid for by the primary service.
 */
export function suggestWwtPrice(
  svc: ServicePricingInputs,
  settings: PricingSettings,
  overrides?: { techCount?: number | null }
): PriceBreakdown {
  return compute(
    svc.wwtLaborHours,
    overrides?.techCount ?? svc.requiresTechCount,
    svc,
    settings,
    false
  );
}

/**
 * Dispatch shape for a booking, honoring any branch-level override.
 *
 * techCount here counts ELITE VANS, not people. One van carries a lead and a
 * helper, so a value of 1 is two people on site. It reaches Jobber as the
 * resource being booked and no longer affects price.
 *
 * Reading it as "one person" is exactly how the TV tier came to charge for a
 * second electrician who was already in the van.
 */
export function resolveJobShape(
  svc: { estimatedMinutes: number | null; requiresTechCount: number; fieldLaborHours: number | null },
  branch?: {
    overrideEstimatedMinutes?: number | null;
    overrideTechCount?: number | null;
    overrideFieldLaborHours?: number | null;
  } | null
) {
  return {
    estimatedMinutes: branch?.overrideEstimatedMinutes ?? svc.estimatedMinutes,
    techCount: branch?.overrideTechCount ?? svc.requiresTechCount,
    fieldLaborHours: branch?.overrideFieldLaborHours ?? svc.fieldLaborHours,
  };
}

export function formatBreakdown(b: PriceBreakdown): string {
  if (b.totalCents == null) return b.unavailableReason ?? "No price available";
  const d = (c: number) => `$${(c / 100).toFixed(2)}`;
  const parts = [`labor ${d(b.laborCents)}`];
  if (b.materialCents) parts.push(`material ${d(b.materialCents)} (${b.multiplierUsed}x)`);
  if (b.permitCents) parts.push(`permit ${d(b.permitCents)}`);
  if (b.otherCents) parts.push(`other ${d(b.otherCents)}`);
  return `${d(b.totalCents)} = ${parts.join(" + ")}${b.minimumApplied ? " (service-call minimum applied)" : ""}`;
}

// ---------------------------------------------------------------------------
// Component-based configuration (handoff §13-§15)
// ---------------------------------------------------------------------------

/**
 * A job as configured by the answers given so far.
 *
 * The engine accumulates INPUTS through the tree — technician-hours, direct
 * material, calendar minutes, crew size — and prices the finished
 * configuration once at the end. It does not add dollar modifiers and try to
 * infer labor afterwards.
 *
 * That ordering is what makes the $250 service-call minimum behave: it applies
 * once to the complete primary configuration, never separately to each switch
 * leg or dimmer along the way.
 *
 * Calendar minutes and labor hours are tracked independently and neither is
 * derived from the other. A second VAN doubles the hours at the same clock
 * duration — but a van is a lead and a helper, and both are already inside
 * the crew-hour rate, so that is a genuine two-crew job and not ordinary
 * staffing. A component can add setup time without adding hours.
 */
export type JobConfiguration = {
  /**
   * Access classification established so far, from whichever question asked.
   * Once set it persists, so a later module conditions on it without asking
   * again (§29).
   */
  accessClass: AccessClass | null;
  /**
   * What has been established PER SLOT — G1 scoped access.
   *
   * PARTIAL, and that is the point. A slot absent from this map has not been
   * established; a slot holding UNKNOWN was asked and the homeowner could not
   * tell. Those are different facts and nothing may collapse them.
   *
   * During the parallel phase `accessClass` is retained and dual-written for
   * PRIMARY only, and the two must agree — see assertAccessEquivalence. A
   * non-PRIMARY slot never touches the scalar.
   */
  accessBySlot: AccessBySlot;
  fieldLaborHours: number | null;
  materialCostCents: number;
  estimatedMinutes: number | null;
  techCount: number;
  /** For the customer's scope summary and the technician's job sheet. */
  components: { key: string; label: string | null; quantity: number }[];
  /**
   * True when some answer selected components whose customer-facing increment
   * hasn't been approved. Such a route must go to review — a calculated price
   * is a recommendation, not something to publish automatically.
   */
  awaitingComponentApproval: boolean;
  /** A selected component's material recipe names a role with no cost. */
  awaitingComponentMaterialCost: boolean;
  /**
   * A selected component's LABOR was never established by this contractor —
   * `addFieldLaborHours` is null rather than a number.
   *
   * Distinct from zero, which is a decision: five components declare zero
   * deliberately with stated reasons. Seventeen Routing V2 components had
   * never been asked, and `@default(0)` made the two indistinguishable. This
   * is what stops "nobody measured it" pricing as "it is free".
   */
  awaitingComponentLabor: boolean;
  /**
   * Crew-hours the ANSWERS added, tracked separately from the running total.
   *
   * TIME_AND_MATERIALS needs the increment on its own, not the sum: the
   * contractor's approved band describes the BASE service's uncertainty, and
   * a component adds a known, already-decided quantity of work on top. So a
   * 2–3 hour service plus a 1-hour component estimates 3–4 hours, not a band
   * rescaled around a new midpoint.
   *
   * Kept as its own accumulator rather than derived by subtracting the
   * service baseline, because `overrideFieldLaborHours` REPLACES rather than
   * adds — a subtraction would silently report an override as an increment.
   */
  addedCrewHours: number;
  /** Approved customer-facing increments accumulated along the route. */
  approvedIncrementCents: number;
  /** Legacy flat modifiers, for trees built before components existed. */
  legacyModifierCents: number;
};

export function startConfiguration(svc: {
  fieldLaborHours: number | null;
  materialCostCents: number | null;
  estimatedMinutes: number | null;
  requiresTechCount: number;
}): JobConfiguration {
  return {
    accessClass: null,
    accessBySlot: {},
    fieldLaborHours: svc.fieldLaborHours,
    materialCostCents: svc.materialCostCents ?? 0,
    estimatedMinutes: svc.estimatedMinutes,
    techCount: svc.requiresTechCount,
    components: [],
    awaitingComponentApproval: false,
    awaitingComponentMaterialCost: false,
    awaitingComponentLabor: false,
    addedCrewHours: 0,
    approvedIncrementCents: 0,
    legacyModifierCents: 0,
  };
}

/**
 * The three things an access answer can mean to the pricing engine.
 * Derived from the answer's own declaration, never inferred from wording.
 */
/**
 * A configuration for DISPLAY, with no cost inputs.
 *
 * The browser still accumulates a route as the customer answers — it has to,
 * to show "+$135" against an option and a running total on the price screen.
 * But those are approved CUSTOMER-FACING increments, which is different from
 * Elite's crew-hours and material costs.
 *
 * So the client builds a configuration whose cost fields are empty. It tracks
 * access classification and approved increments, which is all it needs to
 * render, and it cannot compute a price from labor because it no longer has
 * any labor to compute from. The server does that.
 *
 * If a caller ever reads fieldLaborHours off one of these and gets null, that
 * is the design working, not a bug to patch.
 */
export function startDisplayConfiguration(svc: { estimatedMinutes: number | null }): JobConfiguration {
  return {
    accessClass: null,
    accessBySlot: {},
    // Null, because the client genuinely doesn't know the labor — that's the
    // point. materialCostCents is 0 rather than null because it's an
    // accumulator: components add to it, and nothing the client receives
    // carries a material cost, so it stays 0 and no price can be derived
    // from it.
    fieldLaborHours: null,
    materialCostCents: 0,
    estimatedMinutes: svc.estimatedMinutes,
    techCount: 1,
    components: [],
    awaitingComponentApproval: false,
    awaitingComponentMaterialCost: false,
    awaitingComponentLabor: false,
    addedCrewHours: 0,
    approvedIncrementCents: 0,
    legacyModifierCents: 0,
  };
}

export type AccessClass = "ACCESSIBLE" | "FINISHED" | "UNKNOWN";

/**
 * PARALLEL-PHASE GUARD — G1, removed at contract.
 *
 * While both representations exist the legacy scalar tracks PRIMARY and only
 * PRIMARY, so the two must agree everywhere. A disagreement is an INVARIANT
 * FAILURE, not a precedence question: there is deliberately no rule saying
 * which of the two wins, because a rule like that is how the scalar came to
 * quietly outrank the answers in the first place.
 *
 * Throws rather than reviews. This one is OUR bug, not an uncertain scope —
 * the two fields are written three lines apart by the same function, and if
 * they can disagree the migration is wrong rather than the customer's house
 * being unusual.
 */
export function assertAccessEquivalence(
  accessClass: AccessClass | null,
  accessBySlot: AccessBySlot
): void {
  const primary = accessBySlot[PRIMARY_SLOT] ?? null;
  if (accessClass !== primary) {
    throw new Error(
      `Access representation diverged: accessClass=${accessClass} but ` +
        `accessBySlot.PRIMARY=${primary}. These must agree during the parallel phase.`
    );
  }
}

export type BranchContribution = {
  /** Set when this answer answers a route-access question. */
  accessClassification?: AccessClass | null;
  /**
   * WHICH access slot this answer establishes — G1.
   *
   * Absent means PRIMARY, which is what every answer authored before scoped
   * access already meant. Read only when `accessClassification` is set.
   */
  accessSlot?: AccessSlot | null;
  overrideEstimatedMinutes?: number | null;
  overrideTechCount?: number | null;
  overrideFieldLaborHours?: number | null;
  addFieldLaborHours?: number | null;
  addMaterialCostCents?: number | null;
  addScheduleMinutes?: number | null;
  priceModifierCents?: number;
  approvedComponentPriceCents?: number | null;
  /**
   * Set only when this answer sells another catalog item
   * (AnswerOption.referencedServiceId) — e.g. "add Elite Tilt Mount" inside
   * TV Installation.
   *
   *   a number   the referenced service's own live price (basePrice or
   *              whileWeThereBasePrice, matching this visit's isPrimary the
   *              same way the anchor price does) — ADDED on top of whatever
   *              this answer's own components resolve to, never in place of
   *              them, so a reference and a component recipe on the same
   *              answer both count.
   *   null       the reference could not be resolved — deleted, cross-tenant,
   *              or never priced. Forces review REGARDLESS of what the
   *              components below resolve to: a resolved component recipe
   *              must not mask an unresolved reference, any more than the
   *              reverse.
   *   undefined  this answer isn't a reference at all. Every other answer in
   *              the catalog. approvedComponentPriceCents/components behave
   *              exactly as they did before this field existed.
   */
  referencedServicePriceCents?: number | null;
  components?: {
    quantity: number;
    /**
     * Apply only when the access classification established earlier matches.
     * Preferred over the raw key/value condition for anything access-dependent
     * — it survives rewording and doesn't care which question asked.
     */
    conditionAccessClass?: AccessClass | null;
    /**
     * WHICH slot the condition reads — G1. Absent means PRIMARY.
     *
     * Meaningless when `conditionAccessClass` is null, and the verifier refuses
     * a non-PRIMARY slot in that state rather than storing a value that reads
     * as significant and is not.
     */
    conditionAccessSlot?: AccessSlot | null;
    /** §29 — apply only when a previously collected answer matches. */
    conditionAnswerKey?: string | null;
    conditionAnswerValue?: string | null;
    component: {
      key: string;
      customerFacingLabel: string | null;
      /** Null = not approved; any route using it goes to review. */
      approvedPriceCents?: number | null;
      /**
       * What this component physically consumes, already costed against THIS
       * contractor's material prices — v1.1 §1.1 and §3.1.
       *
       * Present only where a recipe has been authored. When it is present it
       * REPLACES addMaterialCostCents rather than adding to it: the dollar
       * constant was always meant to be the same materials, so counting both
       * would double them.
       *
       * `resolved` false means the recipe names a role this contractor has
       * never costed. That is not zero — it fails closed, the same way an
       * unapproved component price does.
       */
      materialRecipe?: { cents: number; resolved: boolean } | null;
      // Optional, because the BROWSER doesn't receive them.
      //
      // The server sends the client only what a customer may see: the
      // component's key, its customer-facing label and its approved price.
      // Elite's crew-hours and material costs stay server-side. So a client
      // calling this gets a configuration whose labor and material totals are
      // empty — which is correct, since the client no longer prices anything.
      //
      // The SERVER passes all four and gets the full operational shape.
      addFieldLaborHours?: number | null;
      addMaterialCostCents?: number | null;
      addScheduleMinutes?: number | null;
      addTechCount?: number | null;
    };
  }[];
};

/**
 * Which of a referenced service's two prices applies — the WWT display/charge
 * fix.
 *
 * An AnswerOption that sells another catalog item (referencedServiceId)
 * carries that service's OWN primary and add-on prices separately (see
 * AnswerOptionDTO in lib/flow-types.ts and how lib/routeResolver.ts resolves
 * the identical pair server-side). Which one is correct for THIS branch
 * depends on whether the current visit is an add-on — exactly the same fact
 * that decides which of the SERVICE's own two prices is the anchor
 * (`isAddOn ? whileWeThereBasePrice : basePrice`, in GuidedFlowEngine).
 *
 * This is the ONE place both client call sites resolve that pair into the
 * single `referencedServicePriceCents` value `applyBranch`/`answerPriceDelta`
 * actually consume — never read `referencedServicePrimaryCents`/
 * `referencedServiceAddOnCents` directly and hand one of them to either
 * function, which is exactly the bug this replaces: passing the DTO's
 * primary-only field straight into `applyBranch` regardless of `isAddOn`
 * showed a customer on an add-on visit a mount price the server would
 * immediately recompute differently.
 *
 * `undefined` in means the option isn't a reference at all (every ordinary
 * answer) and stays `undefined` out, leaving `approvedComponentPriceCents`/
 * `components` to behave exactly as before this mechanism existed. A `null`
 * for the SELECTED anchor — the reference didn't resolve, or resolved but
 * has no price recorded for that specific anchor (e.g. no
 * `whileWeThereBasePrice` set) — stays `null`, forcing review; it is never
 * backfilled from the OTHER anchor's value, because a customer being quoted
 * a standalone price while booking an add-on (or the reverse) is exactly
 * the class of mismatch this whole mechanism exists to prevent.
 */
export function resolveReferencedServicePriceCents(
  option: {
    referencedServicePrimaryCents?: number | null;
    referencedServiceAddOnCents?: number | null;
  },
  isAddOn: boolean
): number | null | undefined {
  const primary = option.referencedServicePrimaryCents;
  const addOn = option.referencedServiceAddOnCents;
  if (primary === undefined && addOn === undefined) return undefined;
  return isAddOn ? (addOn ?? null) : (primary ?? null);
}

/** Fold one answer into the running configuration. Pure — returns a new object. */
export function applyBranch(
  config: JobConfiguration,
  branch: BranchContribution,
  /** Answers collected so far, for conditional components (§29). */
  answers: Record<string, string> = {}
): JobConfiguration {
  // Absolute overrides replace; they are not deltas. Reserved for a genuine
  // second van — normal lead-plus-helper staffing is already inside the rate
  // and must never be expressed here.
  let hours = branch.overrideFieldLaborHours ?? config.fieldLaborHours;
  let minutes = branch.overrideEstimatedMinutes ?? config.estimatedMinutes;
  let techCount = branch.overrideTechCount ?? config.techCount;
  let material = config.materialCostCents;
  /** Set when a selected component's recipe names a role with no cost. */
  let awaitingRecipeCost = false;
  let awaitingLabor = false;
  const components = [...config.components];

  // Tracks the increment separately from the running total. An OVERRIDE is
  // deliberately not counted here: replacing the baseline is not adding to it.
  let addedCrewHours = config.addedCrewHours;
  const addHours = (n: number) => {
    // Adding hours to a service whose own hours aren't established leaves it
    // unestablished. A component's hours can't stand in for the base job's.
    if (hours !== null) hours += n;
    addedCrewHours += n;
  };

  if (branch.addFieldLaborHours) addHours(branch.addFieldLaborHours);
  if (branch.addMaterialCostCents) material += branch.addMaterialCostCents;
  if (branch.addScheduleMinutes && minutes !== null) minutes += branch.addScheduleMinutes;

  // ── ACCESS, SCOPED BY SLOT — G1 ──────────────────────────────────────────
  //
  // Access facts are ISOLATED BY SLOT. Within one slot, ordered successive
  // writes are valid REFINEMENT and the last applicable writer wins.
  //
  // The refinement half is deliberate and load-bearing. Eight active Electrical
  // services write access more than once along a route, each question narrowing
  // the last: "there is a basement below" (ACCESSIBLE), then "but both sides
  // are finished" (FINISHED). The later answer is the more specific one, and
  // treating it as a conflict repriced five routes downward by dropping the
  // refinement — which is what the ADR-021 baseline caught.
  //
  // The isolation half is what scoped access actually buys, and it is enough:
  // INDOOR_EQUIPMENT and OUTDOOR_EQUIPMENT are different keys, so no amount of
  // refinement in one can overwrite the other. The cross-location collision is
  // removed STRUCTURALLY rather than by a refusal.
  //
  // No special case for PRIMARY. Refinement is legitimate in every slot, and a
  // rule that held in one slot and not another would be two semantics to keep
  // in step.
  //
  // Multi-writer refinement stays deliberate rather than accidental through
  // scripts/verify-access-writers.ts, which fails on a NEW (service, slot) pair
  // until somebody reviews it.
  let accessBySlot = config.accessBySlot;
  if (branch.accessClassification) {
    accessBySlot = writeSlot(
      accessBySlot,
      branch.accessSlot ?? PRIMARY_SLOT,
      branch.accessClassification
    );
  }

  // PARALLEL PHASE ONLY. The legacy scalar tracks PRIMARY and nothing else, so
  // every existing reader keeps its exact meaning while the map is proved
  // equivalent. A non-PRIMARY slot never touches it. Removed at contract.
  const accessClass = accessBySlot[PRIMARY_SLOT] ?? null;

  const declared = branch.components ?? [];
  // Keep only the variants whose conditions match. A component may condition
  // on an access classification IN A NAMED SLOT, on a raw answer, on both, or
  // on nothing.
  const selected = declared.filter((sel) => {
    // An unestablished slot reads as `undefined` and matches no condition —
    // exactly as `FINISHED !== null` excluded the component before. Preserved
    // deliberately: the acceptance criterion for this migration is that no
    // existing price moves.
    if (
      sel.conditionAccessClass &&
      sel.conditionAccessClass !== accessBySlot[sel.conditionAccessSlot ?? PRIMARY_SLOT]
    )
      return false;
    if (sel.conditionAnswerKey && answers[sel.conditionAnswerKey] !== sel.conditionAnswerValue) {
      return false;
    }
    return true;
  });

  for (const sel of selected) {
    const q = Math.max(sel.quantity, 1);
    const c = sel.component;
    // NULL IS NOT ZERO. An unestablished component adds no hours AND makes the
    // route fail closed below; a deliberate zero adds no hours and prices fine.
    if (c.addFieldLaborHours === null || c.addFieldLaborHours === undefined) {
      awaitingLabor = true;
    } else if (c.addFieldLaborHours) {
      addHours(c.addFieldLaborHours * q);
    }
    // The recipe wins where one exists; the constant is what a component that
    // has not been converted yet still uses. Never both.
    if (c.materialRecipe) {
      if (c.materialRecipe.resolved) material += c.materialRecipe.cents * q;
      else awaitingRecipeCost = true;
    } else if (c.addMaterialCostCents) {
      material += c.addMaterialCostCents * q;
    }
    if (c.addScheduleMinutes && minutes !== null) minutes += c.addScheduleMinutes * q;
    // Extra VANS, not extra people. Zero on every component today.
    if (c.addTechCount) techCount += c.addTechCount * q;
    components.push({ key: c.key, label: c.customerFacingLabel, quantity: q });
  }

  // An answer that declares components but matched none of them means the
  // condition was never established — we don't know which variant of the work
  // applies. Book nothing on a guess; send it to review.
  const declaredButUnmatched = declared.length > 0 && selected.length === 0;

  // Price comes from the components actually selected. An explicit figure on
  // the answer overrides them, for the simple case where one answer has one
  // fixed price regardless of variant.
  let componentPriceCents = 0;
  let anyComponentUnapproved = false;
  for (const sel of selected) {
    const p = sel.component.approvedPriceCents;
    if (p === null || p === undefined) anyComponentUnapproved = true;
    else componentPriceCents += p * Math.max(sel.quantity, 1);
  }

  const answerOverride = branch.approvedComponentPriceCents;
  const componentsApproved =
    answerOverride !== null && answerOverride !== undefined
      ? answerOverride
      : selected.length > 0
        ? anyComponentUnapproved
          ? null
          : componentPriceCents
        : 0;

  // A referenced service's price composes with the components above rather
  // than replacing them — an answer could in principle both attach a
  // component recipe AND sell a referenced item, and neither may mask the
  // other being unresolved.
  const refPrice = branch.referencedServicePriceCents;
  const approved =
    refPrice === undefined
      ? componentsApproved
      : refPrice === null || componentsApproved === null
        ? null
        : componentsApproved + refPrice;

  assertAccessEquivalence(accessClass, accessBySlot);

  return {
    accessClass,
    accessBySlot,
      // A recipe naming a role this contractor has never costed fails closed,
      // exactly as an unapproved component price does. Never zero.
      awaitingComponentMaterialCost:
        config.awaitingComponentMaterialCost || awaitingRecipeCost,
    awaitingComponentLabor: config.awaitingComponentLabor || awaitingLabor,
    fieldLaborHours: hours,
    materialCostCents: material,
    estimatedMinutes: minutes,
    techCount,
    components,
    // Null approval on a component-bearing branch means nobody has signed off
    // a customer price for that work yet. Zero is fine — that's an approved
    // no-charge component.
    awaitingComponentApproval:
      config.awaitingComponentApproval ||
      declaredButUnmatched ||
      approved === null ||
      approved === undefined,
    addedCrewHours,
    approvedIncrementCents: config.approvedIncrementCents + (approved ?? 0),
    legacyModifierCents: config.legacyModifierCents + (branch.priceModifierCents ?? 0),
  };
}

/**
 * What the CUSTOMER is charged.
 *
 * Built from the service's published price plus approved increments — never
 * from the calculated configuration. Handoff §5/§31: a calculated price is a
 * recommendation until someone approves it, so a service whose field hours
 * aren't established still sells at its published price rather than falling
 * back to review.
 *
 * Returns null when the route can't be priced for a customer at all, with a
 * reason the flow can act on.
 */
export function customerPrice(
  config: JobConfiguration,
  publishedBaseCents: number | null
): { totalCents: number | null; mustReview: boolean; reason?: string } {
  if (config.awaitingComponentApproval) {
    return {
      totalCents: null,
      mustReview: true,
      reason: "This option includes work we price individually",
    };
  }
  if (publishedBaseCents === null) {
    return {
      totalCents: null,
      mustReview: true,
      reason: "No published price for this service",
    };
  }
  return {
    totalCents:
      publishedBaseCents + config.approvedIncrementCents + config.legacyModifierCents,
    mustReview: false,
  };
}

/**
 * INTERNAL suggested price for the configuration as answered. Admin-facing
 * only. Returns null when field hours aren't established, rather than
 * inventing a figure.
 */
export function suggestConfigurationPrice(
  config: JobConfiguration,
  svc: Pick<ServicePricingInputs, "materialMultiplier" | "permitAdminCents" | "otherDirectCostCents" | "isPrimaryEligible" | "laborCrewType">,
  settings: PricingSettings,
  isPrimary = true,
  specialtyLaborHours = 0,
): PriceBreakdown {
  return compute(
    config.fieldLaborHours,
    config.techCount,
    {
      fieldLaborHours: config.fieldLaborHours,
      wwtLaborHours: null,
      requiresTechCount: config.techCount,
      materialCostCents: config.materialCostCents,
      materialMultiplier: svc.materialMultiplier,
      permitAdminCents: svc.permitAdminCents,
      otherDirectCostCents: svc.otherDirectCostCents,
      isPrimaryEligible: svc.isPrimaryEligible,
      laborCrewType: svc.laborCrewType,
    },
    settings,
    isPrimary,
    specialtyLaborHours,
  );
}

/**
 * What one answer will add to the price, for display BEFORE the customer
 * picks it.
 *
 * Needs the answers collected so far because a conditional component's price
 * depends on them: "a wall switch controls an outlet" costs $220 with attic
 * access and $360 through finished space, and which applies was decided
 * several questions ago.
 *
 * Returns null cents when the route can't be priced up front — the customer
 * should be told that plainly rather than shown a number that might change.
 */
export function answerPriceDelta(
  branch: BranchContribution,
  answers: Record<string, string> = {},
  /**
   * What the flow has established PER SLOT, for access-conditioned parts — G1.
   *
   * Empty by default, which reads as "nothing established" and matches no
   * access condition — the same behavior a null classification had.
   */
  accessBySlot: AccessBySlot = {}
): {
  cents: number | null;
  needsReview: boolean;
  /** Rate per unit when this answer buys several of something. */
  perUnitCents?: number | null;
  /** What one unit is called, for the label. */
  unitLabel?: string | null;
} {
  const declared = branch.components ?? [];
  const selected = declared.filter((sel) => {
    if (
      sel.conditionAccessClass &&
      sel.conditionAccessClass !== accessBySlot[sel.conditionAccessSlot ?? PRIMARY_SLOT]
    )
      return false;
    if (sel.conditionAnswerKey && answers[sel.conditionAnswerKey] !== sel.conditionAnswerValue) {
      return false;
    }
    return true;
  });

  // Declared components but none matched: we don't know which variant applies.
  if (declared.length > 0 && selected.length === 0) {
    return { cents: null, needsReview: true };
  }

  // An unresolved reference (AnswerOption.referencedServiceId with no
  // resolvable price) means this preview can't show a number either — same
  // rule as applyBranch, checked first so it can't be masked by components
  // that DID resolve.
  if (branch.referencedServicePriceCents === null) {
    return { cents: null, needsReview: true };
  }

  const override = branch.approvedComponentPriceCents;
  let componentCents = 0;
  if (override !== null && override !== undefined) {
    componentCents = override;
  } else {
    for (const sel of selected) {
      const p = sel.component.approvedPriceCents;
      if (p === null || p === undefined) return { cents: null, needsReview: true };
      componentCents += p * Math.max(sel.quantity, 1);
    }
  }
  componentCents += branch.referencedServicePriceCents ?? 0;

  // When the selected components are per-unit — additional recessed lights,
  // say — surface the unit rate too. The customer shouldn't have to divide to
  // see that the extras are cheaper than the first, and the rate can't be
  // written into the label because it differs by access tier.
  const units = selected.reduce((n, sel) => n + Math.max(sel.quantity, 1), 0);
  const unitLabel = selected.find((sel) => Math.max(sel.quantity, 1) > 1)
    ?.component.customerFacingLabel ?? null;

  return {
    cents: componentCents + (branch.priceModifierCents ?? 0),
    needsReview: false,
    perUnitCents: units > 1 && componentCents > 0 ? Math.round(componentCents / units) : null,
    unitLabel,
  };
}
