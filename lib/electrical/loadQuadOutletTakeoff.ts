import type { PrismaClient } from "@prisma/client";
import { computeMaterialTakeoff, type SelectedComponent } from "./materialTakeoff";
import { QUAD_OUTLET_COMPONENT, QUAD_OUTLET_MATERIALS } from "./quadOutlet";

export async function loadQuadOutletTakeoff(db: PrismaClient, contractorId: string, components: SelectedComponent[]) {
  const roles = QUAD_OUTLET_MATERIALS.map(({ key }) => key);
  const [recipe, materials] = await Promise.all([
    db.canonicalComponentMaterial.findMany({
      where: { canonicalComponent: { key: QUAD_OUTLET_COMPONENT } },
      select: { quantity: true, canonicalMaterial: { select: { key: true, unit: true } } },
    }),
    db.contractorMaterial.findMany({
      where: { contractorId, active: true, canonicalMaterial: { key: { in: roles }, active: true } },
      select: {
        unitCostCents: true, packageQuantity: true, packageUnit: true, packagePriceCents: true,
        nameOverride: true, canonicalMaterial: { select: { key: true, unit: true } },
      },
    }),
  ]);
  return computeMaterialTakeoff({
    components,
    recipes: recipe.map(({ quantity, canonicalMaterial }) => ({
      componentKey: QUAD_OUTLET_COMPONENT, role: canonicalMaterial.key, unit: canonicalMaterial.unit, perUnit: quantity,
    })),
    selections: materials.map((material) => ({
      role: material.canonicalMaterial.key,
      packageQuantity: material.packageQuantity ?? 1,
      packageUnit: material.packageUnit ?? material.canonicalMaterial.unit,
      packagePriceCents: material.packagePriceCents ?? material.unitCostCents,
      productLabel: material.nameOverride,
    })),
    shape: { turnCount: 0 },
    divisibility: roles.map((role) => ({ role, divisibility: "DISCRETE" })),
    requiredClasses: [{ classKey: "quad-outlet-assembly", roles, because: "Two receptacles share one box and cover." }],
    segmentation: { notApplicable: true, because: "The work is at the existing outlet." },
    conductors: { known: true, functions: [], footPerConductor: 0 },
    derivedRequirements: [],
  });
}
