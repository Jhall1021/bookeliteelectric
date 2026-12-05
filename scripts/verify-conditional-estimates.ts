import assert from "node:assert/strict";
import type { RangeOption } from "../lib/numericRouteRanges";
import { QUAD_OUTLET_CONDITION, QUAD_OUTLET_SLUG, QUAD_OUTLET_WALL } from "../lib/electrical/quadOutlet";
import { BATH_FAN_FIT_LABOR_KEYS, bathFanFitLaborHours } from "../lib/electrical/bathFanFitEstimate";
import { FIXTURE_HEIGHT_LIMIT_KEY, FIXTURE_HEIGHT_WITHIN_LIMIT, questionsWithFixtureHeightEstimate } from "../lib/electrical/fixtureHeightEstimate";
import { roughRouteDistanceBands } from "../lib/roughRouteDistance";
import { hasUncertainAnswer } from "../lib/uncertainAnswerReview";
import type { PrismaClient } from "@prisma/client";
import { ELECTRICAL_ATOMIC_LABOR_OPERATIONS } from "../lib/electrical/atomicLabor";
import { calculateCircuitPackage, circuitPackageFor } from "../lib/electrical/circuitPackagePricing";
import { dedicatedCircuitPriceRangeAnswers } from "../lib/electrical/dedicatedCircuitPriceRange";
import { CONCEALED_ROUTE_POLICY_KEYS } from "../lib/electrical/concealedRouteMaterialConfiguration";
import { resolveRouteWithDerivedPricing } from "../lib/electrical/resolveWithDerivedPricing";
import { replaySupplementalAnswerKeys } from "../lib/guidedFlowRouteAnswers";
import { FIREPLACE_TILE_WALL, outletQuestionsWithTileChoice, TILE_ENDPOINT_OPENINGS, TILE_OUTLET_OPENINGS, TILE_OUTLET_SURFACE, TILE_OUTLET_TASKS, tileOutletLaborHours } from "../lib/electrical/tileOutletLabor";
import { validateOperationDecisions } from "../lib/laborCalibrationPersistence";
import { canStartConditionalEstimate, CONDITIONAL_ESTIMATE_KEY, planConditionalEstimate } from "../lib/conditionalEstimate";

type TestOption = RangeOption & { label: string; nextQuestionId: string | null; routeAction: string };

function option(value: string, nextQuestionId: string | null = null, routeAction = nextQuestionId ? "CONTINUE" : "RESOLVE_INSTANT"): TestOption {
  return { value, label: value, nextQuestionId, routeAction, numberAtLeast: null, numberAtMost: null };
}

const unsure = option("unsure", null, "PHOTO_REVIEW");
const question = (key: string, options: ReturnType<typeof option>[], inputType = "SINGLE_SELECT") =>
  ({ id: key, key, prompt: key, inputType, options, numberMin: 1, numberMax: 50 });
const distance = (key: string) => question(key, [option("__number__")], "NUMBER");
const service = (slug: string, questions: ReturnType<typeof question>[]) => ({ slug, bookingType: "ADJUSTED", questions });

const quad = {
  ...service(QUAD_OUTLET_SLUG, [
    question(QUAD_OUTLET_CONDITION, [option("standard", QUAD_OUTLET_WALL)]),
    question(QUAD_OUTLET_WALL, [option("drywall"), option("tile", null, "PHOTO_REVIEW"), unsure]),
  ]),
  pricingMethod: "DERIVED_RESOLVED_SCOPE",
};
const quadAnswers = { [QUAD_OUTLET_CONDITION]: "standard", [CONDITIONAL_ESTIMATE_KEY]: QUAD_OUTLET_WALL };
for (const [surface, cleanup] of [["unsure", undefined], ["tile", "low"]] as const) {
  const plan = planConditionalEstimate(quad, { ...quadAnswers, [QUAD_OUTLET_WALL]: surface });
  assert.equal(plan.kind, "COMPLETE");
  assert.deepEqual(plan.scenarios.map((scenario) => [scenario.answers[QUAD_OUTLET_WALL], scenario.tileCleanup]),
    [["drywall", cleanup], ["drywall", "high"]]);
}

const outlet = service("new-120v-outlet", [
  question("below_above_access", [option("has_access", "outlet_accessible_side"), option("no_access", "outlet_install_method")]),
  question("outlet_accessible_side", [option("below", "outlet_accessible_exterior_wall"), option("above", "outlet_attic_exterior_wall"), unsure]),
  question("outlet_accessible_exterior_wall", [option("interior", "accessible_route_feet")]),
  question("outlet_attic_exterior_wall", [option("interior", "accessible_route_feet")]),
  distance("accessible_route_feet"),
  question("outlet_install_method", [option("concealed", "concealed_route_feet")]),
  distance("concealed_route_feet"),
]);
const outletAnswers = {
  [CONDITIONAL_ESTIMATE_KEY]: "outlet_accessible_side",
  below_above_access: "has_access",
  outlet_accessible_side: "unsure",
  outlet_accessible_exterior_wall: "interior",
  accessible_route_feet: "8",
};
const missing = planConditionalEstimate(outlet, outletAnswers);
assert.equal(missing.kind, "QUESTION");
assert.equal(missing.question.key, "concealed_route_feet");
const complete = planConditionalEstimate(outlet, { ...outletAnswers, concealed_route_feet: "15", concealed_route_feet_doorway: "yes" });
assert.equal(complete.kind, "COMPLETE");
assert.deepEqual(complete.scenarios.map(({ answers }) => answers.below_above_access), ["has_access", "has_access", "no_access"]);
assert.equal(complete.scenarios[0].answers.concealed_route_feet_doorway, undefined);
assert.equal(complete.scenarios[1].answers.outlet_attic_exterior_wall, "interior");
assert.equal(complete.scenarios[2].answers.accessible_route_feet, undefined);
assert.equal(complete.scenarios[2].answers.concealed_route_feet_doorway, "yes");
assert.equal(planConditionalEstimate(outlet, { ...outletAnswers, below_above_access: "no_access" }).kind, "UNAVAILABLE");

const lighting = service("new-ceiling-light", [
  question("access", [option("attic", "distance"), option("finished", "distance"), unsure]),
  distance("distance"),
]);
const lightingAnswers = { [CONDITIONAL_ESTIMATE_KEY]: "access", access: "unsure", distance: "10" };
const lightPlan = planConditionalEstimate(lighting, lightingAnswers);
assert.equal(lightPlan.kind, "COMPLETE");
assert.deepEqual(lightPlan.scenarios.map(({ answers }) => answers), [{ access: "attic", distance: "10" }, { access: "finished", distance: "10" }]);
assert.equal(planConditionalEstimate(lighting, { ...lightingAnswers, distance: "__unknown__" }).kind, "UNAVAILABLE");

const plumbing = service("replace-faucet", [
  question("connections", [option("standard"), option("needs_adapters"), unsure]),
]);
assert.equal(planConditionalEstimate(plumbing, { [CONDITIONAL_ESTIMATE_KEY]: "connections", connections: "unsure" }).kind, "COMPLETE");
assert.equal(canStartConditionalEstimate({ ...plumbing, bookingType: "REMOTE_QUOTE" }, "connections", "unsure"), false);

const ethernet = service("new-ethernet-line", [
  question("new-ethernet-line_route_access", [option("accessible", "new-ethernet-line_distance"), option("finished", "new-ethernet-line_distance"), unsure]),
  question("new-ethernet-line_distance", [option("under_25"), option("26_to_50"), option("51_to_75"), option("over_75_or_unsure", null, "PHOTO_REVIEW")]),
]);
const ethernetAnswers = { [CONDITIONAL_ESTIMATE_KEY]: "new-ethernet-line_route_access", "new-ethernet-line_route_access": "unsure", "new-ethernet-line_distance": "12.5" };
const ethernetPlan = planConditionalEstimate(ethernet, ethernetAnswers);
assert.equal(ethernetPlan.kind, "COMPLETE");
assert(ethernetPlan.scenarios.every(({ answers }) => answers["new-ethernet-line_distance"] === "12.5"));
assert.equal(planConditionalEstimate(ethernet, { ...ethernetAnswers, "new-ethernet-line_distance": "76" }).kind, "UNAVAILABLE");

const nested = service("adjust-fixture", [
  question("mount", [option("wall", "surface"), option("existing"), unsure]),
  question("surface", [option("drywall"), option("masonry"), unsure]),
]);
const nestedPlan = planConditionalEstimate(nested, { [CONDITIONAL_ESTIMATE_KEY]: "mount", mount: "unsure", surface: "unsure" });
assert.equal(nestedPlan.kind, "COMPLETE");
assert.equal(nestedPlan.scenarios.length, 3);
assert.equal(nestedPlan.scenarios[0].answers.surface, undefined);

const incompatible = service("install-appliance", [
  question("supply", [option("existing"), option("new_circuit", null, "REROUTE_SERVICE"), unsure]),
]);
assert.equal(canStartConditionalEstimate(incompatible, "supply", "unsure"), false);
const unsupported = service("mount-fixture", [question("wall", [option("drywall"), option("stone", null, "PHOTO_REVIEW"), unsure])]);
assert.equal(canStartConditionalEstimate(unsupported, "wall", "unsure"), false);

const surface = {
  ...question(TILE_OUTLET_SURFACE, [
    option("drywall", "accessible_route_feet"), option("other_finish", null, "PHOTO_REVIEW"), unsure,
  ]),
  helpText: null,
};
const wallQuestions = outletQuestionsWithTileChoice("new-120v-outlet", [
  { ...surface, options: surface.options.map((entry) => ({ ...entry, id: entry.value })) },
  { ...distance("accessible_route_feet"), helpText: null, options: [{ ...option("__number__"), id: "distance" }] },
]);
assert.deepEqual(wallQuestions[0].options.map(({ value }) => value), ["drywall", "tile", "other_finish", "unsure"]);

const tileService = { ...outlet, pricingMethod: "DERIVED_RESOLVED_SCOPE", questions: wallQuestions };
const wallAnswers = { [CONDITIONAL_ESTIMATE_KEY]: TILE_OUTLET_SURFACE, accessible_route_feet: "8", [TILE_OUTLET_OPENINGS]: "2" };
for (const value of ["tile", "other_finish", "unsure"]) {
  assert.equal(canStartConditionalEstimate(tileService, TILE_OUTLET_SURFACE, value), true);
  assert.equal(canStartConditionalEstimate({ ...tileService, pricingMethod: "LEGACY" }, TILE_OUTLET_SURFACE, value), false);
  const answers = { ...wallAnswers, [TILE_OUTLET_SURFACE]: value };
  assert.equal(planConditionalEstimate(tileService, { [CONDITIONAL_ESTIMATE_KEY]: TILE_OUTLET_SURFACE, [TILE_OUTLET_SURFACE]: value }).kind, "QUESTION");
  const plan = planConditionalEstimate(tileService, answers);
  assert.equal(plan.kind, "COMPLETE");
  assert.deepEqual(plan.scenarios.map(({ tileCleanup }) => tileCleanup), [value === "tile" ? "low" : undefined, "high"]);
  assert(plan.scenarios.every(({ answers }) => answers[TILE_OUTLET_OPENINGS] === "2"));
}
assert.equal(canStartConditionalEstimate(tileService, TILE_OUTLET_SURFACE, "drywall"), false);

const decisions = TILE_OUTLET_TASKS.map(({ key, minutes }) => ({
  operationKey: key, hoursPerUnit: minutes / 60, source: "DIRECT" as const,
  basis: { method: "DIRECT_ENTRY" as const, scenarioKeys: [] },
}));
assert.deepEqual(validateOperationDecisions("electrical", decisions), decisions);
assert.throws(() => validateOperationDecisions("electrical", decisions.slice(0, 3)), /all four/);
assert.throws(() => validateOperationDecisions("electrical", [...decisions.slice(0, 3), { ...decisions[3], hoursPerUnit: 0 }]), /upper cleanup/);
for (const [openings, low, high] of [[1, 20, 25], [2, 25, 30], [3, 30, 35]]) {
  const hours = tileOutletLaborHours(openings, decisions);
  assert(hours);
  assert.deepEqual([Math.round(hours.low * 60), Math.round(hours.high * 60)], [low, high]);
}
assert.equal(tileOutletLaborHours(1, []), null);
assert.equal(tileOutletLaborHours(0, decisions), null);

const realQuestion = (q: ReturnType<typeof question>) => ({
  ...q, helpText: null,
  options: q.options.map((o) => ({ ...o, id: `${q.key}-${o.value}` })),
});
const height = realQuestion(question("fixture_height", [
  ...["under_10", "11_12", "13_14"].map((value) => option(value, "height_route")),
  option("over_14_or_unsure", null, "REMOTE_QUOTE"),
]));
const heightQuestions = questionsWithFixtureHeightEstimate([
  height, realQuestion(question("height_route", [option("direct")])),
]);
const heightService = service("new-ceiling-light", heightQuestions);
assert(heightQuestions[0].options.some(({ value, nextQuestionId }) => value === "check_height_limit" && nextQuestionId === heightQuestions.at(-1)?.id));
assert.deepEqual(heightQuestions[0].options.find(({ value }) => value === "over_14_or_unsure")?.routeAction, "REMOTE_QUOTE");
const heightAnswers = { fixture_height: "check_height_limit", [FIXTURE_HEIGHT_LIMIT_KEY]: FIXTURE_HEIGHT_WITHIN_LIMIT,
  [CONDITIONAL_ESTIMATE_KEY]: FIXTURE_HEIGHT_LIMIT_KEY, height_route: "direct" };
const heightPlan = planConditionalEstimate(heightService, heightAnswers);
assert.equal(heightPlan.kind, "COMPLETE");
assert.deepEqual(heightPlan.scenarios.map(({ answers }) => answers.fixture_height), ["under_10", "11_12", "13_14"]);
assert.equal(planConditionalEstimate(heightService, { ...heightAnswers, fixture_height: "under_10" }).kind, "UNAVAILABLE");
assert.equal(planConditionalEstimate(heightService, { ...heightAnswers, [FIXTURE_HEIGHT_LIMIT_KEY]: "cannot_confirm" }).kind, "UNAVAILABLE");

for (const [key, accepted] of [["garage_emt_route_obstacles", "clear"], ["garage_finished_route_confirm", "accept"]]) {
  const garage = service("garage-door-opener-outlet", questionsWithFixtureHeightEstimate([
    { ...height, options: height.options.map((o) => ({ ...o, nextQuestionId: o.nextQuestionId ? key : null })) },
    realQuestion(question(key, [
      { ...option(accepted, null, "PHOTO_REVIEW"), photosBlockBooking: false },
      { ...option("review_first", null, "PHOTO_REVIEW"), photosBlockBooking: true },
    ])),
  ]));
  const clearAnswers = { ...heightAnswers, [key]: accepted };
  const clearGarage = planConditionalEstimate(garage, clearAnswers);
  assert.equal(clearGarage.kind, "COMPLETE");
  assert.deepEqual(clearGarage.scenarios.map(({ answers }) => answers.fixture_height), ["under_10", "11_12", "13_14"]);
  assert(clearGarage.scenarios.every(({ answers }) => answers[key] === accepted));
  assert.equal(planConditionalEstimate(garage, { ...clearAnswers, [key]: "review_first" }).kind, "UNAVAILABLE");
  assert.equal(planConditionalEstimate({ ...garage, slug: "another-service" }, clearAnswers).kind, "UNAVAILABLE");
}

const concealedWall = service("new-120v-outlet", [
  question("concealed_wall_surface", [option("drywall", "obstacles"), option("tile", null, "PHOTO_REVIEW"), option("stone", null, "PHOTO_REVIEW"), unsure]),
  question("obstacles", [option("clear")]),
]);
const concealedPlan = planConditionalEstimate({ ...concealedWall, pricingMethod: "DERIVED_RESOLVED_SCOPE" }, {
  [CONDITIONAL_ESTIMATE_KEY]: "concealed_wall_surface", concealed_wall_surface: "unsure", obstacles: "clear",
});
assert.equal(concealedPlan.kind, "COMPLETE");
assert.deepEqual(concealedPlan.scenarios.map(({ tileCleanup }) => tileCleanup), [undefined, "high"]);
assert(!canStartConditionalEstimate({ ...concealedWall, pricingMethod: "DERIVED_RESOLVED_SCOPE" }, "concealed_wall_surface", "stone"));

const distanceQuestion = { ...question("concealed_route_feet", [
  { ...option("short"), numberAtLeast: 1, numberAtMost: 20 },
  { ...option("long", null, "PHOTO_REVIEW"), numberAtLeast: 20, numberAtLeastExclusive: true, numberAtMost: 50 },
  { ...option("__unknown__", null, "PHOTO_REVIEW"), photosBlockBooking: true },
], "NUMBER"), numberAllowsDecimal: false };
assert.deepEqual(roughRouteDistanceBands(distanceQuestion).map(({ value }) => value), ["rough_distance_1_10", "rough_distance_11_20"]);
const roughService = service("new-120v-outlet", [distanceQuestion]);
const roughPlan = planConditionalEstimate(roughService, {
  [CONDITIONAL_ESTIMATE_KEY]: distanceQuestion.key, [distanceQuestion.key]: "rough_distance_11_20",
});
assert.equal(roughPlan.kind, "COMPLETE");
assert.deepEqual(roughPlan.scenarios.map(({ answers }) => answers[distanceQuestion.key]), ["11", "20"]);
assert(!canStartConditionalEstimate(roughService, distanceQuestion.key, "rough_distance_21_35"));

const fan = service("replace-bathroom-exhaust-fan", [
  question("fan_housing_standard", [option("standard", "fan_access"), option("different", null, "PHOTO_REVIEW"), { ...unsure, photosBlockBooking: true }]),
  question("fan_access", [option("normal")]),
]);
const fanPlan = planConditionalEstimate(fan, { [CONDITIONAL_ESTIMATE_KEY]: "fan_housing_standard",
  fan_housing_standard: "unsure", fan_access: "normal" });
assert.equal(fanPlan.kind, "COMPLETE");
assert.deepEqual(fanPlan.scenarios.map(({ bathFanAdaptation }) => bathFanAdaptation), [undefined, true]);
assert.equal(bathFanFitLaborHours([]), null);
assert.equal(bathFanFitLaborHours(BATH_FAN_FIT_LABOR_KEYS.map((operationKey) => ({ operationKey, hoursPerUnit: 0.25 }))), 0.5);
assert(hasUncertainAnswer({ fixture_height_limit: "cannot_confirm" }));
assert(hasUncertainAnswer({ distance: "__unknown__" }));
assert(!hasUncertainAnswer({ fixture_height: "over_14", material: "masonry" }));

async function verifyFanFitEstimate() {
  const settings = { crewHourRateCents: 20000, electricianHourRateCents: 18000, primaryMinimumCents: 30000,
    roundingIncrementCents: 100, defaultPermitAdminCents: 0 };
  const prepared = {
    ...fan,
    contractorId: "fixture", materialCostResolved: true, isPrimaryEligible: true,
    pricingMethod: "LEGACY_PUBLISHED", basePrice: 40000, whileWeThereBasePrice: 35000,
    estimatedMinutes: 90, requiresTechCount: 1,
    questions: fan.questions.map((q) => ({ ...q, options: q.options.map((o) => ({
      ...o, components: [], photoGroups: [], conditionalDisclaimers: [], requiredPhotoLabels: [],
    })) })),
  } as unknown as Parameters<typeof resolveRouteWithDerivedPricing>[1];
  let decisions = BATH_FAN_FIT_LABOR_KEYS.map((operationKey) => ({ operationKey, hoursPerUnit: 0.25 }));
  const db = {
    contractor: { findUnique: async () => ({ pricingStrategy: "FLAT_RATE" }) },
    contractorLaborOperationDecision: { findMany: async () => decisions },
  } as unknown as PrismaClient;
  const answers = { [CONDITIONAL_ESTIMATE_KEY]: "fan_housing_standard", fan_housing_standard: "unsure", fan_access: "normal" };
  const estimate = await resolveRouteWithDerivedPricing(db, prepared, answers, true, settings);
  assert.equal(estimate.status, "PRICED");
  assert.equal(estimate.conditionalEstimate?.low.priceCents, 40000);
  assert.equal(estimate.conditionalEstimate?.high.priceCents, 49000);
  assert.equal(estimate.config.estimatedMinutes, 120);
  decisions = [];
  assert.equal((await resolveRouteWithDerivedPricing(db, prepared, answers, true, settings)).status, "REVIEW");
}

async function verifyTileEndpoints() {
  const settings = { crewHourRateCents: 20000, electricianHourRateCents: 18000, primaryMinimumCents: 100000,
    roundingIncrementCents: 100, defaultPermitAdminCents: 0 };
  const standardLabor = ELECTRICAL_ATOMIC_LABOR_OPERATIONS.map(({ key }) => ({
    operationKey: key, hoursPerUnit: 0.01, source: "DIRECT",
  }));
  const fixtures = [
    { slug: "dedicated-120v-circuit-outlet", accessKey: "dedicated_route_access", answers: {
      dedicated_route_access: "finished", dedicated_distance: "10", dedicated_finish_ack: "accepted",
      dedicated_equipment: "fridge_freezer",
    } },
    { slug: "electric-fireplace-circuit", accessKey: "fireplace_route_access", answers: {
      fireplace_route_access: "unfinished_basement", fireplace_distance: "under_25",
      fireplace_wall: FIREPLACE_TILE_WALL, fireplace_connection: "standard_plug", fireplace_amperage: "15a",
    } },
    ...["new-ethernet-line", "new-coax-line"].map((slug) => ({
      slug, accessKey: `${slug}_route_access`,
      answers: { [`${slug}_route_access`]: "accessible", [`${slug}_distance`]: "10" },
    })),
  ];
  for (const { slug, accessKey, answers: fixtureAnswers } of fixtures) {
    const answers = fixtureAnswers as Record<string, string>;
    const pkg = circuitPackageFor(slug, answers);
    assert(pkg, slug);
    const isLowVoltage = slug === "new-ethernet-line" || slug === "new-coax-line";
    const distanceKey = `${slug}_distance`;
    const routeOptions = [...new Set([answers[accessKey], "accessible", "finished"])]
      .map((value) => option(value, isLowVoltage ? distanceKey : null));
    const routeQuestions = [question(accessKey, [...routeOptions, unsure])];
    if (isLowVoltage) routeQuestions.push(distance(distanceKey));
    const service = {
      ...outlet, id: slug, slug, contractorId: "fixture", pricingMethod: "DERIVED_RESOLVED_SCOPE",
      materialCostResolved: true, isPrimaryEligible: true, materialMultiplier: null, permitAdminCents: null,
      otherDirectCostCents: null, requiresTechCount: 1,
      questions: routeQuestions.map((q) => ({
        ...q,
        options: q.options.map((o) => ({ ...o, components: [], photoGroups: [], conditionalDisclaimers: [], requiredPhotoLabels: [] })),
      })),
    } as unknown as Parameters<typeof resolveRouteWithDerivedPricing>[1];
    let approval: { approvedBasisFingerprint: string } | null = null;
    let tileDecisions = decisions;
    const db = {
      contractor: { findUnique: async () => ({ pricingStrategy: "FLAT_RATE" }) },
      pricingSettings: { findUnique: async () => settings },
      contractorDerivedPricingApproval: { findUnique: async () => approval },
      contractorLaborOperationDecision: { findMany: async (args: { where: { operationKey?: unknown } }) =>
        args.where.operationKey ? tileDecisions : standardLabor },
      contractorPolicyValue: {
        findFirst: async () => ({ boundaries: [25, 50], resolvedAt: new Date(0) }),
        findMany: async () => [
          { key: CONCEALED_ROUTE_POLICY_KEYS.slackPerTermination, measurement: 1, resolvedAt: new Date(0) },
          { key: CONCEALED_ROUTE_POLICY_KEYS.supportSpacing, measurement: 4, resolvedAt: new Date(0) },
          { key: CONCEALED_ROUTE_POLICY_KEYS.supportAtEachTermination, choice: "YES", resolvedAt: new Date(0) },
        ],
      },
      contractorMaterial: { findMany: async () => [...new Set([...pkg.materialRoles, "NM_CABLE_SUPPORT"])].map((key) => ({ canonicalMaterial: { key }, unitCostCents: 100 })) },
    } as unknown as PrismaClient;
    const standard = await calculateCircuitPackage(db, service, answers, true, false);
    assert.equal(standard.kind, "PRICED", slug);
    approval = { approvedBasisFingerprint: standard.basisFingerprint };
    const tileAnswers = { ...answers, [TILE_ENDPOINT_OPENINGS]: "1" };
    const tile = await resolveRouteWithDerivedPricing(db, service, tileAnswers, true, settings);
    assert.equal(tile.status, "PRICED", slug);
    assert(tile.conditionalEstimate, slug);
    assert.equal(tile.conditionalEstimate.low.priceCents - standard.totalCents, 6000, slug);
    assert.equal(tile.conditionalEstimate.high.priceCents - standard.totalCents, 7500, slug);
    assert.equal(tile.config.estimatedMinutes, standard.estimatedMinutes + 25, slug);
    assert.equal(tile.priceCents, tile.conditionalEstimate.high.priceCents);
    const twoOpenings = await resolveRouteWithDerivedPricing(db, service, { ...tileAnswers, [TILE_ENDPOINT_OPENINGS]: "2" }, true, settings);
    assert.equal(twoOpenings.status, "PRICED");
    assert.equal(twoOpenings.priceCents - tile.priceCents, 1500, slug);
    assert(replaySupplementalAnswerKeys({ key: accessKey }).includes(TILE_ENDPOINT_OPENINGS), slug);
    if (slug === "dedicated-120v-circuit-outlet") {
      const endpoints = dedicatedCircuitPriceRangeAnswers(tileAnswers);
      assert.equal(endpoints.low[TILE_ENDPOINT_OPENINGS], "1");
      assert.equal(endpoints.high[TILE_ENDPOINT_OPENINGS], "1");
      const open = await resolveRouteWithDerivedPricing(db, service, endpoints.low, true, settings);
      assert.equal(open.status, "PRICED", "reason" in open ? open.reason : slug);
      assert(open.conditionalEstimate);
    }
    if (isLowVoltage) {
      const uncertain = await resolveRouteWithDerivedPricing(db, service, {
        ...tileAnswers, [accessKey]: "unsure", [CONDITIONAL_ESTIMATE_KEY]: accessKey,
      }, true, settings);
      assert.equal(uncertain.status, "PRICED");
      assert(uncertain.conditionalEstimate?.low.label.includes("shorter cleanup"));
      assert(uncertain.conditionalEstimate?.high.label.includes("longer cleanup"));
    }
    tileDecisions = [];
    const missingTile = await resolveRouteWithDerivedPricing(db, service, tileAnswers, true, settings);
    assert.notEqual(missingTile.status, "PRICED", slug);
  }
}

Promise.all([verifyTileEndpoints(), verifyFanFitEstimate()]).then(() => {
  console.log("Conditional estimates cover both priced outcomes and apply shared tile labor to dedicated outlets, Ethernet and coax.");
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
