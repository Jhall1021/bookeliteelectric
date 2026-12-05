import { QUAD_OUTLET_WALL } from "./quadOutlet";

export const TILE_OUTLET_SURFACE = "outlet_accessible_wall_surface";
export const CONCEALED_TILE_OUTLET_SURFACE = "concealed_wall_surface";

export function isTileOutletSurfaceQuestion(key: string): boolean {
  return key === TILE_OUTLET_SURFACE || key === CONCEALED_TILE_OUTLET_SURFACE || key === QUAD_OUTLET_WALL;
}

export const TILE_OUTLET_OPENINGS = "outlet_tile_openings";

export const FIREPLACE_TILE_WALL = "tile_over_hollow";
export const TILE_ENDPOINT_OPENINGS = "tile_endpoint_openings";

const TILE_ENDPOINT_ACCESS_KEYS: Readonly<Record<string, string>> = {
  "dedicated-120v-circuit-outlet": "dedicated_route_access",
  "electric-fireplace-circuit": "fireplace_route_access",
  "new-ethernet-line": "new-ethernet-line_route_access",
  "new-coax-line": "new-coax-line_route_access",
};

export function supportsTileEndpoint(slug: string): boolean {
  return Object.hasOwn(TILE_ENDPOINT_ACCESS_KEYS, slug);
}

export function tileEndpointAnswerKeys(questionKey: string): readonly string[] {
  return Object.values(TILE_ENDPOINT_ACCESS_KEYS).includes(questionKey) ? [TILE_ENDPOINT_OPENINGS] : [];
}

export function requestsTileEndpointEstimate(slug: string, answers: Record<string, string | undefined>): boolean {
  return supportsTileEndpoint(slug) && (Object.hasOwn(answers, TILE_ENDPOINT_OPENINGS)
    || (slug === "electric-fireplace-circuit" && answers.fireplace_wall === FIREPLACE_TILE_WALL));
}

export function isTileOutletEstimateSurface(value: string | undefined): boolean {
  return value === "tile" || value === "other_finish" || value === "unsure";
}

export const TILE_OUTLET_TASKS = [
  { key: "ELEC_TILE_OUTLET_SETUP", name: "Set up for cutting tile", minutes: 10, per: "job" },
  { key: "ELEC_TILE_OUTLET_CUT", name: "Cut one outlet or jack opening in tile", minutes: 5, per: "opening" },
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

export function outletQuestionsWithTileChoice<Q extends { key: string; helpText: string | null; options: readonly TileOption[] }>(
  slug: string, questions: Q[], pricingMethod?: string,
): Q[] {
  if (slug === "electric-fireplace-circuit" && pricingMethod === "DERIVED_RESOLVED_SCOPE") {
    return questions.map((question) => question.key === "fireplace_wall" ? {
      ...question,
      helpText: "Choose the surface at the new outlet opening.",
      options: question.options.flatMap((option) => option.value === "ordinary_drywall" ? [
        option,
        { ...option, id: `${option.id}-tile`, value: FIREPLACE_TILE_WALL, label: "Tile over a hollow wall" },
      ] : option.value === "specialty_or_unsure" ? [
        { ...option, label: "Stone, brick, a specialty surround, or I’m not sure" },
      ] : [option]),
    } : question);
  }
  if (slug !== "new-120v-outlet") return questions;
  return questions.map((question) => {
    if (question.key === CONCEALED_TILE_OUTLET_SURFACE && pricingMethod === "DERIVED_RESOLVED_SCOPE") {
      return {
        ...question,
        helpText: "Choose the finish at the new outlet. The tile estimate covers a standard outlet opening in tile over a hollow wall.",
        options: question.options.map((option) => option.value === "tile"
          ? { ...option, label: "Tile over a hollow wall" }
          : option),
      };
    }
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
