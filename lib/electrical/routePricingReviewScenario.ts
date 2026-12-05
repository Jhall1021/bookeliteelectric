import { SURFACE_KEYS } from "../../prisma/_surfaceRouteModule";
import { FINISHED_KEYS } from "../../prisma/_finishedWallModule";
import { CEILING_FAN_FINISHED_KEYS } from "../../prisma/_ceilingFanFinishedRouteModule";

import { QUAD_OUTLET_CONDITION, QUAD_OUTLET_SLUG, QUAD_OUTLET_WALL } from "./quadOutlet";

export type RoutePricingReviewScenario = {
  serviceSlug: string;
  label: string;
  scope: string;
  answers: Record<string, string>;
};

const straightSurfaceAnswers: Record<string, string> = {
  [SURFACE_KEYS.feet]: "10",
  [SURFACE_KEYS.sameWall]: "yes",
  [SURFACE_KEYS.doorBetween]: "no",
  [SURFACE_KEYS.surface]: "drywall",
  [SURFACE_KEYS.obstacles]: "clear",
};

export const NEW_OUTLET_REVIEW_ROUTE = { feet: 31, inside: 0, outside: 0, flat: 0 } as const;
export const NEW_OUTLET_REVIEW_ANSWERS: Record<string, string> = {
  outlet_load_type: "everyday",
  outlet_power_source: "tap_existing",
  [FINISHED_KEYS.backToBack]: "no",
  below_above_access: "no_access",
  outlet_install_method: "surface",
  [SURFACE_KEYS.feet]: String(NEW_OUTLET_REVIEW_ROUTE.feet),
  [SURFACE_KEYS.sameWall]: "yes",
  [SURFACE_KEYS.doorBetween]: "no",
  [SURFACE_KEYS.surface]: "drywall",
  [SURFACE_KEYS.obstacles]: "clear",
};

const scenarios: Record<string, RoutePricingReviewScenario> = {
  [QUAD_OUTLET_SLUG]: {
    serviceSlug: QUAD_OUTLET_SLUG,
    label: "Existing duplex to quad outlet in drywall",
    scope: "One existing duplex outlet converted to four sockets in the same location, using the existing wiring.",
    answers: { [QUAD_OUTLET_CONDITION]: "standard", [QUAD_OUTLET_WALL]: "drywall" },
  },
  "new-120v-outlet": {
    serviceSlug: "new-120v-outlet",
    label: `${NEW_OUTLET_REVIEW_ROUTE.feet}-foot same-wall surface route`,
    scope: "One ordinary new outlet from an existing suitable source, on clear drywall, with the two flat turns needed to leave and return to device height.",
    answers: NEW_OUTLET_REVIEW_ANSWERS,
  },
  "bidet-smart-toilet-outlet": {
    serviceSlug: "bidet-smart-toilet-outlet",
    label: `${NEW_OUTLET_REVIEW_ROUTE.feet}-foot same-wall surface route with GFCI protection`,
    scope: "One new GFCI-protected bidet or smart-toilet outlet from an existing suitable source, on clear drywall.",
    answers: NEW_OUTLET_REVIEW_ANSWERS,
  },
  "new-ceiling-fan": {
    serviceSlug: "new-ceiling-fan",
    label: "10-foot concealed finished-ceiling fan route",
    scope: "One customer-supplied ceiling fan on an ordinary 10-foot-or-lower drywall ceiling, using the conservative 16-inch framing assumption; drywall repair is excluded.",
    answers: {
      fixture_height: "under_10",
      work_area_below: "level_floor",
      attic_access: "no_access",
      fan_install_route_method: "concealed",
      [CEILING_FAN_FINISHED_KEYS.feet]: "10",
      [CEILING_FAN_FINISHED_KEYS.surface]: "drywall",
      [CEILING_FAN_FINISHED_KEYS.obstacles]: "clear",
      [CEILING_FAN_FINISHED_KEYS.confirm]: "accept",
      existing_light_source: "no",
      lighting_control: "switched_outlet",
      lighting_dimmer_upgrade: "standard",
    },
  },
  "dedicated-120v-circuit-outlet": {
    serviceSlug: "dedicated-120v-circuit-outlet",
    label: "Standard 20A dedicated circuit with up to 50 feet of accessible routing",
    scope: "One 20A dedicated circuit and receptacle through an accessible attic, basement, crawlspace or drop ceiling.",
    answers: {
      dedicated_equipment: "knows_size", dedicated_amperage: "20a_120v",
      dedicated_route_access: "unfinished_basement", dedicated_distance: "25_to_50",
      dedicated_finish_ack: "accepted",
    },
  },
  "electric-fireplace-circuit": {
    serviceSlug: "electric-fireplace-circuit",
    label: "Standard 20A plug-in fireplace circuit with up to 50 feet of accessible routing",
    scope: "One 20A 120V receptacle for a standard plug-in fireplace on ordinary drywall.",
    answers: {
      fireplace_connection: "standard_plug", fireplace_amperage: "20a",
      fireplace_wall: "ordinary_drywall", fireplace_route_access: "unfinished_basement",
      fireplace_distance: "25_to_50",
    },
  },
  "new-240v-appliance-circuit": {
    serviceSlug: "new-240v-appliance-circuit",
    label: "Standard 30A dryer circuit with up to 50 feet of accessible routing",
    scope: "One modern four-wire dryer circuit with a surface-mounted receptacle box.",
    answers: {
      appliance_240v_type: "dryer", appliance_240v_connection: "four_prong_plug",
      appliance_240v_endpoint: "surface_box", appliance_240v_route_access: "unfinished_basement",
      appliance_240v_distance: "25_to_50",
    },
  },
  "new-ethernet-line": {
    serviceSlug: "new-ethernet-line",
    label: "Cat6 network line with up to 50 feet of accessible routing",
    scope: "One Cat6 line between two wall locations through an accessible attic, basement or crawlspace, terminated and tested at both ends.",
    answers: {
      "new-ethernet-line_route_access": "accessible",
      "new-ethernet-line_distance": "26_to_50",
    },
  },
  "new-coax-line": {
    serviceSlug: "new-coax-line",
    label: "Coax line with 50 feet of accessible routing",
    scope: "One coax line between two wall locations through an accessible attic, basement or crawlspace, terminated and tested at both ends.",
    answers: {
      "new-coax-line_route_access": "accessible",
      "new-coax-line_distance": "50",
    },
  },
  "new-video-doorbell-wiring": {
    serviceSlug: "new-video-doorbell-wiring",
    label: "25-foot finished-wall video-doorbell route",
    scope: "One customer-supplied video doorbell with a new transformer and an ordinary finished-wall low-voltage route using the disclosed 16-inch framing assumption.",
    answers: { doorbell_existing: "none", doorbell_surface: "standard", doorbell_supply: "customer", doorbell_chime: "no_chime", doorbell_route_access: "finished", doorbell_route_feet: "25", doorbell_route_finish: "drywall", doorbell_route_clear: "clear" },
  },
  "new-ceiling-light": {
    serviceSlug: "new-ceiling-light",
    label: "20-foot finished-ceiling light extension",
    scope: "One customer-supplied ceiling light from a suitable existing switched-lighting source through ordinary finished drywall, using the disclosed 16-inch framing assumption.",
    answers: { fixture_height: "under_10", work_area_below: "level_floor", extension_route_access: "finished", extension_existing_switch_feet: "20", extension_route_surface: "drywall", extension_route_clear: "clear", extension_control: "existing_switch", extension_existing_location: "no" },
  },
  "new-wall-sconce": {
    serviceSlug: "new-wall-sconce",
    label: "20-foot finished-wall sconce extension",
    scope: "One customer-supplied wall sconce from a suitable existing switched-lighting source through ordinary finished drywall, using the disclosed 16-inch framing assumption.",
    answers: { fixture_height: "under_10", extension_route_access: "finished", extension_existing_switch_feet: "20", extension_route_surface: "drywall", extension_route_clear: "clear", extension_control: "existing_switch", extension_existing_location: "no" },
  },
  "recessed-lighting": {
    serviceSlug: "recessed-lighting",
    label: "Four-light, 30-foot finished-ceiling layout",
    scope: "Four canless wafer lights connected to a suitable existing switched-lighting source through ordinary finished drywall, using the disclosed 16-inch framing assumption.",
    answers: { fixture_height: "under_10", work_area_below: "level_floor", recessed_light_count: "4", extension_route_access: "finished", extension_existing_switch_feet: "30", extension_route_surface: "drywall", extension_route_clear: "clear", extension_control: "existing_switch" },
  },
  "new-exterior-lighting-locations": {
    serviceSlug: "new-exterior-lighting-locations",
    label: "20-foot finished-space exterior-light extension",
    scope: "One customer-supplied exterior light on ordinary siding, extended from a suitable existing switched-lighting source through ordinary finished drywall.",
    answers: { extension_existing_location: "no", extension_fixture_supply: "customer", extension_wall_finish: "ordinary", fixture_height: "under_10", extension_route_access: "finished", extension_existing_switch_feet: "20", extension_route_surface: "drywall", extension_route_clear: "clear", extension_control: "existing_switch" },
  },
  "level-2-ev-charger": {
    serviceSlug: "level-2-ev-charger",
    label: "Hardwired Level 2 charger with a 25-foot same-garage allowance",
    scope: "A customer-supplied hardwired charger, with the panel in the same attached garage and an accessible cable path up to 25 feet.",
    answers: {
      ev_charger_equipment: "customer_supplied_hardwired",
      ev_charger_location: "attached_garage_interior",
      ev_charger_panel_location: "same_garage",
      ev_charger_route_access: "unfinished_basement",
      ev_charger_distance: "under_25",
    },
  },
  "garage-door-opener-outlet": {
    serviceSlug: "garage-door-opener-outlet",
    label: "15-foot accessible garage-door opener outlet route",
    scope: "One garage-door opener outlet with an accessible attic or open-framing cable path of 15 feet.",
    answers: {
      fixture_height: "under_10",
      garage_opener_access: "accessible",
      accessible_route_feet: "15",
    },
  },
  ...Object.fromEntries([
    ["240v-garage-outlet", "30", "3"],
    ["240v-garage-outlet-14-30", "30", "4"],
    ["240v-garage-outlet-6-50", "50", "3"],
    ["240v-garage-outlet-14-50", "50", "4"],
  ].map(([serviceSlug, amps, prongs]) => [serviceSlug, {
    serviceSlug,
    label: `Standard ${amps}A ${prongs}-prong garage outlet with up to 25 feet of open routing`,
    scope: "One surface-mounted 240V receptacle with the panel in the same garage, open framing and confirmed adjacent breaker space.",
    answers: {
      garage_panel: "in_garage", garage_wall: "open", garage_spaces: "two_free",
      garage_amperage: `a${amps}`, [`garage_prongs_${amps}`]: `p${prongs}`,
    },
  }])),
  "surface-mounted-outlet": {
    serviceSlug: "surface-mounted-outlet",
    label: "10-foot same-wall surface-mounted outlet route",
    scope: "One outlet from an existing suitable source, on clear drywall, with two inferred flat turns.",
    answers: straightSurfaceAnswers,
  },
  "surface-mounted-switch": {
    serviceSlug: "surface-mounted-switch",
    label: "10-foot same-wall surface-mounted switch route",
    scope: "One switch endpoint from an existing suitable source, on clear drywall, with two inferred flat turns.",
    answers: straightSurfaceAnswers,
  },
  "surface-mounted-fixture-box": {
    serviceSlug: "surface-mounted-fixture-box",
    label: "10-foot same-wall powered fixture-box route",
    scope: "One powered fixture box from an existing suitable source, on clear drywall, with two inferred flat turns and no decorative fixture installation.",
    answers: straightSurfaceAnswers,
  },
};

export function routePricingReviewScenario(serviceSlug: string): RoutePricingReviewScenario | null {
  return scenarios[serviceSlug] ?? null;
}

export const ROUTE_PRICING_REVIEW_SERVICE_SLUGS = Object.freeze(Object.keys(scenarios).sort());
