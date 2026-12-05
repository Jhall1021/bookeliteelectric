export const BATH_FAN_FIT_KEY = "fan_housing_standard";

export const BATH_FAN_FIT_LABOR_KEYS = [
  "ELEC_ADAPT_BATH_FAN_HOUSING",
  "ELEC_ADAPT_BATH_FAN_DUCT",
] as const;

export function bathFanFitLaborHours(decisions: readonly { operationKey: string; hoursPerUnit: number }[]): number | null {
  const hours = BATH_FAN_FIT_LABOR_KEYS.map((key) => decisions.find((decision) => decision.operationKey === key)?.hoursPerUnit ?? NaN);
  if (!hours.every((hoursPerUnit) => Number.isFinite(hoursPerUnit) && hoursPerUnit >= 0)) return null;
  return hours.reduce((total, hoursPerUnit) => total + hoursPerUnit, 0);
}

export function supportsBathFanFitEstimate(slug: string): boolean {
  return slug === "replace-bathroom-exhaust-fan" || slug === "replace-bathroom-exhaust-fan-with-light";
}
