export const TILE_OUTLET_SURFACE = "outlet_accessible_wall_surface";
export const TILE_OUTLET_OPENINGS = "outlet_tile_openings";

export function isTileOutletEstimateSurface(value: string | undefined): boolean {
  return value === "tile" || value === "other_finish" || value === "unsure";
}

export const TILE_OUTLET_TASKS = [
  { key: "ELEC_TILE_OUTLET_SETUP", name: "Set up for cutting tile", minutes: 10, per: "job" },
  { key: "ELEC_TILE_OUTLET_CUT", name: "Cut one outlet opening in tile", minutes: 5, per: "opening" },
  { key: "ELEC_TILE_OUTLET_CLEANUP_LOW", name: "Tile cleanup, lower estimate", minutes: 5, per: "job" },
  { key: "ELEC_TILE_OUTLET_CLEANUP_HIGH", name: "Tile cleanup, upper estimate", minutes: 10, per: "job" },
] as const;

export function tileOutletLaborHours(openings: number, decisions: readonly { operationKey: string; hoursPerUnit: number }[]) {
  const byKey = new Map(decisions.map(({ operationKey, hoursPerUnit }) => [operationKey, hoursPerUnit]));
  const [setup, cut, cleanupLow, cleanupHigh] = TILE_OUTLET_TASKS.map(({ key }) => byKey.get(key) ?? NaN);
  if (!Number.isSafeInteger(openings) || openings < 1
    || ![setup, cut, cleanupLow, cleanupHigh].every((hours) => Number.isFinite(hours) && hours >= 0)
    || cleanupHigh < cleanupLow) return null;
  const common = setup + cut * openings;
  if (!Number.isFinite(common + cleanupHigh)) return null;
  return { low: common + cleanupLow, high: common + cleanupHigh };
}

type TileOption = { id: string; value: string; label: string; description?: string | null };

export function outletQuestionsWithTileChoice<Q extends { key: string; helpText: string | null; options: readonly TileOption[] }>(slug: string, questions: Q[]): Q[] {
  if (slug !== "new-120v-outlet") return questions;
  return questions.map((question) => {
    if (question.key !== TILE_OUTLET_SURFACE || question.options.some((option) => option.value === "tile")) return question;
    const other = question.options.find((option) => option.value === "other_finish");
    if (!other) return question;
    return {
      ...question,
      helpText: "Choose tile if you know it’s tile. For plaster, wood paneling, or another wall finish, choose another finish.",
      options: question.options.flatMap((option) => option === other ? [
        { ...other, id: `${other.id}-tile`, value: "tile", label: "Tile" },
        { ...other, label: "No — another finish" },
      ] : [option]),
    };
  });
}
