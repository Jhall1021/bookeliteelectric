import { PrismaClient } from "@prisma/client";
import {
  QUAD_OUTLET_COMPONENT, QUAD_OUTLET_CONDITION, QUAD_OUTLET_MATERIALS,
  QUAD_OUTLET_NAME, QUAD_OUTLET_SLUG, QUAD_OUTLET_WALL,
} from "../lib/electrical/quadOutlet";

async function main() {
  const [contractorSlug, ...extra] = process.argv.slice(2);
  if (!contractorSlug || extra.length) throw new Error("Pass one contractor slug to provision the quad outlet.");

  const db = new PrismaClient();
  try {
    const service = await db.$transaction(async (tx) => {
      const { id: contractorId } = await tx.contractor.findUniqueOrThrow({
        where: { slug: contractorSlug }, select: { id: true },
      });
      const where = { contractorId_slug: { contractorId, slug: QUAD_OUTLET_SLUG } };
      const existing = await tx.service.findUnique({ where, select: { id: true, active: true } });
      if (existing) return existing;

      const outlet = await tx.service.findUniqueOrThrow({
        where: { contractorId_slug: { contractorId, slug: "replace-standard-outlet" } },
        select: { categoryId: true, contractorCategoryId: true },
      });
      const placement = await tx.service.aggregate({
        where: { contractorId, ...outlet }, _max: { sortOrder: true },
      });
      const component = await tx.canonicalComponent.upsert({
        where: { key: QUAD_OUTLET_COMPONENT }, update: {},
        create: { key: QUAD_OUTLET_COMPONENT, name: QUAD_OUTLET_NAME, customerFacingLabel: "Convert one existing duplex outlet to four sockets" },
      });
      for (const [order, role] of QUAD_OUTLET_MATERIALS.entries()) {
        const material = "name" in role
          ? await tx.canonicalMaterial.upsert({
              where: { key: role.key }, update: {}, create: { key: role.key, name: role.name },
            })
          : await tx.canonicalMaterial.findUniqueOrThrow({ where: { key: role.key } });
        const key = { canonicalComponentId: component.id, canonicalMaterialId: material.id };
        await tx.canonicalComponentMaterial.upsert({
          where: { canonicalComponentId_canonicalMaterialId: key },
          create: { ...key, quantity: role.quantity, order }, update: {},
        });
      }

      const created = await tx.service.create({
        data: {
          contractorId, ...outlet, slug: QUAD_OUTLET_SLUG, name: QUAD_OUTLET_NAME,
          shortDescription: "Replace a working two-socket outlet with four sockets in the same spot using the existing wiring.",
          disclaimer: "This price assumes the existing wiring can be reused. Wall repair and painting are separate.",
          bookingType: "ADJUSTED", pricingMethod: "DERIVED_RESOLVED_SCOPE", tradeKey: "electrical",
          icon: "outlet", sortOrder: (placement._max.sortOrder ?? 0) + 1,
          permitAdminCents: 0, otherDirectCostCents: 0, offered: true, active: false,
          unresolvedDisclaimerKeys: [],
        },
        select: { id: true, active: true },
      });
      const condition = await tx.question.create({
        data: {
          serviceId: created.id, key: QUAD_OUTLET_CONDITION, order: 1, inputType: "SINGLE_SELECT",
          prompt: "Are you converting a working, standard indoor outlet with two sockets?",
          helpText: "The four sockets will go where your existing outlet is now.",
        },
      });
      const wall = await tx.question.create({
        data: {
          serviceId: created.id, key: QUAD_OUTLET_WALL, order: 2, inputType: "SINGLE_SELECT",
          prompt: "What is the wall surface around your existing outlet?",
          helpText: "We’ll enlarge the opening beside your outlet to fit all four sockets.",
        },
      });
      const review = {
        routeAction: "PHOTO_REVIEW" as const, photosBlockBooking: true,
        requiredPhotoLabels: ["Existing outlet and surrounding wall"],
      };
      await tx.answerOption.createMany({
        data: [
          { questionId: condition.id, order: 1, label: "Yes", value: "standard", routeAction: "CONTINUE", nextQuestionId: wall.id, requiredPhotoLabels: [] },
          { questionId: condition.id, order: 2, label: "No or I’m not sure", value: "needs_review", ...review },
          { questionId: wall.id, order: 2, label: "Tile over a hollow wall", value: "tile", ...review },
          { questionId: wall.id, order: 3, label: "I’m not sure", value: "unsure", ...review },
          { questionId: wall.id, order: 4, label: "Another surface, such as plaster or masonry", value: "special_finish", ...review },
        ],
      });
      await tx.answerOption.create({
        data: {
          questionId: wall.id, order: 1, label: "Drywall (sheetrock)", value: "drywall",
          routeAction: "RESOLVE_ADJUSTED", requiredPhotoLabels: [],
          components: { create: { canonicalComponentId: component.id } },
        },
      });
      return created;
    });
    console.log(`${contractorSlug}: ${QUAD_OUTLET_NAME} (${service.id}) is ${service.active ? "active" : "available for contractor pricing setup"}.`);
  } finally {
    await db.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
