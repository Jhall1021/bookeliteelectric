import { validateNumericAnswer } from "../numericRouteRanges";

export const LEGACY_ETHERNET_FINISHED_COMPONENT = "NEW_ETHERNET_LINE_FINISHED_ROUTE";

/** Older Ethernet and coax trees use distance bands to choose the next
 * action. Keep the measured footage for the package that computes the price. */
export function legacyLowVoltageDistanceBand(questionKey: string, answer: string): string | undefined {
  if (questionKey !== "new-ethernet-line_distance" && questionKey !== "new-coax-line_distance") return undefined;
  const distance = validateNumericAnswer({
    key: questionKey, numberAllowsDecimal: true, numberMin: 1, numberMax: Number.MAX_SAFE_INTEGER,
  }, answer);
  if (distance.kind !== "number") return undefined;
  const feet = distance.value;
  if (feet <= 25) return "under_25";
  if (feet <= 50) return "26_to_50";
  if (feet <= 75) return "51_to_75";
  return "over_75_or_unsure";
}
