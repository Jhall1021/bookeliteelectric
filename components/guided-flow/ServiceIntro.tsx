"use client";

import Image from "next/image";
import { formatCents } from "@/lib/flow-types";
import { usePricingCopy } from "@/components/theme/StorefrontContext";
import { ServiceIcon } from "@/components/shared/Icons";
import { getServiceImage } from "@/lib/serviceImages";
import { useStorefrontBase } from "@/components/site/SiteContext";
import FirstServicePricingNotice from "@/components/services/FirstServicePricingNotice";
import WhileWereThereLink from "@/components/services/WhileWereThereLink";

type Props = {
  name: string;
  description: string | null;
  basePrice: number | null;
  startingPriceLabel: string | null;
  pricingMethod?: string;
  icon: string | null;
  serviceSlug: string;
  // True when this service has NO decision tree and a fixed base price, so
  // the number on screen is already final. Drives three things at once: the
  // "Starting at" prefix comes off, the disclaimer moves here, and the
  // button books instead of advancing. Add a tree in the admin builder and
  // this flips back on its own — it's derived, never stored.
  directBook: boolean;
  /** At least one honest route ends somewhere other than a price here. */
  mayNotQualify?: boolean;
  offersConditionalEstimate?: boolean;
  /** Overrides the button wording. See Service.ctaLabel. */
  ctaLabel?: string | null;
  // Service-level caveat. Normally shown by PriceConfirmationCard, but a
  // directBook flow never reaches that screen, so it has to appear here or
  // it would silently vanish on exactly the flat-price services it exists
  // for.
  disclaimer: string | null;
  // True when the customer already has services in their visit, so basePrice
  // above is the While We're There rate rather than the standalone one.
  isAddOn: boolean;
  /** Whether My Visit already contains any service, independently of whether
   * this particular service has an add-on price. */
  hasVisitItems: boolean;
  /** Storefront-level capability, derived from its live service catalog. */
  sameVisitAvailable: boolean;
  // The standalone price, shown struck through beside the add-on price so
  // the lower number reads as the discount it is rather than as a different
  // price from the one they saw while browsing.
  standalonePrice: number | null;
  /**
   * Optional, editable context to carry to the technician — same contract as
   * PriceConfirmationCard's own `note`/`onNoteChange`/`noteLabel` props, and
   * rendered the same way: both `note` and `onNoteChange` must be supplied
   * together for the field to appear. Exists here specifically for
   * `directBook` services (a zero-question, fixed-price tree — most often
   * BookingType.TROUBLESHOOT_ONLY): those never reach PriceConfirmationCard,
   * so this screen — the one with the actual booking button — is the only
   * place a carried or freshly-typed note can be seen or corrected before it
   * reaches the technician. A directBook service with nothing worth noting
   * simply never receives these two props, and this screen is unchanged.
   */
  note?: string;
  onNoteChange?: (value: string) => void;
  noteLabel?: string;
  onContinue: () => void;
};

export default function ServiceIntro({
  name,
  description,
  basePrice,
  startingPriceLabel,
  pricingMethod,
  icon,
  serviceSlug,
  directBook,
  mayNotQualify,
  offersConditionalEstimate,
  ctaLabel,
  disclaimer,
  isAddOn,
  hasVisitItems,
  sameVisitAvailable,
  standalonePrice,
  note,
  onNoteChange,
  noteLabel,
  onContinue,
}: Props) {
  const pcopy = usePricingCopy();
  // Storefront navigation carries the site slug. These were root paths,
  // working only because the legacy Elite redirects catch them.
  const base = useStorefrontBase();
  // Per the Visual Design Handoff: a bespoke lifestyle image showing the
  // finished result, when one exists for this service — falls back to the
  // original icon-only layout otherwise, so this degrades gracefully for
  // the ~65 services that don't have bespoke art yet.
  const image = getServiceImage(serviceSlug);

  return (
    <div className="overflow-hidden rounded-card border border-cardline bg-white shadow-card">
      {!hasVisitItems && sameVisitAvailable && (
        <FirstServicePricingNotice
          browseHref={`${base}/services`}
          whileWereThereHref={`${base}/while-were-there`}
        />
      )}

      {image && (
        <div className="relative w-full" style={{ aspectRatio: image.aspectRatio }}>
          <Image
            src={image.src}
            alt={image.alt}
            fill
            priority
            className="object-cover"
            sizes="(min-width: 768px) 600px, 100vw"
          />
        </div>
      )}

      <div className="p-8">
        <ServiceIcon icon={icon} className="h-12 w-12 text-electric" />
        <h1 className="mt-4 font-display text-2xl font-bold text-navy">{name}</h1>

        {description && <p className="mt-3 text-slate">{description}</p>}

        <div className="mt-6 text-sm text-slate">
          <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate">
            {isAddOn
              ? <WhileWereThereLink href={`${base}/while-were-there`}>While We&rsquo;re There price</WhileWereThereLink>
              : hasVisitItems
                ? "Service price"
                : "First service price"}
          </p>
          {/* No questions means no branching means nothing can move this
              number, so "Starting at" would be misleading. Note this
              deliberately overrides startingPriceLabel for these services —
              if a label ever looks ignored, this is why. */}
          {!directBook && (basePrice !== null || pricingMethod !== "DERIVED_RESOLVED_SCOPE") && "Starting at "}
          <span className="font-display text-lg font-bold text-navy">
            {basePrice !== null ? formatCents(basePrice) : pricingMethod === "DERIVED_RESOLVED_SCOPE" ? "Price after questions" : startingPriceLabel ?? "Custom Quote"}
          </span>
          {!hasVisitItems && basePrice !== null && (
            <span className="ml-1">as your first service</span>
          )}
          {isAddOn && standalonePrice !== null && basePrice !== null && standalonePrice > basePrice && (
            <span className="ml-2 text-xs text-slate line-through">
              {formatCents(standalonePrice)}
            </span>
          )}
        </div>

        {/* Was "skips the visit fee" and "they'll cost less". Neither
            survives contact with the pricing model: there is no itemized
            visit fee to skip, and a same-visit price isn't always lower —
            a dedicated circuit costs the same either way, because the run,
            the breaker and the testing all happen in full regardless of why
            the van is outside. */}
        {/* "Starting at $2,155" on its own reads like an estimate, and under
            FLAT_RATE it is the opposite of one: the questions establish scope,
            and a qualifying project gets a price that does not move. Said
            here, before anyone answers anything — and keyed by pricing
            strategy, because a time-and-materials contractor must not make
            this promise. */}
        {!directBook && !isAddOn && (
          <p className="mt-2 text-sm text-slate">
            {offersConditionalEstimate
              ? "Answer a few questions to see a price. If a detail is uncertain, we’ll show a range when we can price the possible outcomes."
              : mayNotQualify ? pcopy.qualifyLeadMayReview : pcopy.qualifyLeadAlwaysPrices}
          </p>
        )}

        {isAddOn ? (
          <p className="mt-1 text-xs text-success">
            <WhileWereThereLink href={`${base}/while-were-there`} /> — you already have a service in My Visit, so
            this is priced as eligible additional work.
          </p>
        ) : (
          <p className="mt-1 text-xs text-slate">
            This price includes getting our crew to your home.
          </p>
        )}

        {directBook && disclaimer && (
          <p className="mt-4 rounded-card bg-warmwhite p-4 text-xs text-slate">{disclaimer}</p>
        )}

        {directBook && onNoteChange && (
          <label className="mt-4 block text-left">
            <span className="text-xs font-medium text-slate">
              {noteLabel ?? "What should we tell the technician?"}
            </span>
            <textarea
              value={note ?? ""}
              onChange={(e) => onNoteChange(e.target.value)}
              rows={3}
              className="mt-1 w-full rounded-card border border-cardline p-2 text-sm text-ink"
            />
          </label>
        )}

        <button
          onClick={onContinue}
          className="mt-6 w-full rounded-pill bg-electric py-3.5 font-semibold text-white transition hover:bg-electric-hover sm:w-auto sm:px-10"
        >
          {directBook && basePrice !== null
            ? `${ctaLabel ?? "Add to My Visit"} — ${formatCents(basePrice)}`
            : pcopy.qualifyCta}
        </button>

        {!directBook && !isAddOn && (
          <p className="mt-3 text-xs text-slate">{offersConditionalEstimate
            ? "We’ll confirm the final price with you before starting any work booked from an estimate."
            : pcopy.qualifyTrustLine}</p>
        )}

        <p className="mt-4 text-xs text-slate">
          Not what you're looking for? <a href={`${base}/services`} className="text-electric">Browse all services</a>
        </p>
      </div>
    </div>
  );
}
