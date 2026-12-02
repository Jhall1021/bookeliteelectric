"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useSiteFetch, useStorefrontBase } from "@/components/site/SiteContext";
import { REROUTE_HANDOFF_KEY, serializeHandoff } from "@/lib/rerouteHandoff";
import { INTERNAL_RECIPE_ONLY_SERVICE_SLUGS } from "@/lib/electrical/internalRecipeServices";
import { OUTLET_20A_ESTIMATE_DISCLOSURE, outletUnknownLoadHandoff } from "@/lib/electrical/outletLoad";

type Props = {
  serviceId: string;
  sourceSlug: string;
  reason: string;
  /** Entry aliases are already the right customer-facing service; continue without a wrong-service interstitial. */
  autoContinue?: boolean;
  /** What the customer has answered so far, to carry across. */
  answers?: Record<string, string>;
  /**
   * PROVENANCE, carried separately from `answers` — never merged into it.
   * The service the customer FIRST entered through (this session's own
   * `entryServiceId`/`entryServiceSlug`, not the service being left) —
   * forwarding these, not the current service's own id, is what keeps an
   * A -> B -> C chain recording A the whole way through.
   */
  entryServiceId?: string | null;
  entryServiceSlug?: string | null;
};

export { REROUTE_HANDOFF_KEY };

/**
 * The "no dead ends" rule in practice: when an answer shows the customer
 * picked the wrong service, this looks up the right one and sends them there
 * — never a plain "sorry, we can't help with that."
 *
 * IT NOW ACTUALLY MOVES THE ANSWERS
 *
 * The copy said "we'll move your answers over" and then navigated with
 * nothing. The target flow initialised empty, so someone who'd just told us
 * their ceiling height and what's above it was asked both again — after being
 * promised otherwise.
 *
 * The handoff goes through sessionStorage rather than the URL: answer maps
 * get long, and a query string full of them is ugly, capped in length, and
 * ends up in browser history and server logs.
 *
 * Deliberately short-lived and single-use. It's tagged with the target
 * service and cleared the moment it's read, so answers can't leak into an
 * unrelated service later in the session — reuse is right for THIS reroute
 * and wrong for anything else.
 */
export default function RerouteNotice({ serviceId, sourceSlug, reason, autoContinue = false, answers, entryServiceId, entryServiceSlug }: Props) {
  // Storefront navigation carries the site slug. These were root paths,
  // working only because the legacy Elite redirects catch them.
  const base = useStorefrontBase();
  // ADR §2.2 — customer-facing calls carry the storefront identifier.
  const siteFetch = useSiteFetch();
  const router = useRouter();
  const [target, setTarget] = useState<{
    slug: string;
    name: string;
    categorySlug: string;
  } | null>(null);

  const carried = Object.keys(answers ?? {}).length;
  const estimate = target && outletUnknownLoadHandoff(sourceSlug, target.slug, answers);

  function goTo(nextTarget: NonNullable<typeof target>) {
    const estimateHandoff = outletUnknownLoadHandoff(sourceSlug, nextTarget.slug, answers);
    // Provenance travels independently of the answer carry above — written
    // whenever we have it, not gated on `carried > 0`, since a reroute with
    // zero prior answers should still forward where the customer entered.
    const hasProvenance = !!entryServiceId;
    if ((answers && carried > 0) || hasProvenance) {
      try {
        sessionStorage.setItem(
          REROUTE_HANDOFF_KEY,
          serializeHandoff({
            targetServiceId: serviceId,
            answers: estimateHandoff?.answers ?? answers,
            customerNote: estimateHandoff?.customerNote,
            // Sibling fields, not nested inside `answers` — never treated as
            // a homeowner answer by the target flow.
            entryServiceId: entryServiceId ?? undefined,
            entryServiceSlug: entryServiceSlug ?? undefined,
          })
        );
      } catch {
        // Private browsing, or storage full. The customer answers a few
        // questions again rather than hitting a wall — so this is worth
        // swallowing, but not worth claiming success over.
      }
    }
    router.push(`${base}/services/${nextTarget.categorySlug}/${nextTarget.slug}`);
  }

  useEffect(() => {
    siteFetch(`/api/services/by-id/${serviceId}`)
      .then((r) => r.json())
      .then((nextTarget) => {
        setTarget(nextTarget);
        // Some service-shaped rows are implementation details behind one
        // customer-facing service. Preserve the handoff/session provenance,
        // but do not tell the homeowner they selected a different service.
        if (autoContinue || INTERNAL_RECIPE_ONLY_SERVICE_SLUGS.some((slug) => slug === nextTarget.slug)) {
          goTo(nextTarget);
        }
      })
      .catch(() => setTarget(null));
  }, [serviceId, autoContinue]);

  function go() {
    if (!target) return;
    goTo(target);
  }

  if (autoContinue || (target && INTERNAL_RECIPE_ONLY_SERVICE_SLUGS.some((slug) => slug === target.slug))) {
    return <div className="py-8 text-center text-sm text-slate">Loading the next questions…</div>;
  }

  return (
    <div className="rounded-card border border-cardline bg-white p-8 text-center shadow-card">
      <h2 className="font-display text-xl font-bold text-navy">
        {estimate ? "Estimate a dedicated 20A circuit" : "Based on your answer, you actually need a different service"}
      </h2>
      {estimate ? (
        <p className="mt-2 text-sm text-slate">{OUTLET_20A_ESTIMATE_DISCLOSURE}</p>
      ) : (
        <p className="mt-2 text-sm text-slate">
          You selected &ldquo;{reason}&rdquo; — that&rsquo;s handled by{" "}
          {target ? target.name : "a different service"}
          {carried > 0
            ? ", so we'll bring your answers over and pick up where you left off."
            : ", so we'll take you there."}
        </p>
      )}
      {target && (
        <button
          onClick={go}
          className="mt-6 rounded-pill bg-electric px-7 py-3 font-semibold text-white hover:bg-electric-hover"
        >
          {estimate ? "Continue to measure" : `Continue to ${target.name}`}
        </button>
      )}
    </div>
  );
}
