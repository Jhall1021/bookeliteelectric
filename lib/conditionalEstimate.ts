import { BATH_FAN_FIT_KEY, supportsBathFanFitEstimate } from "./electrical/bathFanFitEstimate";
import { roughRouteDistanceBands } from "./roughRouteDistance";
import { parseAccessSlot, PRIMARY_SLOT, type AccessBySlot } from "./accessSlots";
import { selectNumericOption, type NumericQuestion, type RangeOption } from "./numericRouteRanges";
import { replaySupplementalAnswerKeys } from "./guidedFlowRouteAnswers";
import { legacyLowVoltageDistanceBand } from "./electrical/lowVoltageDistance";
import { FIXTURE_HEIGHT_LIMIT_KEY, FIXTURE_HEIGHT_WITHIN_LIMIT, fixtureHeightScenarios } from "./electrical/fixtureHeightEstimate";
import { TILE_OUTLET_SURFACE, isTileOutletSurfaceQuestion, isTileOutletEstimateSurface } from "./electrical/tileOutletLabor";

import { QUAD_OUTLET_SLUG, QUAD_OUTLET_WALL } from "./electrical/quadOutlet";

export const CONDITIONAL_ESTIMATE_KEY = "conditional_estimate_question";

type Answers = Record<string, string>;
type Option = RangeOption & {
  label: string;
  nextQuestionId: string | null;
  routeAction: string;
  accessClassification?: "ACCESSIBLE" | "FINISHED" | "UNKNOWN" | null;
  accessSlot?: string | null;
};
type Question = NumericQuestion & { id: string; prompt: string; inputType: string; options: readonly Option[] };
type Service<Q extends Question> = { slug: string; bookingType: string; pricingMethod?: string; questions: readonly Q[] };

type Scenario = { label: string; overrides: Answers; tileCleanup?: "low" | "high"; bathFanAdaptation?: true };
type CompletedScenario = { label: string; answers: Answers; tileCleanup?: Scenario["tileCleanup"]; bathFanAdaptation?: true };
export type EstimateCondition = { label: string; priceCents: number };
export type ConditionalEstimate = { question: string; low: EstimateCondition; high: EstimateCondition; disclosures: string[] };

const MAX_SCENARIOS = 4;
const MAX_COMBINED_SCENARIOS = 12;
const UNKNOWN = /^(unsure|unknown|not_sure|dont_know|do_not_know|not_known)$/;
const canContinueOrPrice = (option: Option) => option.routeAction === "CONTINUE"
  ? Boolean(option.nextQuestionId)
  : option.routeAction === "RESOLVE_INSTANT" || option.routeAction === "RESOLVE_ADJUSTED";

const isPricedGaragePrep = (slug: string, questionKey: string, option: Option) =>
  slug === "garage-door-opener-outlet"
  && (questionKey === "garage_finished_route_confirm" || questionKey === "garage_emt_route_obstacles")
  && option.routeAction === "PHOTO_REVIEW"
  && option.photosBlockBooking === false;
const offers = (question: Question | undefined, value: string) =>
  question?.options.some((option) => option.value === value && canContinueOrPrice(option));

function selectedOption(question: Question, answer: string): Option | undefined {
  if (question.inputType === "TEXT") return question.options[0];
  if (question.inputType !== "NUMBER") {
    const value = legacyLowVoltageDistanceBand(question.key, answer);
    return question.options.find((option) => option.value === answer)
      ?? question.options.find((option) => option.value === value);
  }
  const selection = selectNumericOption(question, answer);
  return selection.kind === "option" ? selection.option : undefined;
}

function walk<Q extends Question>(service: Service<Q>, answers: Answers, stopBefore?: string) {
  const byId = new Map(service.questions.map((question) => [question.id, question]));
  const visited = new Set<string>();
  const consumedKeys = new Set<string>();
  const accessBySlot: AccessBySlot = {};
  let question: Q | undefined = service.questions[0];
  while (question && !visited.has(question.id)) {
    if (question.key === stopBefore) return { kind: "TARGET" as const, question };
    visited.add(question.id);
    const answer = answers[question.key];
    if (answer === undefined) return { kind: "QUESTION" as const, question, accessBySlot };
    if (!stopBefore && answer.startsWith("rough_distance_")
      && roughRouteDistanceBands(question).some((band) => band.value === answer)) {
      return { kind: "UNKNOWN" as const, question };
    }
    const option = selectedOption(question, answer);
    if (!option) break;
    if (!stopBefore && (UNKNOWN.test(answer)
      || (isTileOutletSurfaceQuestion(question.key) && scenariosFor(service, question, answer).length > 0)
      || (question.key === FIXTURE_HEIGHT_LIMIT_KEY && answer === FIXTURE_HEIGHT_WITHIN_LIMIT))) return { kind: "UNKNOWN" as const, question };
    if (!canContinueOrPrice(option) && !isPricedGaragePrep(service.slug, question.key, option)) break;
    consumedKeys.add(question.key);
    for (const key of replaySupplementalAnswerKeys(question)) consumedKeys.add(key);
    if (option.accessClassification) {
      accessBySlot[parseAccessSlot(option.accessSlot) ?? PRIMARY_SLOT] = option.accessClassification;
    }
    if (option.routeAction !== "CONTINUE") return { kind: "COMPLETE" as const, consumedKeys };
    question = option.nextQuestionId ? byId.get(option.nextQuestionId) : undefined;
  }
  return { kind: "UNAVAILABLE" as const };
}

function scenariosFor<Q extends Question>(service: Service<Q>, question: Q, value: string): Scenario[] {
  if (value?.startsWith("rough_distance_")) {
    const band = roughRouteDistanceBands(question).find((distance) => distance.value === value);
    if (!band) return [];
    return [band.low, band.high].map((feet) => ({
      label: `About ${feet} ${feet === 1 ? "foot" : "feet"}`,
      overrides: { [question.key]: String(feet) },
    }));
  }
  if (question.key === FIXTURE_HEIGHT_LIMIT_KEY && value === FIXTURE_HEIGHT_WITHIN_LIMIT) {
    const height = service.questions.find(({ key }) => key === "fixture_height");
    if (!height || !question.options.some((option) => option.value === value && option.routeAction === "REMOTE_QUOTE")) return [];
    return fixtureHeightScenarios(height).map((option) => ({
      label: option.label,
      overrides: { fixture_height: option.value },
    }));
  }
  const quadWall = service.slug === QUAD_OUTLET_SLUG && question.key === QUAD_OUTLET_WALL;
  if ((service.slug === "new-120v-outlet" || quadWall) && service.pricingMethod === "DERIVED_RESOLVED_SCOPE"
    && isTileOutletSurfaceQuestion(question.key) && isTileOutletEstimateSurface(value)
    && (question.key === TILE_OUTLET_SURFACE || value !== "other_finish")
    && question.options.some((option) => option.value === value && option.routeAction === "PHOTO_REVIEW")
    && offers(question, "drywall")) {
    const overrides = { [question.key]: "drywall" };
    return [
      value === "tile"
        ? { label: "Tile cutting with a shorter cleanup", overrides, tileCleanup: "low" }
        : { label: quadWall ? "The opening can be enlarged in drywall" : "A standard outlet opening can be cut", overrides },
      { label: value === "tile" ? "Tile cutting with a longer cleanup" : "The opening requires cutting tile", overrides, tileCleanup: "high" },
    ];
  }
  if (supportsBathFanFitEstimate(service.slug) && question.key === BATH_FAN_FIT_KEY && UNKNOWN.test(value)
    && question.options.some((option) => option.value === value && option.routeAction === "PHOTO_REVIEW")
    && offers(question, "standard")) {
    const overrides = { [question.key]: "standard" };
    return [
      { label: "The new fan fits the existing opening and duct connection", overrides },
      { label: "The new fan needs a minor opening and duct connection adjustment", overrides, bathFanAdaptation: true },
    ];
  }
  const unknown = question.options.find((option) => option.value === value);
  if (question.inputType !== "SINGLE_SELECT" || !UNKNOWN.test(value) || !unknown
    || unknown.routeAction.startsWith("REROUTE_")) return [];

  // When the homeowner is unsure where the open path is, compare attic and
  // below-floor access with the concealed finished-wall route. The latter
  // starts at the earlier access fork in the same service tree.
  if (service.slug === "new-120v-outlet" && question.key === "outlet_accessible_side") {
    const access = service.questions.find((item) => item.key === "below_above_access");
    const method = service.questions.find((item) => item.key === "outlet_install_method");
    if (!offers(access, "has_access") || !offers(access, "no_access") || !offers(method, "concealed")
      || !offers(question, "above") || !offers(question, "below")) return [];
    return [
      { label: "The wire can run through an open basement or crawlspace.", overrides: { below_above_access: "has_access", outlet_accessible_side: "below" } },
      { label: "The wire can run through an open attic.", overrides: { below_above_access: "has_access", outlet_accessible_side: "above" } },
      { label: "The wire needs to be fished through finished walls.", overrides: { below_above_access: "no_access", outlet_install_method: "concealed" } },
    ];
  }

  if ((service.slug === "new-ethernet-line" || service.slug === "new-coax-line")
    && question.key === `${service.slug}_route_access`) {
    if (!offers(question, "accessible") || !offers(question, "finished")) return [];
    return [
      { label: "The cable can run through accessible unfinished space.", overrides: { [question.key]: "accessible" } },
      { label: "The cable needs to be fished through finished walls or ceilings.", overrides: { [question.key]: "finished" } },
    ];
  }

  const known = question.options.filter((option) => !UNKNOWN.test(option.value));
  // Only give a maximum when every named possibility is accounted for. A
  // known outcome that needs inspection, photos or a different service cannot
  // be silently removed to make the other prices look like a complete range.
  if (known.length < 2 || known.length > MAX_SCENARIOS || !known.every(canContinueOrPrice)) return [];
  return known.map((option) => ({
    label: option.label,
    overrides: { [question.key]: option.value },
  }));
}

export function canStartConditionalEstimate<Q extends Question>(service: Service<Q>, key: string, value: string): boolean {
  if (service.bookingType !== "INSTANT" && service.bookingType !== "ADJUSTED") return false;
  const question = service.questions.find((item) => item.key === key);
  return Boolean(question && scenariosFor(service, question, value).length);
}

export function requestsConditionalEstimate(answers: Record<string, string | null | undefined>): boolean {
  return typeof answers[CONDITIONAL_ESTIMATE_KEY] === "string" && Boolean(answers[CONDITIONAL_ESTIMATE_KEY]);
}

export function planConditionalEstimate<Q extends Question>(service: Service<Q>, answers: Answers):
  | { kind: "QUESTION"; question: Q; accessBySlot: AccessBySlot; label: string }
  | { kind: "COMPLETE"; question: string; scenarios: CompletedScenario[] }
  | { kind: "UNAVAILABLE" } {
  const key = answers[CONDITIONAL_ESTIMATE_KEY];
  if (!canStartConditionalEstimate(service, key, answers[key])) return { kind: "UNAVAILABLE" };
  const { [CONDITIONAL_ESTIMATE_KEY]: _, ...shared } = answers;
  const root = walk(service, shared, key);
  if (root.kind !== "TARGET") return { kind: "UNAVAILABLE" };
  const scenarios = scenariosFor(service, root.question, shared[key]);
  const completed: CompletedScenario[] = [];
  for (const [index, scenario] of scenarios.entries()) {
    const routeAnswers = { ...shared, ...scenario.overrides };
    if (service.slug === "new-120v-outlet") {
      // The same destination wall is asked about on the attic and below-floor branches.
      const wall = routeAnswers.outlet_accessible_exterior_wall ?? routeAnswers.outlet_attic_exterior_wall;
      if (wall !== undefined) {
        if (routeAnswers.outlet_attic_exterior_wall !== undefined && routeAnswers.outlet_attic_exterior_wall !== wall) return { kind: "UNAVAILABLE" };
        routeAnswers.outlet_accessible_exterior_wall = wall;
        routeAnswers.outlet_attic_exterior_wall = wall;
      }
    }
    const result = walk(service, routeAnswers);
    if (result.kind === "QUESTION") {
      return {
        ...result,
        label: key === TILE_OUTLET_SURFACE ? "Use the same route measurement for both prices." : scenario.label,
      };
    }
    if (result.kind === "UNKNOWN") {
      const branches = scenariosFor(service, result.question, routeAnswers[result.question.key]);
      const pending = scenarios.length - index - 1;
      if (!branches.length || completed.length + pending + branches.length > MAX_COMBINED_SCENARIOS) return { kind: "UNAVAILABLE" };
      scenarios.push(...branches.map((branch) => ({
        label: `${scenario.label} ${branch.label}`,
        overrides: { ...scenario.overrides, ...branch.overrides },
        tileCleanup: branch.tileCleanup ?? scenario.tileCleanup,
        bathFanAdaptation: branch.bathFanAdaptation ?? scenario.bathFanAdaptation,
      })));
      continue;
    }
    if (result.kind !== "COMPLETE") return { kind: "UNAVAILABLE" };
    // Keep the measurement and supplements for this path only. Otherwise a
    // doorway measured for the finished route can leak into the open route.
    completed.push({ label: scenario.label, tileCleanup: scenario.tileCleanup, bathFanAdaptation: scenario.bathFanAdaptation, answers: Object.fromEntries(
      Object.entries(routeAnswers).filter(([answerKey]) => result.consumedKeys.has(answerKey)),
    ) });
  }
  return completed.length > 1 ? { kind: "COMPLETE", question: root.question.prompt, scenarios: completed } : { kind: "UNAVAILABLE" };
}
