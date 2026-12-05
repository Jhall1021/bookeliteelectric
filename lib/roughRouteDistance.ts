import { isNumericUnknownOption, selectNumericOption, type NumericQuestion, type RangeOption } from "./numericRouteRanges";

type RouteDistanceQuestion = NumericQuestion & {
  inputType: string;
  options: readonly (RangeOption & { routeAction: string; nextQuestionId: string | null })[];
};

const questions = new Set([
  "accessible_route_feet", "concealed_route_feet", "ext_gfci_distance",
  "garage_finished_route_feet", "garage_emt_route_feet", "fan_finished_route_feet",
  "extension_existing_switch_feet", "extension_existing_fixture_feet",
  "extension_power_to_switch_feet", "extension_switch_to_fixture_feet", "doorbell_route_feet",
]);

const bands = [[1, 10], [11, 20], [21, 35], [36, 50], [51, 75], [76, 100]] as const;

export function roughRouteDistanceBands(question: RouteDistanceQuestion) {
  if (question.inputType !== "NUMBER" || !questions.has(question.key) || !question.options.some(isNumericUnknownOption)) return [];
  return bands.flatMap(([low, high]) => {
    const start = selectNumericOption(question, String(low));
    const end = selectNumericOption(question, String(high));
    if (start.kind !== "option" || end.kind !== "option" || start.option !== end.option
      || !["RESOLVE_INSTANT", "RESOLVE_ADJUSTED", "CONTINUE"].includes(start.option.routeAction)) return [];
    return [{ value: `rough_distance_${low}_${high}`, label: `${low}–${high} feet`, low, high }];
  });
}
