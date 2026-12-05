import type { LaborOperation, LaborRecipe } from "../laborOperations";

export const QUAD_OUTLET_SLUG = "upgrade-duplex-to-quad-outlet";
export const QUAD_OUTLET_NAME = "Convert an Existing Outlet to a Quad Outlet";
export const QUAD_OUTLET_CONDITION = "quad_outlet_condition";
export const QUAD_OUTLET_WALL = "quad_outlet_wall_surface";
export const QUAD_OUTLET_COMPONENT = "ELEC_QUAD_OUTLET_UPGRADE";

const tasks = [
  ["ELEC_QUAD_ISOLATE_REMOVE_RECEPTACLE", "Disconnect and remove the existing outlet", "Make the existing circuit safe and remove one duplex receptacle.", "Removing the box.", 1],
  ["ELEC_QUAD_REMOVE_EXISTING_BOX", "Remove the existing single-gang box", "Free the existing wiring and remove the old box.", "Extending or repairing the existing wiring.", 1],
  ["ELEC_QUAD_ENLARGE_DRYWALL_OPENING", "Enlarge the drywall opening", 'Cut about 2" × 4" next to the existing opening for a two-gang box.', "Cutting tile or repairing and painting the surrounding finish.", 1],
  ["ELEC_QUAD_FIT_TWO_GANG_BOX", "Fit a two-gang old-work box", "Secure the new box in the prepared opening and bring the existing wiring into it.", "Cutting the opening or running a new circuit.", 1],
  ["ELEC_QUAD_INSTALL_DUPLEX", "Wire and install one duplex receptacle", "Terminate, bond and secure one of the two receptacles.", "Installing the shared cover or testing the finished assembly.", 2],
  ["ELEC_QUAD_INSTALL_COVER", "Install the shared quad cover plate", "Install one plate over both duplex receptacles.", "Installing or wiring the receptacles.", 1],
  ["ELEC_QUAD_TEST_AND_CLEAN", "Test the quad outlet and clean up", "Restore power, test all four sockets and clean up ordinary job debris.", "Tile cutting setup or tile dust cleanup.", 1],
] as const;

export const QUAD_OUTLET_OPERATIONS: LaborOperation[] = tasks.map(([key, name, includes, excludes]) => ({
  key, trade: "electrical", name, unit: "each", includes, excludes,
  referenceLaborHours: null, referenceStatus: "NONE", evidence: [],
}));

export const QUAD_OUTLET_RECIPE: LaborRecipe = {
  key: "ELECTRICAL_QUAD_OUTLET_UPGRADE",
  trade: "electrical",
  appliesTo: [QUAD_OUTLET_SLUG, QUAD_OUTLET_COMPONENT],
  lines: tasks.map(([operationKey, , , , value]) => ({ operationKey, quantity: { kind: "constant", value } })),
};

export const QUAD_OUTLET_MATERIALS = [
  { key: "BOX_OLD_WORK_2G", name: "Two-gang old-work electrical box", quantity: 1 },
  { key: "RECEPTACLE_STANDARD", quantity: 2 },
  { key: "WALL_PLATE_DUPLEX_2G", name: "Two-gang duplex outlet cover plate", quantity: 1 },
  { key: "CONSUMABLES_SMALL", quantity: 1 },
] as const;
