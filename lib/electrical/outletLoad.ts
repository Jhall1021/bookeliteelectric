import type { PrismaClient, RouteAction } from "@prisma/client";

export const BIDET_OUTLET_LOAD_VALUE = "bidet";

const OUTLET_SLUG = "new-120v-outlet";
const DEDICATED_OUTLET_SLUG = "dedicated-120v-circuit-outlet";
const UNKNOWN_LOAD = "unsure";
const ESTIMATE_ANSWERS = { dedicated_equipment: "knows_size", dedicated_amperage: "20a_120v" };
export const OUTLET_20A_ESTIMATE_DISCLOSURE =
  "We’ll estimate a dedicated 20A, 120V circuit. Once we know the equipment, we’ll confirm what it needs and let you know if the price changes.";

type OutletOption = {
  value: string;
  routeAction: RouteAction;
  rerouteServiceId: string | null;
  disclaimer: string | null;
  requiredPhotoLabels: string[];
  photoGroups: unknown[];
  photosBlockBooking: boolean;
};

/** Resolve the tenant's existing 20A walkthrough before replacing its standard review option. */
export async function outletQuestionsWithUnknownLoadEstimate<Q extends { key: string; options: OutletOption[] }>(
  db: PrismaClient, service: { slug: string; contractorId: string; questions: Q[] },
): Promise<Q[]> {
  const { questions } = service;
  if (service.slug !== OUTLET_SLUG || !questions.some((question) => question.key === "outlet_load_type"
    && question.options.some((option) => option.value === UNKNOWN_LOAD && option.routeAction === "PHOTO_REVIEW"))) {
    return questions;
  }

  const target = await db.service.findFirst({
    where: {
      contractorId: service.contractorId,
      contractor: { slug: "electrical-onboarding-test" },
      slug: DEDICATED_OUTLET_SLUG,
      active: true,
      pricingMethod: "DERIVED_RESOLVED_SCOPE",
      AND: Object.entries(ESTIMATE_ANSWERS).map(([key, value]) => ({
        questions: { some: { key, options: { some: { value, routeAction: "CONTINUE", nextQuestionId: { not: null } } } } },
      })),
    },
    select: { id: true },
  });
  if (!target) return questions;

  return questions.map((question) => question.key !== "outlet_load_type" ? question : {
    ...question,
    options: question.options.map((option) => option.value !== UNKNOWN_LOAD || option.routeAction !== "PHOTO_REVIEW" ? option : {
      ...option,
      routeAction: "REROUTE_SERVICE",
      rerouteServiceId: target.id,
      disclaimer: OUTLET_20A_ESTIMATE_DISCLOSURE,
      requiredPhotoLabels: [],
      photoGroups: [],
      photosBlockBooking: false,
    }),
  });
}

export function outletUnknownLoadHandoff(sourceSlug: string, targetSlug: string, answers?: Record<string, string>) {
  if (sourceSlug !== OUTLET_SLUG || targetSlug !== DEDICATED_OUTLET_SLUG || answers?.outlet_load_type !== UNKNOWN_LOAD) {
    return null;
  }
  return {
    answers: { ...answers, ...ESTIMATE_ANSWERS },
    customerNote: "Equipment requirements unknown. Estimated as a dedicated 20A, 120V circuit. Confirm requirements before installation.",
  };
}

export type OutletEndpointMaterialRole = "GFCI_INTERIOR";

/**
 * A bidet seat or smart toilet is still an ordinary branch extension. The
 * customer stays in the normal new-outlet service; only the bathroom endpoint
 * changes from a standard receptacle to an interior GFCI receptacle.
 */
export function outletEndpointMaterialRole(
  answers: Record<string, string>,
): OutletEndpointMaterialRole | undefined {
  return answers.outlet_load_type === BIDET_OUTLET_LOAD_VALUE
    ? "GFCI_INTERIOR"
    : undefined;
}
