"use client";

import Image from "next/image";
import { useEffect, useState } from "react";

import type { AnswerOptionDTO, QuestionDTO } from "@/lib/flow-types";
import { selectNumericOption, isNumericUnknownOption } from "@/lib/numericRouteRanges";
import { formatCents } from "@/lib/flow-types";
import { answerPriceDelta, resolveReferencedServicePriceCents } from "@/lib/pricing";
import { PRIMARY_SLOT, type AccessBySlot } from "@/lib/accessSlots";
import { usePricingCopy } from "@/components/theme/StorefrontContext";
import MeasurementGuide from "@/components/guided-flow/MeasurementGuide";
import DedicatedCircuitStairWalk from "@/components/guided-flow/DedicatedCircuitStairWalk";
import DedicatedCircuitDistanceModel from "@/components/guided-flow/DedicatedCircuitDistanceModel";
import { DestinationDevice as RouteDiagramDevice } from "@/components/guided-flow/StairWalkRouteDiagram";
import { doorwayAnswerKey, measurementCanCrossDoorway } from "@/lib/electrical/doorwayRouting";
import { roughRouteDistanceBands } from "@/lib/roughRouteDistance";
import { FIREPLACE_TILE_WALL, supportsTileEndpoint, TILE_OUTLET_OPENINGS, TILE_OUTLET_SURFACE, isTileOutletEstimateSurface } from "@/lib/electrical/tileOutletLabor";
import {
  FINISHED_WALL_METHOD_DISCLOSURE,
  isFinishedWallDisclosureQuestion,
} from "@/lib/electrical/finishedWallDisclosure";
import {
  OUTLET_WIRING_METHOD_COMPARISON_ALT,
  OUTLET_WIRING_METHOD_COMPARISON_IMAGE,
  isWiringMethodComparisonQuestion,
} from "@/lib/electrical/wiringMethodComparison";
import { isDedicatedCircuitAccessibleRoute, isDedicatedCircuitFinishedRoute } from "@/lib/electrical/dedicatedCircuitAccess";
import { parseDedicatedHomeProfile } from "@/lib/electrical/dedicatedHomeProfile";
import { stairWalkDraftStorageKey } from "@/lib/electrical/stairWalkDraft";
import { isDedicatedCategoryStairWalkQuestion } from "@/lib/electrical/dedicatedCategoryStairWalk";
import {
  parseMixedRouteSections,
  routeEndExteriorAnswerKey,
  routeExteriorAnswerKey,
  routeSectionsAnswerKey,
  routeStartExteriorAnswerKey,
  type RouteAccess,
} from "@/lib/electrical/mixedRouteSections";

type RouteSection = { id: number; feet: string; access: RouteAccess; doorways: number };
type RouteExterior = "" | "no" | "yes" | "unsure";

const SEGMENTED_ROUTE_QUESTION_KEYS = new Set([
  "dedicated_distance",
  "new-coax-line_distance",
  "new-ethernet-line_distance",
]);

const ROUTE_ACCESS_QUESTION_KEYS = new Set([
  "dedicated_route_access",
  "new-coax-line_route_access",
  "new-ethernet-line_route_access",
]);

const initialRouteSections = (access: RouteAccess): RouteSection[] => [{ id: 1, feet: "", access, doorways: 0 }];

function BackToBackOutletDiagram() {
  return (
    <svg
      viewBox="0 0 360 136"
      role="img"
      aria-label="An existing outlet and the new outlet at the same height on opposite sides of one wall, connected by a short blue line through the wall."
      className="mt-5 w-full max-w-lg rounded-card border border-cardline bg-warmwhite"
    >
      <path d="M20 106H340" fill="none" stroke="#94A3B8" strokeWidth="2" />
      <rect x="155" y="16" width="50" height="90" rx="3" fill="#EDF2F7" stroke="#94A3B8" strokeWidth="2" />
      <path d="M163 17V105M197 17V105" fill="none" stroke="#CBD5E1" strokeWidth="2" />
      <path d="M140 67H220" fill="none" stroke="#FFF" strokeWidth="10" />
      <path d="M140 67H220" fill="none" stroke="#1688F8" strokeWidth="5" />
      <RouteDiagramDevice x={140} y={67} kind="dedicated" />
      <RouteDiagramDevice x={220} y={67} kind="dedicated" />
      <g aria-hidden="true" fill="#0D2B4D" fontSize="13" fontWeight="700">
        <text x="115" y="71" textAnchor="end">Existing outlet</text>
        <text x="245" y="71">New outlet</text>
        <text x="180" y="125" textAnchor="middle">Shared wall</text>
      </g>
    </svg>
  );
}

type Props = {
  allowRoughDistance?: boolean;
  question: QuestionDTO;
  /**
   * Answers collected so far. Needed because a conditional component's price
   * depends on an earlier answer — the same option costs $220 with attic
   * access and $360 through finished space.
   */
  answers: Record<string, string>;
  /**
   * Access classification established earlier. A switch-leg answer costs $300
   * through an attic and $435 through finished walls — the label has to know
   * which before the customer picks it.
   */
  accessBySlot: AccessBySlot;
  /**
   * Whether this visit is an add-on (has an existing primary service already)
   * — decides which of a referenced-service answer's two prices
   * (`referencedServicePrimaryCents`/`referencedServiceAddOnCents`) this
   * preview shows, the same way it decides which anchor price the resolved
   * total uses. Without this, the live "+$125" badge next to a mount option
   * could show the standalone price while the customer is actually booking
   * an add-on visit the server would charge differently for.
   */
  isAddOn: boolean;
  pricingMethod?: string;
  serviceSlug?: string;
  routeDraftScope?: string;
  onAnswer: (option: AnswerOptionDTO, supplementalAnswers?: Record<string, string | null>) => void;
};

export default function QuestionStep({ question, answers, accessBySlot, isAddOn, allowRoughDistance = true, pricingMethod, serviceSlug = "", routeDraftScope = "local", onAnswer }: Props) {
  const pcopy = usePricingCopy();
  const [text, setText] = useState("");
  const [doorwayChecked, setDoorwayChecked] = useState(false);
  const [showRoughDistance, setShowRoughDistance] = useState(false);
  const [tileOpenings, setTileOpenings] = useState("1");
  const [routeSections, setRouteSections] = useState<RouteSection[]>(initialRouteSections("accessible"));
  const [routeBuildingComplete, setRouteBuildingComplete] = useState(false);
  const [routeExterior, setRouteExterior] = useState<RouteExterior>("");
  const primaryAccessClass = accessBySlot[PRIMARY_SLOT];

  // This component is reused as the guided flow advances. A numeric answer
  // belongs only to the question that collected it; carrying route footage
  // into the next count question (for example, inside corners) can silently
  // inflate the calculated price.
  useEffect(() => {
    setText("");
    setTileOpenings(answers[TILE_OUTLET_OPENINGS] ?? "1");
    setShowRoughDistance(false);
    const selected = question.key === "dedicated_distance"
      ? answers.dedicated_route_access
      : answers[question.key.replace(/_distance$/, "_route_access")];
    const initialAccess: RouteAccess = question.key === "dedicated_distance"
      ? isDedicatedCircuitFinishedRoute(selected) ? "finished" : "accessible"
      : selected === "finished" ? "finished" : "accessible";
    const storedSections = parseMixedRouteSections(answers[routeSectionsAnswerKey(question.key)]);
    setRouteSections(storedSections?.map((section) => ({
      ...section,
      feet: String(section.feet),
    })) ?? initialRouteSections(initialAccess));
    setRouteBuildingComplete(false);
    const storedExterior = answers[routeExteriorAnswerKey(question.key)];
    const legacyExteriorWasAnswered = answers[routeStartExteriorAnswerKey(question.key)] !== undefined
      || answers[routeEndExteriorAnswerKey(question.key)] !== undefined;
    setRouteExterior(storedExterior === "no" || storedExterior === "yes" || storedExterior === "unsure"
      ? storedExterior
      : answers[routeStartExteriorAnswerKey(question.key)] === "yes" || answers[routeEndExteriorAnswerKey(question.key)] === "yes"
        ? "yes"
        : legacyExteriorWasAnswered ? "no" : "");
    setDoorwayChecked(
      primaryAccessClass !== "ACCESSIBLE" &&
      answers[doorwayAnswerKey(question.key)] === "yes"
    );
  }, [answers, primaryAccessClass, question.id, question.key]);

  // Help text that only holds on some routes. A `replaces` entry swaps the
  // default out — the distance question's default mentions the basement or
  // attic, which is nonsense once the customer has told us there isn't one.
  const applicableHelp = (question.conditionalHelp ?? []).filter(
    (h) => h.accessClass === null || h.accessClass === accessBySlot[h.accessSlot]
  );
  const replacement = applicableHelp.find((h) => h.replaces);
  const authoredHelpText = replacement ? replacement.text : question.helpText;
  const selectedRouteAccess = question.key === "dedicated_distance"
    ? answers.dedicated_route_access
    : question.key === "new-coax-line_distance"
      ? answers["new-coax-line_route_access"]
      : question.key === "new-ethernet-line_distance"
        ? answers["new-ethernet-line_route_access"]
        : undefined;
  const measurementAccessClass = (question.key === "dedicated_distance" ? isDedicatedCircuitFinishedRoute(selectedRouteAccess) : selectedRouteAccess === "finished")
    ? "FINISHED"
    : (question.key === "dedicated_distance" ? isDedicatedCircuitAccessibleRoute(selectedRouteAccess) : selectedRouteAccess === "accessible")
      ? "ACCESSIBLE"
      : primaryAccessClass;
  const coaxDistanceHelpText = question.key === "new-coax-line_distance"
    ? measurementAccessClass === "FINISHED"
      ? "Measure from the router or existing coax source, following the finished walls and ceiling to the new wall plate—not straight across the room."
      : measurementAccessClass === "ACCESSIBLE"
        ? "Measure the cable's actual path through the attic, basement, or crawlspace—not a straight line through the room."
        : authoredHelpText
    : null;
  const mixedRouteHelpText = SEGMENTED_ROUTE_QUESTION_KEYS.has(question.key)
    ? serviceSlug === "dedicated-120v-circuit-outlet"
      ? "We’ll use your home profile and one distance to calculate the route."
      : "Build the wire’s path one simple part at a time. We’ll add everything together for you."
    : null;
  // Older installed lighting trees carried the pre-allowance instruction to
  // include every inter-light leg in the typed distance. The live calculation
  // now owns a fixed ten-foot allowance per additional recessed light, so the
  // browser must not ask those already-installed trees to count it twice.
  const helpText = mixedRouteHelpText ?? (isFinishedWallDisclosureQuestion(question.key)
    ? FINISHED_WALL_METHOD_DISCLOSURE
    : coaxDistanceHelpText
    ? coaxDistanceHelpText
    : question.inputType === "NUMBER" && /first recessed light/i.test(question.prompt)
    ? `${authoredHelpText?.replace(/\s*(?:Include the wiring that will continue from the first light to the remaining recessed lights\.?|Measure only to the first recessed light\. We automatically add 10 feet of wire for each additional light\.)/gi, "") ?? "Measure along the wiring route."} Measure only to the first recessed light. We automatically add 10 feet of wire for each additional light.`
    : authoredHelpText);
  const extraHelp = applicableHelp.filter((h) => !h.replaces);
  const isRouteAccessQuestion = ROUTE_ACCESS_QUESTION_KEYS.has(question.key);
  const isNewOutlet = serviceSlug === "new-120v-outlet";
  const isBackToBackOutlet = isNewOutlet && question.key === "concealed_back_to_back";
  const asksAboutOtherOutletObstacles = isNewOutlet && question.key === "concealed_route_obstacles";
  const displayedOptions = asksAboutOtherOutletObstacles
    ? question.options.filter(({ value }) => value !== "doorway" && value !== "window")
    : question.options;
  const displayedPrompt = isBackToBackOutlet
    ? "Is there an outlet on the other side of the wall, right behind where you want the new outlet?"
    : asksAboutOtherOutletObstacles ? "Is anything else in the way along the wall?"
    : isRouteAccessQuestion ? "Where will the wire run first?" : question.prompt;
  const displayedHelp = isBackToBackOutlet
    ? "Check the room on the other side of the wall at the same height as the new outlet."
    : asksAboutOtherOutletObstacles ? "Look for things like built-ins, a fireplace, or a section with a different wall finish."
    : isRouteAccessQuestion
    ? serviceSlug === "dedicated-120v-circuit-outlet"
      ? "Start with the room or hallway where the electrical panel is located. You can add a different type of space on the next screen."
      : serviceSlug === "new-coax-line" || serviceSlug === "new-ethernet-line"
        ? "Start with the room or hallway where the router or cable source is located. You can add a different type of space on the next screen."
        : "Choose the first part of the route. You can add a different type of space on the next screen."
    : helpText;

  if (isDedicatedCategoryStairWalkQuestion(serviceSlug, question.key)) {
    return <DedicatedCircuitStairWalk serviceSlug={serviceSlug} storageKey={stairWalkDraftStorageKey(routeDraftScope, question.id)} options={question.options} onAnswer={onAnswer}
      allowTileEndpoint={pricingMethod === "DERIVED_RESOLVED_SCOPE" && supportsTileEndpoint(serviceSlug)
        && (serviceSlug !== "electric-fireplace-circuit" || answers.fireplace_wall === FIREPLACE_TILE_WALL)}
      endpointIsTile={serviceSlug === "electric-fireplace-circuit" && answers.fireplace_wall === FIREPLACE_TILE_WALL} />;
  }
  if ((serviceSlug === "new-ethernet-line" || serviceSlug === "new-coax-line") && question.key === `${serviceSlug}_route_access`) {
    return <DedicatedCircuitStairWalk serviceSlug={serviceSlug} storageKey={stairWalkDraftStorageKey(routeDraftScope, question.id)} options={question.options} onAnswer={onAnswer}
      allowTileEndpoint={pricingMethod === "DERIVED_RESOLVED_SCOPE"} />;
  }

  // A TEXT question has one option carrying the routing; what the customer
  // types becomes its value. The schema has supported TEXT and NUMBER since
  // the beginning but nothing rendered them, which is why the bathroom-fan
  // housing measurements and the smart-switch make/model both got deferred.
  if (question.inputType === "TEXT" || question.inputType === "NUMBER") {
    const usesRouteSections = question.inputType === "NUMBER" && SEGMENTED_ROUTE_QUESTION_KEYS.has(question.key);
    const dedicatedHomeProfile = serviceSlug === "dedicated-120v-circuit-outlet" && question.key === "dedicated_distance"
      ? parseDedicatedHomeProfile(answers)
      : null;
    const allRouteSectionsMeasured = routeSections.every((section) => {
      const feet = Number(section.feet);
      return Number.isFinite(feet) && feet > 0;
    });
    const measuredRouteFeet = routeSections.reduce((total, section) => {
      const feet = Number(section.feet);
      return total + (Number.isFinite(feet) && feet > 0 ? feet : 0);
    }, 0);
    const routeDoorwayCount = routeSections.reduce((total, section) => total + (section.access === "finished" ? section.doorways : 0), 0);
    const typed = usesRouteSections
      ? allRouteSectionsMeasured && measuredRouteFeet > 0 ? String(measuredRouteFeet) : ""
      : text.trim();

    // Browser navigation and the server use the same numeric selector.
    // Explicit decimal domains may use an open lower edge (over 20 feet).
    // Bounded single-option questions validate too; only legacy unbounded
    // dimensions preserve free text such as "8 x 8".
    const choice =
      question.inputType === "NUMBER" ? selectNumericOption(question, typed) : null;
    const route =
      question.inputType === "NUMBER"
        ? choice?.kind === "option"
          ? choice.option
          : null
        : question.options[0];

    // Convenience, never authority. The server validates this answer again and
    // refuses it independently; this only spares the customer a round trip.
    const refusal =
      question.inputType === "NUMBER" && typed.length > 0 && choice?.kind !== "option"
        ? choice?.reason ?? null
        : null;

    // Read from the authored options, not from `route` — which is null until a
    // NUMBER answer is valid.
    const first = question.options.find(o => !isNumericUnknownOption(o));
    const unknown = question.inputType === "NUMBER" ? question.options.find(isNumericUnknownOption) : undefined;
    const roughBands = allowRoughDistance ? roughRouteDistanceBands(question) : [];
    const required = question.options.length > 0 && !first?.value?.startsWith("optional");
    const doorwaySupported = question.inputType === "NUMBER" && measurementCanCrossDoorway({
      questionKey: question.key,
      prompt: question.prompt,
      serviceSlug,
    });
    const collectsDoorway = doorwaySupported && measurementCanCrossDoorway({
      questionKey: question.key,
      prompt: question.prompt,
      serviceSlug,
      accessClass: measurementAccessClass,
    });
    const asksTileOpenings = isNewOutlet && question.key === "accessible_route_feet" && isTileOutletEstimateSurface(answers[TILE_OUTLET_SURFACE]);
    const validTileOpenings = Number.isSafeInteger(Number(tileOpenings)) && Number(tileOpenings) >= 1;
    const measurementAnswers: Record<string, string | null> | undefined = doorwaySupported
      ? {
          [doorwayAnswerKey(question.key)]: collectsDoorway
            ? usesRouteSections
              ? routeDoorwayCount > 0 ? String(routeDoorwayCount) : "no"
              : doorwayChecked ? "yes" : "no"
            : null,
          // Add an Outlet records the doorway with the measurement. The next
          // answer is reserved for any other obstacle, including on re-entry.
          ...(question.key === "concealed_route_feet" ? {
            concealed_route_obstacles: !isNewOutlet && collectsDoorway && doorwayChecked ? "doorway" : null,
          } : {}),
          ...(usesRouteSections ? {
            [routeSectionsAnswerKey(question.key)]: JSON.stringify(routeSections.map((section) => ({
              id: section.id,
              feet: Number(section.feet),
              access: section.access,
              doorways: section.access === "finished" ? section.doorways : 0,
            }))),
            [routeExteriorAnswerKey(question.key)]: routeExterior,
            // Retain the legacy endpoint keys so older saved visits and server
            // versions keep the same conservative exterior-wall behavior.
            [routeStartExteriorAnswerKey(question.key)]: routeExterior === "yes" || routeExterior === "unsure" ? "yes" : "no",
            [routeEndExteriorAnswerKey(question.key)]: "no",
          } : {}),
        }
      : undefined;
    const supplementalAnswers = asksTileOpenings
      ? { ...measurementAnswers, [TILE_OUTLET_OPENINGS]: tileOpenings }
      : measurementAnswers;
    return (
      <div className="rounded-card border border-cardline bg-white p-6 shadow-card">
        <h2 className="font-display text-xl font-bold text-navy">{question.prompt}</h2>
        {helpText && <p className="mt-1 text-sm text-slate">{helpText}</p>}
        {extraHelp.map((h, i) => (
          <p key={i} className="mt-1 text-sm text-slate">
            {h.text}
          </p>
        ))}

        {question.inputType === "NUMBER" && dedicatedHomeProfile ? (
          <DedicatedCircuitDistanceModel
            profile={dedicatedHomeProfile}
            feet={routeSections[0]?.feet ?? ""}
            onFeetChange={(feet) => setRouteSections((sections) => [{ ...(sections[0] ?? { id: 1, access: "accessible" as const, doorways: 0 }), feet }])}
            exterior={routeExterior}
            onExteriorChange={setRouteExterior}
          />
        ) : question.inputType === "NUMBER" ? (
          <MeasurementGuide
            questionKey={question.key}
            prompt={question.prompt}
            serviceSlug={serviceSlug}
            accessClass={measurementAccessClass}
            doorwayChecked={doorwayChecked}
            onDoorwayChange={collectsDoorway ? setDoorwayChecked : undefined}
            routeSections={usesRouteSections ? routeSections : undefined}
            routeAccess={usesRouteSections
              ? question.key === "dedicated_distance"
                ? isDedicatedCircuitFinishedRoute(selectedRouteAccess) ? "finished" : "accessible"
                : selectedRouteAccess === "finished" ? "finished" : "accessible"
              : undefined}
            routeBuildingComplete={routeBuildingComplete}
            onRouteBuildingCompleteChange={usesRouteSections ? setRouteBuildingComplete : undefined}
            routeExterior={routeExterior}
            onRouteExteriorChange={usesRouteSections ? setRouteExterior : undefined}
            onRouteSectionFeetChange={usesRouteSections ? (id, feet) => {
              setRouteSections((sections) => sections.map((section) => section.id === id ? { ...section, feet } : section));
            } : undefined}
            onRouteSectionDoorwaysChange={usesRouteSections && doorwaySupported ? (id, doorways) => {
              setRouteSections((sections) => sections.map((section) => section.id === id ? { ...section, doorways } : section));
            } : undefined}
            onRouteSectionAccessChange={usesRouteSections ? (id, access) => {
              setRouteSections((sections) => sections.map((section) => section.id === id
                ? { ...section, access, doorways: access === "accessible" ? 0 : section.doorways }
                : section));
            } : undefined}
            onAddRouteSection={usesRouteSections ? () => {
              setRouteSections((sections) => sections.length >= 6
                ? sections
                : [...sections, { id: Math.max(...sections.map((section) => section.id)) + 1, feet: "", access: sections.at(-1)?.access ?? "accessible", doorways: 0 }]);
            } : undefined}
            onRemoveRouteSection={usesRouteSections ? (id) => {
              setRouteSections((sections) => sections.length === 1 ? sections : sections.filter((section) => section.id !== id));
            } : undefined}
          />
        ) : null}

        {!usesRouteSections ? (
          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            aria-label={question.prompt}
            inputMode={question.inputType === "NUMBER" && question.numberMin != null
              ? question.numberAllowsDecimal ? "decimal" : "numeric" : undefined}
            rows={question.inputType === "NUMBER" ? 2 : 4}
            className="mt-4 w-full rounded-card border border-cardline px-4 py-3 text-sm focus:border-electric"
            placeholder={question.inputType === "NUMBER"
              ? question.numberMin != null ? question.numberAllowsDecimal ? "e.g. 14.625" : "e.g. 2" : "e.g. 8 x 8"
              : "Type your answer here"}
          />
        ) : null}

        {asksTileOpenings && <label className="mt-4 block text-sm font-semibold text-navy">
          How many openings need to be cut?
          <span className="mt-1 block text-xs font-normal text-slate">Include the opening for the new outlet and any additional openings on this run.</span>
          <input type="number" min="1" step="1" value={tileOpenings} onChange={(event) => setTileOpenings(event.target.value)}
            className="mt-2 block w-24 rounded-card border border-cardline px-3 py-2" />
        </label>}

        {refusal && (
          <p className="mt-2 text-sm text-rust" role="alert">
            {refusal}
          </p>
        )}

        <button
          onClick={() => route && onAnswer({ ...route, value: typed || route.value }, supplementalAnswers)}
          disabled={!route || (required && typed.length === 0) || (asksTileOpenings && !validTileOpenings) || (usesRouteSections && ((!dedicatedHomeProfile && !routeBuildingComplete) || routeExterior === ""))}
          className="mt-4 w-full rounded-pill bg-electric py-3 font-semibold text-white transition hover:bg-electric-hover disabled:opacity-40"
        >
          Continue
        </button>
        {unknown && showRoughDistance && roughBands.length > 0 && (
          <fieldset className="mt-4 rounded-card border border-cardline p-4">
            <legend className="px-1 text-sm font-semibold text-navy">About how far is it?</legend>
            <p className="text-sm text-slate">Choose the closest range. A normal walking step is about 2½ feet.</p>
            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              {roughBands.map((band) => (
                <button key={band.value} type="button" disabled={asksTileOpenings && !validTileOpenings}
                  onClick={() => onAnswer({ ...unknown, value: band.value }, supplementalAnswers)}
                  className="rounded-xl border border-cardline px-3 py-2 text-sm font-semibold text-navy hover:border-electric disabled:opacity-50">
                  {band.label}
                </button>
              ))}
            </div>
            <button type="button" onClick={() => onAnswer(unknown)} className="mt-3 text-sm text-slate hover:text-navy">
              I still can’t estimate it
            </button>
          </fieldset>
        )}
        {unknown && !showRoughDistance && (
          <button type="button" onClick={() => roughBands.length ? setShowRoughDistance(true) : onAnswer(unknown)}
            className="mt-2 w-full text-center text-sm text-slate hover:text-navy">
            {unknown.label}
          </button>
        )}
        {!required && (
          <button
            onClick={() => route && onAnswer(route, supplementalAnswers)}
            className="mt-2 w-full text-center text-sm text-slate hover:text-navy"
          >
            Skip this
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="rounded-card border border-cardline bg-white p-6 shadow-card">
      {isRouteAccessQuestion ? <p className="mb-2 text-xs font-bold uppercase tracking-[0.08em] text-electric">Step 1 · Start the route</p> : null}
      <h2 className="font-display text-xl font-bold text-navy">{displayedPrompt}</h2>
      {displayedHelp && <p className="mt-1 text-sm text-slate">{displayedHelp}</p>}
      {extraHelp.map((h, i) => (
        <p key={i} className="mt-1 text-sm text-slate">
          {h.text}
        </p>
      ))}

      {isBackToBackOutlet && <BackToBackOutletDiagram />}

      {isWiringMethodComparisonQuestion(question.key) && (
        <div className="mt-5 overflow-hidden rounded-card border border-cardline bg-warmwhite">
          <Image
            src={OUTLET_WIRING_METHOD_COMPARISON_IMAGE}
            alt={OUTLET_WIRING_METHOD_COMPARISON_ALT}
            width={1525}
            height={1031}
            sizes="(min-width: 640px) 640px, calc(100vw - 3rem)"
            className="h-auto w-full"
          />
        </div>
      )}

      <div className={`mt-6 grid gap-3 ${isRouteAccessQuestion ? "sm:grid-cols-1" : "sm:grid-cols-2"}`}>
        {displayedOptions.map((option) => {
          const delta = answerPriceDelta(
            { ...option, referencedServicePriceCents: resolveReferencedServicePriceCents(option, isAddOn) },
            answers,
            accessBySlot
          );
          // Only an answer that SETTLES something can promise a price. A
          // CONTINUE answer carrying no charge of its own says nothing —
          // what the customer pays still depends on later questions, so
          // "No extra charge" there is a promise it can't keep.
          const resolvesImmediately =
            option.routeAction === "RESOLVE_INSTANT" ||
            option.routeAction === "RESOLVE_ADJUSTED";
          const settles =
            resolvesImmediately ||
            (option.routeAction === "PHOTO_REVIEW" && !option.photosBlockBooking);
          // Derived scope prices include route length, materials and labor
          // calculated only after the final answer. A zero option adjustment
          // does not mean the selected route has no additional cost.
          const derivedScope = pricingMethod === "DERIVED_RESOLVED_SCOPE";
          const showsFree = !derivedScope && settles && delta.cents === 0;
          const routeOptionTitle = asksAboutOtherOutletObstacles && option.value === "clear"
            ? "Nothing else in the way"
            : !isRouteAccessQuestion
            ? option.label
            : option.accessClassification === "ACCESSIBLE"
              ? "Open space"
              : option.accessClassification === "FINISHED"
                ? "Inside finished walls"
                : option.value === "exposed_baseboard"
                  ? "Visible along the baseboard"
                  : "I’m not sure";
          const routeOptionDescription = !isRouteAccessQuestion
            ? null
            : option.accessClassification === "ACCESSIBLE"
              ? "Attic, unfinished basement, crawlspace, drop ceiling, or open framing"
              : option.accessClassification === "FINISHED"
                ? "Drywall or a finished ceiling blocks direct access"
                : option.value === "exposed_baseboard"
                  ? "Cable stays visible and is neatly fastened along the wall"
                  : "Send photos so we can help determine the route";
          const routeOptionChooseThis = !isRouteAccessQuestion
            ? null
            : option.accessClassification === "ACCESSIBLE"
              ? serviceSlug === "dedicated-120v-circuit-outlet"
                ? "Choose this if an open attic, unfinished basement, accessible drop ceiling, or crawlspace is above or below the electrical panel."
                : serviceSlug === "new-coax-line" || serviceSlug === "new-ethernet-line"
                  ? "Choose this if an open attic, unfinished basement, accessible drop ceiling, or crawlspace is available near the router or cable source."
                  : "Choose this if the framing or wire path is open and easy to reach."
              : option.accessClassification === "FINISHED"
                ? "Choose this if there is finished living space, no open attic or basement access, or the house is on a slab."
                : option.value === "exposed_baseboard"
                  ? "Choose this if you are okay seeing the cable neatly fastened along the baseboard or lower wall."
                  : null;
          const submittedOption = isRouteAccessQuestion && option.accessClassification === "ACCESSIBLE"
            ? { ...option, value: "accessible" }
            : isRouteAccessQuestion && option.accessClassification === "FINISHED"
              ? { ...option, value: "finished" }
              : option;
          return (
            <button
              key={option.id}
              onClick={() => onAnswer(submittedOption)}
              className={`rounded-card border border-cardline bg-warmwhite p-4 text-left text-sm font-medium text-navy transition hover:border-electric hover:bg-white ${isRouteAccessQuestion ? "flex items-start gap-4" : ""}`}
            >
              {isRouteAccessQuestion ? <span className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-xl ${option.accessClassification === "ACCESSIBLE" ? "bg-emerald-100 text-emerald-700" : option.accessClassification === "FINISHED" ? "bg-orange-100 text-orange-700" : option.value === "exposed_baseboard" ? "bg-sky-100 text-electric" : "bg-slate-100 text-slate"}`} aria-hidden="true">{option.accessClassification === "ACCESSIBLE" ? "⌂" : option.accessClassification === "FINISHED" ? "▤" : option.value === "exposed_baseboard" ? "↔" : "?"}</span> : null}
              <span className="block min-w-0 flex-1">
                <span className="block font-bold">{routeOptionTitle}</span>
                {routeOptionDescription ? <span className="mt-1 block text-xs font-normal leading-5 text-slate">{routeOptionDescription}</span> : null}
                {routeOptionChooseThis ? <span className="mt-2 block text-xs font-semibold leading-5 text-navy">{routeOptionChooseThis}</span> : null}

              {/* Pictures before prose. On a question like "is this a
                  standard chandelier", the photographs ARE the definition —
                  the words underneath only confirm what the customer has
                  already decided by looking. */}
              {option.illustrationUrls && option.illustrationUrls.length > 0 && (
                <span className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {option.illustrationUrls.map((src) => (
                    <span
                      key={src}
                      className="block overflow-hidden rounded-card border border-cardline bg-white"
                    >
                      {/* Plain img rather than next/image: these are option
                          illustrations sized by the grid, and the layout
                          shift next/image guards against doesn't apply. */}
                      <img
                        src={src}
                        alt=""
                        loading="lazy"
                        className="aspect-[4/3] w-full object-cover"
                      />
                    </span>
                  ))}
                </span>
              )}

              {/* A disclaimer on an answer describes what picking it MEANS —
                  that the new light shares a switch, that we'll open the
                  ceiling at the existing fixture. It has to be readable
                  before the choice, not after. Answers that settle a price
                  also show it on the confirmation screen; answers that
                  continue to another question used to show it nowhere at
                  all. */}
              {/* Conditions are evaluated against what the flow has already
                  established. A disclaimer with no accessClass always
                  applies; one that names a class applies only when it
                  matches. That's what keeps an attic customer from being
                  told we'll cut their ceiling. */}
              {(() => {
                if (isRouteAccessQuestion) {
                  const shortRouteDisclosure =
                    option.accessClassification === "FINISHED"
                      ? "May require small wall openings. Drywall patching and painting are not included."
                      : option.value === "exposed_baseboard"
                        ? "The cable remains visible and is neatly fastened along an ordinary wall or baseboard."
                        : null;
                  return shortRouteDisclosure ? (
                    <span className="mt-1.5 block text-xs font-normal leading-relaxed text-slate">
                      {shortRouteDisclosure}
                    </span>
                  ) : null;
                }
                const conditional = (option.conditionalDisclaimers ?? []).filter(
                  (d) =>
                    d.accessClass === null ||
                    d.accessClass === accessBySlot[d.accessSlot] ||
                    (
                      option.accessClassification === d.accessClass &&
                      option.accessSlot === d.accessSlot
                    )
                );
                // LEGACY, and PRIMARY-ONLY by definition — G1.
                //
                // accessFinishedDisclaimer predates scoped access, so the only
                // route it can have meant is the one PRIMARY names. Read
                // explicitly rather than against "whichever slot was answered
                // last", which would be the overwrite bug reintroduced in the
                // one place still using the old shape. Its retirement is
                // separate cleanup with its own proof.
                const legacyFinished =
                  option.accessFinishedDisclaimer &&
                  accessBySlot[PRIMARY_SLOT] === "FINISHED"
                    ? option.accessFinishedDisclaimer
                    : null;
                const finishedWallDisclosure =
                  option.accessClassification === "FINISHED"
                    ? FINISHED_WALL_METHOD_DISCLOSURE
                    : null;
                const statements = [
                  option.disclaimer,
                  legacyFinished,
                  ...conditional.map((disclaimer) => disclaimer.text),
                  finishedWallDisclosure,
                ].filter((statement): statement is string => !!statement?.trim());
                const uniqueStatements = [...new Set(statements)].filter((statement) =>
                  !finishedWallDisclosure ||
                  statement === finishedWallDisclosure ||
                  !(
                    statement.includes("small access openings in drywall") &&
                    statement.includes("reusable baseboard")
                  )
                );
                if (uniqueStatements.length === 0) {
                  return null;
                }
                return (
                  <span className="mt-1.5 block text-xs font-normal leading-relaxed text-slate">
                    {uniqueStatements.map((statement, index) => (
                      <span key={statement}>{index > 0 ? " " : ""}{statement}</span>
                    ))}
                  </span>
                );
              })()}
              {/* Price the answer before it's chosen. Anything that costs
                  extra says so up front; anything we can't price up front
                  says that instead of showing a number that might move. */}
              {derivedScope ? null : delta.needsReview ? (
                <span className="mt-1 block text-xs font-normal text-slate">
                  {resolvesImmediately
                    ? pcopy.calculateNowNotice
                    : pcopy.confirmAfterLookNotice}
                </span>
              ) : delta.cents && delta.cents > 0 ? (
                <>
                  <span className="mt-1 block text-xs font-semibold text-success">
                    + {formatCents(delta.cents)}
                  </span>
                  {/* The point of a per-unit rate is that it's lower than the
                      first one. Stated plainly rather than sold — a number the
                      customer can check beats an exclamation mark. */}
                  {delta.perUnitCents ? (
                    <span className="mt-0.5 block text-xs font-normal text-slate">
                      {formatCents(delta.perUnitCents)} each
                    </span>
                  ) : null}
                </>
              ) : delta.cents && delta.cents < 0 ? (
                <span className="mt-1 block text-xs font-semibold text-success">
                  − {formatCents(Math.abs(delta.cents))}
                </span>
              ) : showsFree ? (
                <span className="mt-1 block text-xs font-normal text-slate">
                  No extra charge
                </span>
              ) : null}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
