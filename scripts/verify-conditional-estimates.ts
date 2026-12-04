import assert from "node:assert/strict";
import { outletQuestionsWithTileChoice, TILE_OUTLET_OPENINGS, TILE_OUTLET_SURFACE, TILE_OUTLET_TASKS, tileOutletLaborHours } from "../lib/electrical/tileOutletLabor";
import { validateOperationDecisions } from "../lib/laborCalibrationPersistence";
import { canStartConditionalEstimate, CONDITIONAL_ESTIMATE_KEY, planConditionalEstimate } from "../lib/conditionalEstimate";

function option(value: string, nextQuestionId: string | null = null, routeAction = nextQuestionId ? "CONTINUE" : "RESOLVE_INSTANT") {
  return { value, label: value, nextQuestionId, routeAction, numberAtLeast: null, numberAtMost: null };
}

const unsure = option("unsure", null, "PHOTO_REVIEW");
const question = (key: string, options: ReturnType<typeof option>[], inputType = "SINGLE_SELECT") =>
  ({ id: key, key, prompt: key, inputType, options, numberMin: 1, numberMax: 50 });
const distance = (key: string) => question(key, [option("__number__")], "NUMBER");
const service = (slug: string, questions: ReturnType<typeof question>[]) => ({ slug, bookingType: "ADJUSTED", questions });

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

console.log("Conditional estimates cover both priced outcomes, ask only for missing facts, and keep measurements within their own routes.");
