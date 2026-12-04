import { doorwayAnswerKey } from "./electrical/doorwayRouting";
import { DEDICATED_HOME_ANSWER_KEYS } from "./electrical/dedicatedHomeProfile";
import { STAIR_WALK_ROUTE_ANSWER_KEYS } from "./electrical/stairWalk";
import { TILE_OUTLET_OPENINGS, tileEndpointAnswerKeys } from "./electrical/tileOutletLabor";
import {
  routeEndExteriorAnswerKey, routeExteriorAnswerKey, routeSectionsAnswerKey, routeStartExteriorAnswerKey,
} from "./electrical/mixedRouteSections";

export function replaySupplementalAnswerKeys(question: { key: string }): readonly string[] {
  const { key } = question;
  const keys = [doorwayAnswerKey(key), ...tileEndpointAnswerKeys(key)];
  if (key === "dedicated_route_access") {
    keys.push(...Object.values(DEDICATED_HOME_ANSWER_KEYS), "dedicated_route_walk", ...STAIR_WALK_ROUTE_ANSWER_KEYS);
  }
  if (["dedicated_distance", "new-coax-line_distance", "new-ethernet-line_distance"].includes(key)) {
    keys.push(routeSectionsAnswerKey(key), routeExteriorAnswerKey(key), routeStartExteriorAnswerKey(key), routeEndExteriorAnswerKey(key));
  }
  if (key === "concealed_route_feet") keys.push("concealed_route_obstacles");
  if (key === "accessible_route_feet") keys.push(TILE_OUTLET_OPENINGS);
  return keys;
}
