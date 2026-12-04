import { parseAccessSlot, PRIMARY_SLOT, type AccessBySlot } from "./accessSlots";
import { selectNumericOption, type NumericQuestion, type RangeOption } from "./numericRouteRanges";
import { replaySupplementalAnswerKeys } from "./guidedFlowRouteAnswers";
import { legacyLowVoltageDistanceBand } from "./electrical/lowVoltageDistance";
import { TILE_OUTLET_SURFACE, isTileOutletEstimateSurface } from "./electrical/tileOutletLabor";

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

type Scenario = { label: string; overrides: Answers; tileCleanup?: "low" | "high" };
type CompletedScenario = { label: string; answers: Answers; tileCleanup?: Scenario["tileCleanup"] };
export type EstimateCondition = { label: string; priceCents: number };
export type ConditionalEstimate = { question: string; low: EstimateCondition; high: EstimateCondition; disclosures: string[] };

const MAX_SCENARIOS = 4;
const UNKNOWN = /^(unsure|unknown|not_sure|dont_know|do_not_know|not_known)$/;
const canContinueOrPrice = (option: Option) => option.routeAction === "CONTINUE"
  ? Boolean(option.nextQuestionId)
  : option.routeAction === "RESOLVE_INSTANT" || option.routeAction === "RESOLVE_ADJUSTED";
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
    const option = selectedOption(question, answer);
    if (!option) break;
    if (!stopBefore && (UNKNOWN.test(answer)
      || (question.key === TILE_OUTLET_SURFACE && scenariosFor(service, question, answer).length > 0))) return { kind: "UNKNOWN" as const, question };
    if (!canContinueOrPrice(option)) break;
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
  if (service.slug === "new-120v-outlet" && service.pricingMethod === "DERIVED_RESOLVED_SCOPE"
    && question.key === TILE_OUTLET_SURFACE && isTileOutletEstimateSurface(value)
    && question.options.some((option) => option.value === value && option.routeAction === "PHOTO_REVIEW")
    && offers(question, "drywall")) {
    const overrides = { [TILE_OUTLET_SURFACE]: "drywall" };
    return [
      value === "tile"
        ? { label: "Tile cutting with a shorter cleanup", overrides, tileCleanup: "low" }
        : { label: "A standard outlet opening can be cut", overrides },
      { label: value === "tile" ? "Tile cutting with a longer cleanup" : "The opening requires cutting tile", overrides, tileCleanup: "high" },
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
      if (!branches.length || completed.length + pending + branches.length > MAX_SCENARIOS) return { kind: "UNAVAILABLE" };
      scenarios.push(...branches.map((branch) => ({
        label: `${scenario.label} ${branch.label}`,
        overrides: { ...scenario.overrides, ...branch.overrides },
        tileCleanup: branch.tileCleanup ?? scenario.tileCleanup,
      })));
      continue;
    }
    if (result.kind !== "COMPLETE") return { kind: "UNAVAILABLE" };
    // Keep the measurement and supplements for this path only. Otherwise a
    // doorway measured for the finished route can leak into the open route.
    completed.push({ label: scenario.label, tileCleanup: scenario.tileCleanup, answers: Object.fromEntries(
      Object.entries(routeAnswers).filter(([answerKey]) => result.consumedKeys.has(answerKey)),
    ) });
  }
  return completed.length > 1 ? { kind: "COMPLETE", question: root.question.prompt, scenarios: completed } : { kind: "UNAVAILABLE" };
}
