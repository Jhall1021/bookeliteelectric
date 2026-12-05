/** These choices describe missing information rather than a confirmed specialty condition. */
export function hasUncertainAnswer(answers: Readonly<Record<string, unknown>>): boolean {
  return Object.entries(answers).some(([key, value]) => typeof value === "string"
    && !(key === "fixture_height" && value === "over_14_or_unsure") && (
    /^(?:__unknown__|unknown|not_sure|dont_know|do_not_know|not_known|unsure(?:_\w+)?|\w+_or_unsure)$/.test(value)
    || /^rough_distance_\d+_\d+$/.test(value)
    || (key === "fixture_height" && value === "check_height_limit")
    || (key === "fixture_height_limit" && value === "cannot_confirm")
  ));
}
