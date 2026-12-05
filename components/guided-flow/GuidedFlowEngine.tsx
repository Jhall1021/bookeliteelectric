"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import type { AnswerOptionDTO, QuestionDTO, ServiceFlowDTO } from "@/lib/flow-types";
import { formatCents } from "@/lib/flow-types";
import {
  startDisplayConfiguration,
  applyBranch,
  resolveReferencedServicePriceCents,
  type JobConfiguration,
} from "@/lib/pricing";
import {
  answersBeforeGuidedFlow,
  optionForStoredGuidedFlowAnswer,
  storedGuidedFlowReplay,
} from "@/lib/guidedFlowStoredAnswer";
import { replaySupplementalAnswerKeys } from "@/lib/guidedFlowRouteAnswers";
import { clearStairWalkDrafts } from "@/lib/electrical/stairWalkDraft";
import { EXTERIOR_GFCI_WALL_CONTINGENCY_TEXT } from "@/lib/electrical/exteriorWallContingency";
import {
  mixedRouteTouchesExteriorWall,
  mixedRouteHasFinishedSection,
} from "@/lib/electrical/mixedRouteSections";
import {
  appendFinishedWallDisclosure,
  hasFinishedAccess,
} from "@/lib/electrical/finishedWallDisclosure";
import { repeatLocationUI, type RepeatLocationUI } from "@/lib/repeatLocation";
import { canCollectScopeBeforePublishedReview, flowNeedsServerPricing, flowPriceSource } from "@/lib/guidedFlowPricing";
import ServiceIntro from "./ServiceIntro";
import QuestionStep from "./QuestionStep";
import PriceConfirmationCard from "./PriceConfirmationCard";
import PriceRangeConfirmationCard from "./PriceRangeConfirmationCard";
import EstimateRangeCard from "./EstimateRangeCard";
import { estimateRange } from "@/lib/timeAndMaterials";
import RerouteNotice from "./RerouteNotice";
import { hasUncertainAnswer } from "@/lib/uncertainAnswerReview";
import PhotoReviewNotice from "./PhotoReviewNotice";
import PricedPhotoReview from "./PricedPhotoReview";
import RepeatLocationStep from "./RepeatLocationStep";
import { advanceQueue, queuedServiceHref } from "@/lib/multiServiceQueue";
import { useSiteFetch, useStorefrontBase } from "@/components/site/SiteContext";
import RouteAssistQuestionAssist from "@/components/route-assist/RouteAssistQuestionAssist";
import {
  REROUTE_HANDOFF_KEY,
  serializeHandoff,
  consumeHandoffForTarget,
  buildTroubleshootingNote,
} from "@/lib/rerouteHandoff";
import { INTERNAL_RECIPE_ONLY_SERVICE_SLUGS } from "@/lib/electrical/internalRecipeServices";
import { MAX_SAME_SCOPE_QUANTITY, repeatSameScopeLabel } from "@/lib/repeatSameScope";
import { isSingleChoiceEntryAlias } from "@/lib/entryAlias";
import { requestsTileEndpointEstimate } from "@/lib/electrical/tileOutletLabor";
import { requestsDedicatedCircuitPriceRange } from "@/lib/electrical/dedicatedCircuitPriceRange";
import {
  canStartConditionalEstimate, CONDITIONAL_ESTIMATE_KEY, planConditionalEstimate,
  requestsConditionalEstimate, type ConditionalEstimate,
} from "@/lib/conditionalEstimate";

type Props = {
  serviceSlug: string;
};

function answerDisclaimer(
  option: AnswerOptionDTO,
  accessBySlot: JobConfiguration["accessBySlot"],
): string | null {
  return appendFinishedWallDisclosure([
    option.disclaimer,
    ...(option.conditionalDisclaimers ?? [])
      .filter((disclaimer) =>
        disclaimer.accessClass === null ||
        disclaimer.accessClass === accessBySlot[disclaimer.accessSlot]
      )
      .map((disclaimer) => disclaimer.text),
  ], hasFinishedAccess(accessBySlot));
}

function appendMixedRouteExteriorDisclaimer(disclaimer: string | null, answers: Record<string, string>): string | null {
  const withFinished = appendFinishedWallDisclosure([disclaimer], mixedRouteHasFinishedSection(answers));
  if (!mixedRouteTouchesExteriorWall(answers)) return withFinished;
  return [withFinished, EXTERIOR_GFCI_WALL_CONTINGENCY_TEXT].filter(Boolean).join(" ");
}

type TerminalState =
  | { kind: "intro" }
  | { kind: "question"; question: QuestionDTO }
  | { kind: "estimate_question"; question: QuestionDTO; accessBySlot: JobConfiguration["accessBySlot"]; label: string }
  | { kind: "resolved"; priceCents: number; disclaimer: string | null; addedCrewHours: number }
  | { kind: "resolved_range"; lowPriceCents: number; highPriceCents: number; estimate?: ConditionalEstimate }
  | { kind: "reroute"; serviceId: string; reason: string }
  | {
      kind: "troubleshooting";
      /** What the customer told THIS service, in their own words — always
       *  available, unlike the answer's own disclaimer. */
      originServiceName: string;
      answerLabel: string;
      /** The answer's own disclaimer, when the seed author wrote one. Shown
       *  ALONGSIDE answerLabel, never instead of it — B.5. */
      note?: string | null;
    }
  | {
      kind: "photo_review";
      labels: string[];
      safetyNotes?: string[];
      floorPriceCents?: number | null;
      /** True when the route couldn't be completed, so booking must wait. */
      blocking?: boolean;
      /** Shown instead of the usual review copy when something went wrong. */
      message?: string;
    }
  // Price already settled; the photos are prep for the technician, not a
  // condition of booking. Driven by AnswerOption.photosBlockBooking = false.
  | { kind: "priced_photo_review"; labels: string[]; safetyNotes?: string[]; priceCents: number; disclaimer: string | null }
  | { kind: "repeat_location"; parentLineItemId: string; ui: RepeatLocationUI }
  // The tree reached a terminal answer and the SERVER is now asked for the
  // price (lib/guidedFlowPricing.ts). Used for derived services and for
  // fixture-height routes whose contractor labor settings stay server-side.
  // `then` is what a PRICED answer becomes; the answers asked about travel
  // with it.
  | {
      kind: "server_pricing";
      answers: Record<string, string>;
      then: { kind: "resolved"; disclaimer: string | null }
        | { kind: "priced_photo_review"; labels: string[]; safetyNotes?: string[]; disclaimer: string | null };
    };

/**
 * Interprets a Service's Question/AnswerOption tree at runtime. This is the
 * ONE component every service flow renders through — no per-service pages,
 * per the Phase 1 architecture decision. Answers accumulate as the customer
 * moves through the tree; a REROUTE_SERVICE branch carries those answers
 * forward into the new service so nothing is lost (the "no dead ends" rule).
 *
 * Every flow opens on an intro screen showing the service's name and
 * description before any questions are asked — so a customer who clicked
 * "Replace Standard Outlet" can confirm that's really what they meant
 * before committing to anything, rather than discovering a mismatch later.
 */
export default function GuidedFlowEngine({ serviceSlug }: Props) {
  // Storefront navigation carries the site slug. These were root paths,
  // working only because the legacy Elite redirects catch them.
  const base = useStorefrontBase();
  // ADR §2.2 — customer-facing calls carry the storefront identifier.
  const siteFetch = useSiteFetch();
  const router = useRouter();
  const [flow, setFlow] = useState<ServiceFlowDTO | null>(null);
  const [loading, setLoading] = useState(true);
  // Handoff §13-§15: accumulate the JOB — technician-hours, material, calendar
  // minutes, crew size — and price the finished configuration once. Summing
  // dollar modifiers and inferring labor afterwards is what this replaces.
  const [config, setConfig] = useState<JobConfiguration | null>(null);
  // Whether this customer already has services in their visit. If they do,
  // this service is an add-on: it anchors on whileWeThereBasePrice and is
  // NOT the primary job. Previously the flow always assumed it was the first
  // service, so anything added by browsing was charged the full standalone
  // rate — contradicting the promise made on the homepage and honored
  // correctly by /my-visit.
  const [isAddOn, setIsAddOn] = useState(false);
  // Kept separate from isAddOn: a visit can already contain work while this
  // particular service has no add-on price. The empty-visit education must
  // follow the visit, not infer it from this service's pricing capability.
  const [hasVisitItems, setHasVisitItems] = useState(false);
  // The troubleshooting reroute screen used to hardcode $249 in both the body
  // copy and the button, while the service record said $250 — so a customer
  // sent there from a failed outlet swap was quoted one number and charged
  // another. Read it from the service instead; the hardcode was the bug, not
  // the specific figure.
  /**
   * The contractor's diagnostic service, resolved by the server.
   *
   * Was a bare price fetched from a hard-coded Elite slug, with the button's
   * URL hard-coded separately. Both are now the one thing the server resolved
   * by ROLE, so the destination shown here is the destination /api/visit would
   * send the customer to. `null` means the lookup has not answered yet or
   * refused — the button fails closed rather than guessing a URL.
   */
  const [troubleshooting, setTroubleshooting] = useState<{
    id: string;
    /** Relative to the storefront root. Built by the server, not from parts. */
    path: string;
    basePrice: number | null;
    /** The contractor's own configured terms — never a duration or figure
     *  this component invents. See lib/troubleshooting.ts. */
    disclaimer: string | null;
  } | null>(null);
  // Stored under a reserved key in answersSnapshot rather than its own column
  // — it's part of the record of what the customer told us, same as any
  // answer, and it reaches the job sheet without extra plumbing.
  const [customerNote, setCustomerNote] = useState("");
  const [sameScopeQuantity, setSameScopeQuantity] = useState(1);
  const [addingToVisit, setAddingToVisit] = useState(false);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [state, setState] = useState<TerminalState | null>(null);
  // Every step the customer has already passed through, newest last. The
  // browser's own back button can't serve here: the whole flow lives at one
  // URL, so going back in history leaves the service entirely and throws
  // away every answer. Each entry snapshots the three things that change as
  // the customer moves, so stepping back restores the exact prior state
  // rather than trying to reverse-calculate it.
  const [history, setHistory] = useState<
    { state: TerminalState; config: JobConfiguration | null; answers: Record<string, string> }[]
  >([]);
  // Server-side mirror of `answers` — docs/design/guided-flow-session-v1.md.
  // Null until the create-or-resume call returns; nothing before that point
  // blocks the existing flow, so a failure here degrades to "answers aren't
  // saved across a reload," never to a broken booking. `version` is the
  // optimistic-concurrency token every write must present back.
  const [guidedFlowSession, setGuidedFlowSession] = useState<{
    id: string;
    version: number;
    entryServiceId: string | null;
    entryServiceSlug: string | null;
  } | null>(null);
  // Mirrors `guidedFlowSession` synchronously — `persistAnswers`'s save
  // queue below reads/writes this instead of the React state value so a
  // queued save always sees the version the immediately-prior queued save
  // actually resolved with, not a value captured in a stale closure or
  // still waiting on React's next render. `setSession` keeps both in sync;
  // nothing else should call `setGuidedFlowSession` directly.
  const sessionRef = useRef<{
    id: string;
    version: number;
    entryServiceId: string | null;
    entryServiceSlug: string | null;
  } | null>(null);
  // A validated handoff with carried answers should pick up inside the target
  // tree, not show the target service intro and make the customer start again.
  const autoStartHandoffRef = useRef(false);
  function setSession(
    next: { id: string; version: number; entryServiceId: string | null; entryServiceSlug: string | null } | null
  ) {
    sessionRef.current = next;
    setGuidedFlowSession(next);
  }
  // The save queue's own state — see persistAnswers below.
  const pendingSaveRef = useRef<Record<string, string> | null>(null);
  const savingRef = useRef(false);
  // Set the moment a 409 reveals a DIFFERENT writer moved this session
  // forward — see the 409 branch in runQueuedSave. Clearing the queue there
  // stops this tab from ever auto-sending a stale payload, but the customer
  // was still looking at a screen built from the answers that are now
  // wrong: the question or price on screen, and `history`'s undo stack,
  // both derived from a branch the OTHER writer's change may have replaced
  // entirely. Rendering gates on this — see the top of the render section —
  // so nothing the customer does next (answer a question, go Back, add to
  // visit) can act on that stale screen. It only clears once the customer
  // has seen the resynced state and explicitly continues.
  const [conflictNotice, setConflictNotice] = useState(false);

  useEffect(() => {
    setLoading(true);
    autoStartHandoffRef.current = false;
    try {
      clearStairWalkDrafts(window.sessionStorage);
    } catch {
      // Browser storage is optional. The route still works; only Back loses
      // its same-tab draft when storage is unavailable.
    }
    // The service fetch runs FIRST, sequentially, not inside the same
    // Promise.all as the session POST below — the reroute-handoff payload
    // can only be validated (`payload.targetServiceId === data.id`) once
    // `data.id` is known, and entry provenance from that SAME payload needs
    // to reach the session-creation call, not arrive after it.
    siteFetch(`/api/services/${serviceSlug}`)
      .then((r) => r.json())
      .then((data: ServiceFlowDTO) => {
        // Answers, a troubleshooting note, AND entry provenance carried over
        // from a reroute, if this is where one landed.
        //
        // Consumed once and cleared immediately: the payload is tagged with
        // the service it was meant for, so a stale one from earlier in the
        // session can't leak into an unrelated flow. Reuse is right for the
        // reroute that created it and wrong for anything else.
        // Parsing/filtering is a pure function (lib/rerouteHandoff.ts, tested
        // DB-free and DOM-free in scripts/verify-reroute-handoff.ts) — this is
        // just the browser-API plumbing around it: read, clear (single-use,
        // per the module docstring), hand the raw value to the pure function.
        let carried: Record<string, string> = {};
        let carriedNote = "";
        let matchedHandoff = false;
        let carriedEntryServiceId: string | undefined;
        let carriedEntryServiceSlug: string | undefined;
        try {
          const raw = sessionStorage.getItem(REROUTE_HANDOFF_KEY);
          sessionStorage.removeItem(REROUTE_HANDOFF_KEY);
          const consumed = consumeHandoffForTarget(
            raw,
            data.id,
            data.questions.map((q: QuestionDTO) => q.key)
          );
          carried = consumed.answers;
          carriedNote = consumed.customerNote;
          matchedHandoff = consumed.matchedTarget;
          carriedEntryServiceId = consumed.entryServiceId;
          carriedEntryServiceSlug = consumed.entryServiceSlug;
        } catch {
          // Storage unavailable. The customer answers again — not ideal, not
          // broken.
        }

        return Promise.all([
          Promise.resolve(data),
          // Tolerate a failure here rather than blocking the whole flow —
          // worst case the customer is treated as a first-time booker, which
          // is the old behavior, not a broken page.
          siteFetch("/api/visit")
            .then((r) => r.json())
            .catch(() => ({ lineItems: [] })),
          // Same tolerance: a session that can't be created/resumed just
          // means this visit isn't persisted mid-flow, not that the customer
          // can't book. Never awaited by anything that would block the page.
          siteFetch("/api/guided-flow-sessions", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              serviceSlug,
              entryServiceId: carriedEntryServiceId,
              entryServiceSlug: carriedEntryServiceSlug,
            }),
          })
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null),
          Promise.resolve(carried),
          Promise.resolve(carriedNote),
          Promise.resolve(matchedHandoff),
        ]);
      })
      .then(
        ([data, visit, session, carried, carriedNote, matchedHandoff]: [
          ServiceFlowDTO,
          { lineItems?: unknown[] },
          {
            id: string;
            version: number;
            consumedAnswers?: Record<string, string>;
            entryServiceId?: string | null;
            entryServiceSlug?: string | null;
          } | null,
          Record<string, string>,
          string,
          boolean,
        ]) => {
          const visitHasItems = (visit?.lineItems?.length ?? 0) > 0;
          const addOn = visitHasItems && data.whileWeThereBasePrice !== null;
          const continuesCustomerFacingService = matchedHandoff
            && INTERNAL_RECIPE_ONLY_SERVICE_SLUGS.some((slug) => slug === serviceSlug)
            && data.questions.length > 0;
          autoStartHandoffRef.current = matchedHandoff
            && Object.keys(carried).length > 0
            && data.questions.length > 0
            && !continuesCustomerFacingService;
          setFlow(data);
          setHasVisitItems(visitHasItems);
          setIsAddOn(addOn);
          setConfig(startDisplayConfiguration(data));
          // This is the next section of the customer-facing service they
          // already started, so a validated internal handoff skips the
          // duplicate service intro and asks its first real question.
          // A direct visit to an internal URL still begins normally.
          setState(continuesCustomerFacingService
            ? { kind: "question", question: data.questions[0] }
            : { kind: "intro" });
          setHistory([]);
          setSession(
            session
              ? {
                  id: session.id,
                  version: session.version,
                  entryServiceId: session.entryServiceId ?? null,
                  entryServiceSlug: session.entryServiceSlug ?? null,
                }
              : null
          );
          // Only an explicit reroute handoff may carry answers into a newly
          // opened service page. An ACTIVE server session can be an abandoned
          // draft from hours or days ago; silently replaying it made a normal
          // service-list click skip questions and jump to a price. The first
          // real answer below replaces that server mirror with this fresh
          // walk, so stale branch keys cannot merge back in.
          const hasCarried = Object.keys(carried).length > 0;
          setAnswers(hasCarried ? carried : {});
          if (carriedNote) setCustomerNote(carriedNote);
          setLoading(false);
        }
      );
  }, [serviceSlug]);

  // The fetch above must commit `flow`, `answers`, and the intro state before
  // advanceFrom can replay the carried answer through the destination tree.
  // This no-dependency effect observes that committed render exactly once;
  // the ref is cleared before startQuestions causes another render.
  useEffect(() => {
    if (!autoStartHandoffRef.current || loading || !flow || state?.kind !== "intro") return;
    autoStartHandoffRef.current = false;
    startQuestions();
  });

  // Ordered, coalesced mirror of `answers` to the server —
  // docs/design/guided-flow-session-v1.md §5. Never blocks the UI. Two
  // properties, both load-bearing:
  //
  // ORDERED: at most one PATCH for this session is ever in flight from this
  // tab at a time (`savingRef`). Calling this again while one is already
  // pending — Back, then re-answering, before a slow network has returned
  // the first save — does not fire a second, overlapping request; it just
  // records the newest payload (`pendingSaveRef`) and waits its turn. This
  // is what makes a same-tab 409 against this tab's OWN prior write
  // structurally impossible: the `expectedVersion` a queued save sends is
  // always the version the PREVIOUS queued save actually resolved with
  // (`sessionRef.current`, updated synchronously, not the React state value
  // — a closure captured before that update could still read the old one).
  // Previously, two answers in quick succession could each fire their own
  // PATCH with the SAME stale version, guaranteeing exactly this collision.
  //
  // COALESCED: if further calls arrive while a save is in flight, only the
  // LAST payload survives to be sent next — an intermediate answer already
  // superseded before its own turn never makes a wasted trip, and the
  // customer's final, latest intent is what is guaranteed to eventually
  // reach the server, not every intermediate one.
  //
  // A 409 that still happens after all of the above can only mean a
  // DIFFERENT writer moved this session forward — another tab, or another
  // device via Device Handoff, since this tab's own writes can no longer
  // race themselves. Per docs/design/guided-flow-session-v1.md §5, this tab
  // must not blindly overwrite that: the previous version of this function
  // claimed to resync on a 409 but never actually did, since the PATCH
  // route's 409 body nests the current state under `current` (`current.
  // version`), not at the top level `version` this code checked for — a
  // real, separate bug, fixed here. On a genuine 409 this tab's local
  // version resyncs to what the OTHER writer wrote; it does NOT retry this
  // tab's own payload on top of it.
  //
  // THAT ALONE WAS STILL NOT ENOUGH. The in-flight request's own payload
  // was correctly dropped on a 409, but the `finally` block below
  // unconditionally sent whatever was NEXT in `pendingSaveRef` — a payload
  // this tab may have queued from its OWN local state while that request
  // was still in flight, built in total ignorance of what the other writer
  // had just written. Auto-sending it, now that the version was resynced,
  // would succeed (the version is current) and silently overwrite the other
  // writer's newer answers with this tab's stale-relative-to-them ones —
  // the exact failure mode the "do not overwrite" rule above exists to
  // forbid, just one step later than the code was checking. A same-tab-only
  // 409 can no longer happen at all (that is what the ordering above
  // guarantees), so any 409 reaching this branch is guaranteed to be a
  // different writer, and the fix is to drop the pending queue too: the
  // next real user action builds a fresh payload on top of the version this
  // tab just learned about, rather than one queued before it knew.
  function persistAnswers(newAnswers: Record<string, string>) {
    pendingSaveRef.current = newAnswers;
    runQueuedSave();
  }

  function runQueuedSave() {
    if (savingRef.current) return; // the in-flight save picks this up in its `finally` below
    const session = sessionRef.current;
    const payload = pendingSaveRef.current;
    if (!session || payload === null) return;
    pendingSaveRef.current = null;
    savingRef.current = true;
    siteFetch(`/api/guided-flow-sessions/${session.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expectedVersion: session.version, consumedAnswers: payload }),
    })
      .then(async (r) => {
        const body = await r.json().catch(() => null);
        if (r.ok && typeof body?.version === "number") {
          // PATCH never touches entry provenance — carried over unchanged
          // from the current state, not re-fetched.
          setSession({ id: session.id, version: body.version, entryServiceId: session.entryServiceId, entryServiceSlug: session.entryServiceSlug });
        } else if (r.status === 409 && typeof body?.current?.version === "number") {
          setSession({ id: session.id, version: body.current.version, entryServiceId: session.entryServiceId, entryServiceSlug: session.entryServiceSlug });
          // Drop anything already queued behind this request — see the
          // comment above persistAnswers. It was built before this tab knew
          // about the other writer's change, and auto-sending it now would
          // overwrite that change rather than merely fail to see it.
          pendingSaveRef.current = null;
          // Clearing the queue stops THIS request's own follow-on, but the
          // customer's screen — `answers`, the question or price in `state`,
          // and the Back stack in `history` — is still built from the
          // branch this tab was on before the other writer changed things.
          // Left alone, the very next click (answer a question, hit Back,
          // add to visit) would merge that STALE `answers` object with one
          // new field and persist the result: for every key the other
          // writer touched, this tab still holds its own old value, so
          // that merge would send it right back to the server and quietly
          // overwrite a change that had already applied cleanly. Resync
          // fully — the same replay `startQuestions` already uses to
          // rebuild config/state from a stored answer map, not something
          // new — and require the customer to see it before doing anything
          // else. `history` resets to empty: every entry on that stack was
          // pushed while looking at the abandoned branch, so none of them
          // are a valid "previous step" for the resynced one.
          const resyncedAnswers: Record<string, string> = body.current.consumedAnswers ?? {};
          setAnswers(resyncedAnswers);
          setHistory([]);
          if (typeof body.current.customerNote === "string") setCustomerNote(body.current.customerNote);
          if (requestsConditionalEstimate(resyncedAnswers)) showConditionalEstimate(resyncedAnswers);
          else if (flow) advanceFrom(flow.questions[0]?.id ?? null, startDisplayConfiguration(flow), resyncedAnswers);
          setConflictNotice(true);
        }
      })
      .catch(() => {
        // Network failure — nothing to resync. The next queued or future
        // save still carries the latest local answers, using the last
        // known-good version, matching the original fire-and-forget
        // tolerance: booking never depends on this succeeding.
      })
      .finally(() => {
        savingRef.current = false;
        if (pendingSaveRef.current !== null) runQueuedSave();
      });
  }

  // Snapshot the CURRENT step before moving on. Called at the top of every
  // transition so the stack always holds where the customer just was.
  function pushHistory() {
    if (!state) return;
    setHistory((h) => [...h, { state, config, answers }]);
  }

  function goBack() {
    // Read straight from the current render rather than nesting these
    // setters inside a setHistory updater — React invokes updaters twice
    // under StrictMode, and an updater that triggers other state changes
    // is exactly the kind of side effect that makes that visible.
    if (history.length === 0) return;
    const previous = history[history.length - 1];
    // The intro is a reset boundary. Defend it independently of how this
    // history entry was constructed: old/abandoned branch answers must not
    // survive and silently auto-answer questions when Check My Price is
    // pressed again.
    const restoredAnswers = previous.state.kind === "intro" && flow
      ? answersBeforeGuidedFlow(flow.questions, previous.answers, replaySupplementalAnswerKeys)
      : previous.answers;
    setState(previous.state);
    setAnswers(restoredAnswers);
    // The full prior configuration, not just the two fields above. Without
    // this, `config` keeps whatever the abandoned branch folded into it —
    // re-answering the question this Back returned to then folds the NEW
    // answer onto that stale base instead of the one this step actually had,
    // and a component/price the customer just undid survives on a display
    // that was never rebuilt to drop it. (Independently reached the same
    // fix on the Routing V2 line — same underlying bug, same code path.)
    setConfig(previous.config);
    setHistory(history.slice(0, -1));
    // Mirror the trimmed answers to the session the same way every forward
    // answer already does (persistAnswers, same expectedVersion contract) —
    // otherwise the server's `consumedAnswers` still holds the abandoned
    // branch's keys, and a reload before the customer finishes re-answering
    // resumes from that stale, larger set instead of the trimmed one just
    // shown here.
    persistAnswers(restoredAnswers);
  }

  function startQuestions() {
    if (!flow) return;
    if (requestsConditionalEstimate(answers) && planConditionalEstimate(flow, answers).kind !== "UNAVAILABLE") {
      if (state) {
        const before = answersBeforeGuidedFlow(flow.questions, answers, replaySupplementalAnswerKeys);
        delete before[CONDITIONAL_ESTIMATE_KEY];
        setHistory((history) => [...history, { state, config, answers: before }]);
      }
      showConditionalEstimate(answers);
      return;
    }
    if (flow.questions.length > 0) {
      // A partial saved session may auto-replay several answers. The intro's
      // snapshot must represent the state BEFORE those answers, just as it
      // would on a first pass; keeping the complete saved map here is the
      // Back -> intro -> same skipped question loop this snapshot prevents.
      const replay = storedGuidedFlowReplay(
        flow.questions,
        flow.questions[0].id,
        answers,
        replaySupplementalAnswerKeys,
      );
      if (state) {
        setHistory((h) => [...h, { state, config, answers: replay.baseAnswers }]);
      }
      advanceFrom(flow.questions[0].id, config ?? startDisplayConfiguration(flow), answers);
    } else if (flow.bookingType === "REMOTE_QUOTE") {
      pushHistory();
      // No tree seeded for this service yet, but it's explicitly a
      // custom-quote job — route straight to photo review instead of
      // falsely resolving at $0 just because basePrice is null.
      setState({
        kind: "photo_review",
        labels: ["Photo of the area where the work is needed", "Your electrical panel, door open if possible"],
      });
    } else {
      pushHistory();
      // No qualifying questions at all, and it's a fixed-price service —
      // resolves immediately. Service.disclaimer (not an AnswerOption
      // disclaimer, since there's no branch here) still gets shown.
      // The anchor is the published price — While We're There when this is an
      // add-on, standalone otherwise.
      setState({
        kind: "resolved",
        // A service with no tree adds nothing: the baseline band is the estimate.
        addedCrewHours: 0,
        priceCents: (isAddOn ? flow.whileWeThereBasePrice : flow.basePrice) ?? 0,
        disclaimer: flow.disclaimer,
      });
    }
  }

  /**
   * Pure evaluation of one answer: fold it into the configuration and decide
   * where the customer goes next. Separated from the click handler so it can
   * also be driven by a previously-collected answer (§29) without a click.
   */
  function evaluate(
    option: AnswerOptionDTO,
    cfg: JobConfiguration,
    /** Needed for conditional components (§29). */
    ans: Record<string, string>
  ):
    | { kind: "continue"; config: JobConfiguration; nextQuestionId: string | null }
    | { kind: "terminal"; config: JobConfiguration; state: TerminalState } {
    // A referenced-service answer carries its primary AND add-on price
    // separately (lib/flow-types.ts) precisely because `isAddOn` — decided
    // here, from this visit's own state — determines which one applies.
    // Passing `option` straight to applyBranch would silently use whichever
    // shape happened to be on the DTO regardless of that; this resolves the
    // one that matches, the same way the anchor price two lines down does.
    const nextConfig = applyBranch(
      cfg,
      { ...option, referencedServicePriceCents: resolveReferencedServicePriceCents(option, isAddOn) },
      ans
    );

    // What the customer pays comes from the PUBLISHED price plus approved
    // increments — never from the calculated configuration. A service whose
    // field hours aren't established still sells at its published price;
    // only the internal suggestion is withheld (handoff §5/§31).
    //
    // A DERIVED service is always priced by the server: no published anchor
    // exists, and none is inferred. A legacy fixture-height route also asks
    // the server because its contractor labor settings are private. Both walk
    // the same tree and ask at the terminal answer — see guidedFlowPricing.ts.
    const anchor = isAddOn ? flow!.whileWeThereBasePrice : flow!.basePrice;
    // Height changes labor. Contractor labor rates and height percentages are
    // deliberately not shipped to the browser, so a completed height-aware
    // legacy route asks the same read-only server plan the booking write uses.
    const serverPriced = flowNeedsServerPricing(flow!.pricingMethod, ans);
    const priceSource = serverPriced
      ? { source: "SERVER" as const }
      : flowPriceSource(flow!.pricingMethod, nextConfig, anchor ?? null);
    const resolvedDisclaimer = appendMixedRouteExteriorDisclaimer(
      answerDisclaimer(option, nextConfig.accessBySlot),
      ans,
    );
    const total = priceSource.source === "PUBLISHED" ? priceSource.totalCents
      : priceSource.source === "PUBLISHED_REVIEW" ? priceSource.floorCents : 0;
    const serverPricing = (then: Extract<TerminalState, { kind: "server_pricing" }>["then"]): TerminalState =>
      ({ kind: "server_pricing", answers: ans, then });

    const fallbackPhotos = [
      "Photo of the area where the work is needed",
      "Your electrical panel, door open — leave the panel cover on",
    ];

    // A branch selecting components with no approved customer price can't be
    // booked at a number we invented. A missing published anchor may continue
    // long enough to collect useful scope. It may also reroute, because that
    // sells none of the origin service's work and the destination owns its own
    // price. Resolving this service without an anchor remains an immediate
    // review.
    if (
      priceSource.source === "PUBLISHED_REVIEW" &&
      !canCollectScopeBeforePublishedReview(flow!.pricingMethod, option.routeAction, nextConfig, anchor ?? null)
    ) {
      return {
        kind: "terminal",
        config: nextConfig,
        state: {
          kind: "photo_review",
          labels: option.requiredPhotoLabels.length > 0 ? option.requiredPhotoLabels : fallbackPhotos,
          safetyNotes: option.photoSafetyNotes,
          // Where the running total stood when we stopped. Only ever shown
          // as a floor.
          floorPriceCents: total,
        },
      };
    }

    switch (option.routeAction) {
      case "CONTINUE":
        return { kind: "continue", config: nextConfig, nextQuestionId: option.nextQuestionId };
      case "RESOLVE_INSTANT":
      case "RESOLVE_ADJUSTED":
        return {
          kind: "terminal",
          config: nextConfig,
          state: serverPriced
            ? serverPricing({ kind: "resolved", disclaimer: resolvedDisclaimer })
            : { kind: "resolved", priceCents: total, disclaimer: resolvedDisclaimer,
                addedCrewHours: nextConfig.addedCrewHours },
        };
      case "REROUTE_TROUBLESHOOTING":
        // originServiceName + answerLabel are ALWAYS available and carry the
        // one piece of context that matters ("what did the customer say"),
        // independent of whether this specific answer has its own authored
        // disclaimer — B.4/B.5. option.disclaimer, when present, is
        // additional framing on top, not a substitute for it.
        return {
          kind: "terminal",
          config: nextConfig,
          state: {
            kind: "troubleshooting",
            originServiceName: flow!.name,
            answerLabel: option.label,
            note: resolvedDisclaimer,
          },
        };
      case "PHOTO_REVIEW":
        // Two very different outcomes share this route action. When the photos
        // don't block booking, the answer has already determined the price, so
        // resolve it and collect the photos as preparation instead.
        if (!option.photosBlockBooking) {
          if (serverPriced) {
            return {
              kind: "terminal",
              config: nextConfig,
              state: serverPricing({ kind: "priced_photo_review", labels: option.requiredPhotoLabels,
                                     safetyNotes: option.photoSafetyNotes, disclaimer: resolvedDisclaimer }),
            };
          }
          return {
            kind: "terminal",
            config: nextConfig,
            state: {
              kind: "priced_photo_review",
              labels: option.requiredPhotoLabels,
              safetyNotes: option.photoSafetyNotes,
              priceCents: total,
              disclaimer: resolvedDisclaimer,
            },
          };
        }
        return {
          kind: "terminal",
          config: nextConfig,
          state: {
            kind: "photo_review",
            labels: option.requiredPhotoLabels,
            safetyNotes: option.photoSafetyNotes,
            // No client-side floor for a server-priced service.
            floorPriceCents: serverPriced ? null : total,
          },
        };
      case "REMOTE_QUOTE":
        return {
          kind: "terminal",
          config: nextConfig,
          state: {
            kind: "photo_review",
            labels: option.requiredPhotoLabels,
            safetyNotes: option.photoSafetyNotes,
            floorPriceCents: serverPriced ? null : total,
          },
        };
      case "REROUTE_SERVICE":
        // A reroute with no target used to fall through to a PRICED job at the
        // running total — the customer booked and paid for a service the tree
        // had just decided they were not buying. The server calls that INVALID,
        // so the storefront was the lenient one. Uncertain scope is a review,
        // and our own missing data is uncertain scope.
        if (!option.rerouteServiceId) {
          return {
            kind: "terminal",
            config: nextConfig,
            state: {
              kind: "photo_review",
              blocking: true,
              message: "We need to look at this one before we can price it.",
              labels: option.requiredPhotoLabels,
              safetyNotes: option.photoSafetyNotes,
            },
          };
        }
        return {
          kind: "terminal",
          config: nextConfig,
          state: { kind: "reroute", serviceId: option.rerouteServiceId, reason: option.label },
        };
      default:
        return {
          kind: "terminal",
          config: nextConfig,
          state: serverPriced
            ? serverPricing({ kind: "resolved", disclaimer: null })
            : { kind: "resolved", priceCents: total, disclaimer: null,
                addedCrewHours: nextConfig.addedCrewHours },
        };
    }
  }

  /**
   * Walk forward from a question, auto-answering any whose key the customer
   * has already answered (handoff §29).
   *
   * This is what stops the Lighting Control module re-asking the attic/
   * finished-space question that the Height/Access module already collected,
   * and what makes answers carried through a REROUTE_SERVICE actually useful
   * rather than merely preserved.
   *
   * Matching is by Question.key and AnswerOption.value, so two modules share
   * an answer only when they deliberately share a key.
   */
  function advanceFrom(
    questionId: string | null,
    cfg: JobConfiguration,
    ans: Record<string, string>
  ) {
    let config = cfg;
    let currentId = questionId;
    const replay = storedGuidedFlowReplay(
      flow?.questions ?? [],
      questionId,
      ans,
      replaySupplementalAnswerKeys,
    );
    // `replay` starts at the next question so it can build honest Back-button
    // snapshots for only the screens being skipped. It is intentionally NOT
    // the answer map used for evaluation: its base removes every answer owned
    // by the service tree, including answers already collected before
    // `questionId` and supplemental answers collected by a custom step.
    //
    // Rebuild the active answer map from the beginning of the tree instead.
    // This keeps the connected path (and its supplemental route measurements)
    // while still excluding disconnected answers from an abandoned branch.
    // Without this separation, the dedicated-circuit house walk reached its
    // legacy distance/acknowledgement auto-skip and then sent pricing only
    // those two answers, dropping the panel, appliance, stairs, and partial-
    // foundation measurements that determine the price.
    const activeReplay = storedGuidedFlowReplay(
      flow?.questions ?? [],
      flow?.questions[0]?.id ?? null,
      ans,
      replaySupplementalAnswerKeys,
    );
    const evaluationAnswers = activeReplay.replayedAnswers;
    let replayAnswers = replay.baseAnswers;
    const replayHistory: {
      state: TerminalState;
      config: JobConfiguration | null;
      answers: Record<string, string>;
    }[] = [];
    const commitReplayHistory = () => {
      if (replayHistory.length > 0) setHistory((h) => [...h, ...replayHistory]);
    };
    // A tree can be miswired into a cycle; auto-advance would spin forever.
    const visited = new Set<string>();

    while (currentId) {
      const question = flow?.questions.find((q) => q.id === currentId);
      if (!question || visited.has(question.id)) break;
      visited.add(question.id);

      const prior = ans[question.key];
      const priorOption = optionForStoredGuidedFlowAnswer(question, prior);

      // Nothing collected for this key yet — ask it.
      if (!priorOption) {
        commitReplayHistory();
        setConfig(config);
        setState({ kind: "question", question });
        return;
      }

      // Recreate the snapshot a real click on this question would have
      // pushed. Each replayed question therefore becomes a genuine Back
      // destination instead of being invisible navigation.
      replayHistory.push({
        state: { kind: "question", question },
        config,
        answers: { ...replayAnswers },
      });
      replayAnswers = { ...replayAnswers, [question.key]: ans[question.key]! };
      for (const key of replaySupplementalAnswerKeys(question)) {
        if (ans[key] !== undefined) replayAnswers[key] = ans[key];
      }

      const result = evaluate(priorOption, config, evaluationAnswers);
      config = result.config;
      if (result.kind === "continue") {
        currentId = result.nextQuestionId;
        continue;
      }
      commitReplayHistory();
      setConfig(config);
      setState(result.state);
      return;
    }

    // Ran out of questions, or hit a cycle.
    //
    // This used to resolve to a price — "fail safe to a price rather than a
    // dead end" — on the reasoning that a customer should always get an
    // answer. That was wrong twice over: the server would reject the line
    // anyway, so the price was a lie the customer saw first; and the
    // `?? 0` meant a failed calculation could show them $0.
    //
    // A review IS an answer. It's just not a number.
    console.error(
      `[flow] ${flow?.slug}: route did not terminate — ` +
        `${visited.size} question(s) walked from ${questionId}. Sending to review.`
    );
    commitReplayHistory();
    setConfig(config);
    setState({
      kind: "photo_review",
      labels: [
        "The area where the work is needed",
        "A wider photo of the room",
      ],
      safetyNotes: [],
      floorPriceCents: null,
      blocking: true,
      message: "We need to take a quick look at this one before confirming the price.",
    });
  }

  async function handleAnswer(
    question: QuestionDTO,
    option: AnswerOptionDTO,
    supplementalAnswers: Record<string, string | null> = {},
  ) {
    pushHistory();
    const newAnswers = { ...answers, [question.key]: option.value };
    for (const [key, value] of Object.entries(supplementalAnswers)) {
      if (value === null) delete newAnswers[key];
      else newAnswers[key] = value;
    }
    if (flow && !flow.timeAndMaterials && !requestsDedicatedCircuitPriceRange(newAnswers)
      && canStartConditionalEstimate(flow, question.key, option.value)) {
      newAnswers[CONDITIONAL_ESTIMATE_KEY] = question.key;
      continueConditionalEstimate(newAnswers);
      return;
    }
    setAnswers(newAnswers);
    persistAnswers(newAnswers);

    const result = evaluate(option, config ?? startDisplayConfiguration(flow!), newAnswers);

    if (result.kind === "continue") {
      // Skip straight past anything already answered.
      advanceFrom(result.nextQuestionId, result.config, newAnswers);
      return;
    }

    if (result.state.kind === "troubleshooting" && flow) {
      // Fetched on demand rather than up front — most flows never reach it.
      //
      // Sends WHICH SERVICE is asking, not which trade it is — G2. The server
      // reads that service's own tradeKey and scopes the lookup with it. The
      // page identifies itself; it does not get to say what it means.
      siteFetch(`/api/troubleshooting?serviceId=${encodeURIComponent(flow.id)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((t) =>
          setTroubleshooting(
            t && typeof t.id === "string" && typeof t.path === "string"
              ? { id: t.id, path: t.path, basePrice: t.basePrice ?? null, disclaimer: t.disclaimer ?? null }
              : null
          )
        )
        .catch(() => setTroubleshooting(null));
    }

    setConfig(result.config);
    setState(result.state);
  }

  function continueConditionalEstimate(nextAnswers: Record<string, string>) {
    setAnswers(nextAnswers);
    persistAnswers(nextAnswers);
    showConditionalEstimate(nextAnswers);
  }

  function showConditionalEstimate(nextAnswers: Record<string, string>) {
    if (!flow) return;
    const plan = planConditionalEstimate(flow, nextAnswers);
    if (plan.kind === "QUESTION") {
      setState({ ...plan, kind: "estimate_question" });
    } else if (plan.kind === "COMPLETE") {
      setState({ kind: "server_pricing", answers: nextAnswers, then: { kind: "resolved", disclaimer: null } });
    } else {
      setState({ kind: "photo_review", blocking: true, floorPriceCents: null,
        message: "We need a quick look to price all the possible outcomes.",
        labels: ["Photo of the area where the work is needed", "A wider photo of the room"] });
    }
  }

  // Shared by the plain resolved path and the price-locked photo path — the
  // only difference is whether any photos ride along.
  async function addToVisit(
    priceCents: number,
    photos?: { url: string; label: string }[],
    quantity = 1,
  ) {
    if (!flow) return;
    setAddingToVisit(true);
    let addedLineItemId: string | null = null;
    try {
      for (let index = 0; index < quantity; index++) {
        const res = await siteFetch("/api/visit", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            serviceId: flow.id,
            // Replayed and priced independently by the server for every item.
            // The first can establish the visit; all later copies therefore
            // receive the normal While We're There placement automatically.
            answersSnapshot: customerNote.trim()
              ? { ...answers, customer_note: customerNote.trim() }
              : answers,
            ...(requestsConditionalEstimate(answers) || requestsTileEndpointEstimate(flow.slug, answers)
              ? { expectedEstimateMaximumCents: priceCents } : {}),
            ...(index === 0 && photos && photos.length > 0 ? { photos } : {}),
          }),
        });
        // Don't navigate on a failed add — that would drop the customer on an
        // empty visit page with no idea their photos went nowhere. The queue is
        // untouched too, so a retry resumes rather than skipping a service.
        if (!res.ok) {
          // A server-priced service re-plans on write. If its economics or
          // approval changed after the price was shown, the server refuses to
          // store it and the homeowner sees a review — never the stale figure.
          if ((flow.pricingMethod === "DERIVED_RESOLVED_SCOPE" || requestsConditionalEstimate(answers)) && res.status === 409) {
            const body = await res.json().catch(() => null);
            if (body?.error === "ESTIMATE_CHANGED") {
              if (requestsConditionalEstimate(answers)) showConditionalEstimate(answers);
              else setState({ kind: "server_pricing", answers, then: { kind: "resolved", disclaimer: null } });
              return;
            }
            if (body?.error === "REVIEW_REQUIRED") {
              setState({
                kind: "photo_review",
                blocking: true,
                floorPriceCents: null,
                message: "We need to take a quick look at this one before confirming the price.",
                labels: Array.isArray(body.photoLabels) && body.photoLabels.length > 0
                  ? body.photoLabels
                  : ["Photo of the area where the work is needed", "A wider photo of the room"],
              });
              return;
            }
          }
          throw new Error("Could not add this to your visit");
        }
        const responseBody = await res.json().catch(() => null);
        if (typeof responseBody?.lineItemId === "string") addedLineItemId = responseBody.lineItemId;
      }

      // Mark the session COMPLETED only now — after the write it describes
      // has actually succeeded, never before (docs/design/
      // guided-flow-session-v1.md's completeSession doc comment). Best
      // effort: a failure here means bookkeeping alone is stale, not that
      // the booking itself is in doubt — the LineItem the response names is
      // the real record either way.
      // Read from the ref, not the `guidedFlowSession` closure value — a
      // queued save (persistAnswers) can resolve and advance the version
      // after this render but before this click, and completing against a
      // version this tab already knows is stale would 409 for no reason.
      const sessionForComplete = sessionRef.current;
      if (sessionForComplete) {
        siteFetch(`/api/guided-flow-sessions/${sessionForComplete.id}/complete`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ expectedVersion: sessionForComplete.version, lineItemId: addedLineItemId }),
        }).catch(() => {});
      }

      try {
        clearStairWalkDrafts(window.sessionStorage);
      } catch {
        // The visit was added successfully; storage cleanup is best effort.
      }

      // The first location is safely in the visit before the shortcut appears.
      // From here, every continuation is priced and written by the server from
      // that exact line — no inherited setup or discount is trusted to the UI.
      const repeatUI = repeatLocationUI(flow.slug, answers);
      if (quantity === 1 && addedLineItemId && repeatUI) {
        setHistory([]);
        setState({ kind: "repeat_location", parentLineItemId: addedLineItemId, ui: repeatUI });
        return;
      }

      finishAddedService();
    } finally {
      setAddingToVisit(false);
    }
  }

  function finishAddedService() {

    // If the service finder found more than one job in what the customer
    // typed, the rest are waiting. Go to the next one instead of the visit
    // page — being handed back a cart and asked to remember the second thing
    // is how the second thing doesn't get booked.
    //
    // advanceQueue returns null for the ordinary single-service case, and
    // also when this service isn't part of a run, so nothing changes for
    // anyone who arrived here any other way.
    const next = advanceQueue(serviceSlug);
    // BOTH destinations carry the storefront. "/my-visit" unscoped sent a
    // homeowner who had just added a $215 fixture on one contractor's site to
    // a different contractor's empty cart.
    router.push(next ? queuedServiceHref(next, base) : `${base}/my-visit`);
  }

  async function handleAddToVisit() {
    if (!flow || (state?.kind !== "resolved" && state?.kind !== "resolved_range")) return;
    if (state.kind === "resolved_range") await addToVisit(state.highPriceCents);
    else await addToVisit(state.priceCents, undefined, sameScopeQuantity);
  }

  // Server-priced route: the terminal answer was reached, so ask the server.
  // This covers derived services and legacy fixture-height routes whose labor
  // adjustment cannot be calculated from the public browser payload.
  // The request names the service and the answers; the storefront identifier
  // decides the tenant. Read-only on the server — nothing is added to a visit.
  // Anything but a clean PRICED answer is a review, never a number.
  useEffect(() => {
    if (!flow || state?.kind !== "server_pricing") return;
    const pending = state;
    let cancelled = false;
    const toReview = (message: string, labels: string[] = []) =>
      setState({ kind: "photo_review", blocking: true, message, floorPriceCents: null,
                 labels: labels.length > 0 ? labels : ["Photo of the area where the work is needed", "A wider photo of the room"] });
    const isConditional = requestsConditionalEstimate(pending.answers);
    const wantsRange = !isConditional && requestsDedicatedCircuitPriceRange(pending.answers);
    siteFetch(wantsRange ? "/api/price-range-evaluation" : "/api/price-evaluation", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ serviceId: flow.id, answers: pending.answers }),
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((ev) => {
        if (cancelled) return;
        if (ev?.outcome === "PRICED_RANGE" && ev.estimate) {
          setState({ kind: "resolved_range", lowPriceCents: ev.estimate.low.priceCents,
            highPriceCents: ev.estimate.high.priceCents, estimate: ev.estimate });
        } else if (wantsRange && ev?.outcome === "PRICED_RANGE"
            && typeof ev.lowPriceCents === "number" && typeof ev.highPriceCents === "number") {
          setState({ kind: "resolved_range", lowPriceCents: ev.lowPriceCents, highPriceCents: ev.highPriceCents });
        } else if (ev?.outcome === "PRICED" && typeof ev.priceCents === "number") {
          if (pending.then.kind === "priced_photo_review") {
            setState({ kind: "priced_photo_review", labels: pending.then.labels, safetyNotes: pending.then.safetyNotes,
                       priceCents: ev.priceCents, disclaimer: pending.then.disclaimer });
          } else {
            setState({ kind: "resolved", priceCents: ev.priceCents, disclaimer: pending.then.disclaimer, addedCrewHours: 0 });
          }
        } else if (ev?.outcome === "REROUTE" && typeof ev.targetServiceId === "string") {
          setState({ kind: "reroute", serviceId: ev.targetServiceId, reason: "" });
        } else {
          toReview(typeof ev?.message === "string" ? ev.message : "We need to take a quick look at this one before confirming the price.",
                   Array.isArray(ev?.photoLabels) ? ev.photoLabels : []);
        }
      })
      .catch(() => { if (!cancelled) toReview("We need to take a quick look at this one before confirming the price."); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, flow]);

  if (loading || !flow || !state) {
    return <div className="py-16 text-center text-slate">Loading...</div>;
  }

  // Gates EVERY step — question, resolved, review, whatever `state.kind`
  // resynced to — behind one explicit acknowledgment. `conflictNotice` is
  // set only by the 409 branch in runQueuedSave, after `answers`/`config`/
  // `state`/`history` have already been rebuilt from what the server
  // actually holds. The customer must see and dismiss this before any
  // further click reaches handleAnswer, goBack, or addToVisit — otherwise
  // the resync happening a render earlier than the customer noticed the
  // screen changed underneath them would defeat the point of asking them
  // to reorient first.
  if (conflictNotice) {
    return (
      <div className="rounded-lg border border-amber-300 bg-amber-50 p-6 text-center">
        <p className="font-medium text-slate-800">
          We picked up an update to this visit from another device.
        </p>
        <p className="mt-1 text-sm text-slate-600">
          We&apos;ve refreshed your answers to match. Please review before continuing.
        </p>
        <button
          onClick={() => setConflictNotice(false)}
          className="mt-4 rounded-md bg-electric px-4 py-2 text-sm font-medium text-white hover:opacity-90"
        >
          Continue
        </button>
      </div>
    );
  }

  // Wrapping every step here means no child component needs to know about
  // history — QuestionStep, PriceConfirmationCard and the photo screens are
  // all rendered through this and stay unchanged.
  function withBack(content: ReactNode) {
    return (
      <div>
        {history.length > 0 && (
          <button
            onClick={goBack}
            className="mb-4 inline-flex items-center gap-1.5 text-sm font-medium text-electric hover:underline"
          >
            <span aria-hidden="true">←</span> Back
          </button>
        )}
        {content}
      </div>
    );
  }

  if (state.kind === "intro") {
    // A service qualifies for one-tap booking only if there is genuinely
    // nothing left to determine: no questions to branch on, a real base
    // price, and not a remote quote (which has no settled price by
    // definition, however few questions it asks). Anything else keeps the
    // "Get My Price" step.
    const anchorPrice = isAddOn ? flow.whileWeThereBasePrice : flow.basePrice;

    const directBook =
      flow.questions.length === 0 &&
      flow.bookingType !== "REMOTE_QUOTE" &&
      anchorPrice !== null;

    // Can a homeowner answer honestly and still NOT get a price here?
    //
    // Read off the tree rather than the service, so it stays true for whatever
    // a contractor builds. A blocking photo review, a remote quote or a
    // hand-off all end somewhere other than a number on this service — and a
    // screen that promised "you'll see your exact price" would be lying on
    // exactly those routes.
    const mayNotQualify = flow.questions.some((q) =>
      q.options.some(
        (o) =>
          o.routeAction === "REMOTE_QUOTE" ||
          o.routeAction === "REROUTE_SERVICE" ||
          o.routeAction === "REROUTE_TROUBLESHOOTING" ||
          (o.routeAction === "PHOTO_REVIEW" && o.photosBlockBooking)
      )
    );

    return withBack(
      <ServiceIntro
        name={flow.name}
        description={flow.shortDescription}
        basePrice={anchorPrice}
        startingPriceLabel={flow.startingPriceLabel}
        pricingMethod={flow.pricingMethod}
        ctaLabel={flow.ctaLabel}
        icon={flow.icon}
        serviceSlug={serviceSlug}
        directBook={directBook}
        mayNotQualify={mayNotQualify}
        offersConditionalEstimate={!flow.timeAndMaterials && flow.questions.some((question) =>
          question.options.some((option) => canStartConditionalEstimate(flow, question.key, option.value)))}
        disclaimer={flow.disclaimer}
        isAddOn={isAddOn}
        hasVisitItems={hasVisitItems}
        sameVisitAvailable={flow.sameVisitAvailable}
        standalonePrice={flow.basePrice}
        // Structural, not a hardcoded slug — same field the "resolved" branch
        // below already keys its own note label on. A directBook service that
        // isn't TROUBLESHOOT_ONLY gets no onNoteChange, so ServiceIntro renders
        // exactly as it did before this field existed.
        note={customerNote}
        onNoteChange={flow.bookingType === "TROUBLESHOOT_ONLY" ? setCustomerNote : undefined}
        noteLabel="What should we tell the technician?"
        onContinue={directBook ? () => addToVisit(anchorPrice ?? 0) : startQuestions}
      />
    );
  }

  if (state.kind === "estimate_question") {
    return withBack(
      <>
        <p className="mb-3 rounded-card bg-sky-50 px-4 py-3 text-sm text-navy">
          <span className="block font-semibold">For this estimate</span>
          {state.label}
        </p>
        <QuestionStep
          question={state.question}
          answers={answers}
          accessBySlot={state.accessBySlot}
          isAddOn={isAddOn}
          pricingMethod="DERIVED_RESOLVED_SCOPE"
          serviceSlug={flow.slug}
          allowRoughDistance={!flow.timeAndMaterials && (flow.bookingType === "INSTANT" || flow.bookingType === "ADJUSTED")}
          routeDraftScope={guidedFlowSession?.id ?? "local"}
          onAnswer={(option, supplemental) => {
            pushHistory();
            const next = { ...answers, [state.question.key]: option.value };
            for (const [key, value] of Object.entries(supplemental ?? {})) {
              if (value === null) delete next[key];
              else next[key] = value;
            }
            continueConditionalEstimate(next);
          }}
        />
      </>
    );
  }

  if (state.kind === "question") {
    return withBack(
      <>
        <QuestionStep
          question={state.question}
          answers={answers}
          accessBySlot={config?.accessBySlot ?? {}}
          isAddOn={isAddOn}
          pricingMethod={flow.pricingMethod}
          serviceSlug={flow.slug}
          allowRoughDistance={!flow.timeAndMaterials && (flow.bookingType === "INSTANT" || flow.bookingType === "ADJUSTED")}
          routeDraftScope={guidedFlowSession?.id ?? "local"}
          onAnswer={(option, supplementalAnswers) => handleAnswer(state.question, option, supplementalAnswers)}
        />
        <RouteAssistQuestionAssist
          serviceSlug={serviceSlug}
          question={state.question}
          guidedFlowSessionId={guidedFlowSession?.id ?? null}
          onResolved={(option) => handleAnswer(state.question, option)}
        />
      </>
    );
  }

  if (state.kind === "resolved") {
    const repeatItemLabel = repeatSameScopeLabel(flow.slug);
    const heightAwareRepeat = flow.questions.some((question) => question.key === "fixture_height");
    // ADR-018 — the same resolved scope, read the other way. The band comes
    // from the contractor's approved calibration and the increment from the
    // components this route actually selected; nothing here is representative
    // or illustrative.
    if (flow.timeAndMaterials) {
      const estimate = estimateRange(
        {
          estimateLowCrewHours: flow.timeAndMaterials.estimateLowCrewHours,
          estimateHighCrewHours: flow.timeAndMaterials.estimateHighCrewHours,
          estimateApproved: flow.timeAndMaterials.estimateApproved,
          addedCrewHours: state.addedCrewHours,
          // Labor only in V1; materials are disclosed as additional rather
          // than quoted at a figure the markup rule cannot produce per part.
          materialCostCents: null,
        },
        { crewHourRateCents: flow.timeAndMaterials.crewHourRateCents,
          primaryMinimumCents: 0, roundingIncrementCents: 0, defaultPermitAdminCents: 0 },
      );
      return withBack(
        <EstimateRangeCard serviceName={flow.name} estimate={estimate} disclaimer={state.disclaimer} />
      );
    }
    // The diagnostic service has no questions of its own, so this is the
    // ONLY screen a homeowner sees before booking it — direct entry and a
    // troubleshooting reroute both land here. When a reroute pre-filled
    // customerNote (B.4), show it as an editable field so the homeowner can
    // see what will reach the technician and correct it, rather than
    // silently sending it.
    //
    // Offered on EVERY resolved service, not special-cased by slug — an
    // earlier version of this gated the note on
    // `flow.slug === "soundbar-installation"` (B.18), which
    // scripts/verify-theme-structure.ts correctly rejects: no customer-
    // facing component may branch on a specific contractor's specific
    // service identity, full stop, the same rule B.3's hardcoded
    // troubleshooting slug violated. `bookingType` is a structural,
    // platform-level field (the same kind of check TROUBLESHOOT_ONLY
    // already makes throughout this codebase), not an identity check, so
    // varying only the LABEL by booking type is fine; the field itself is
    // universal.
    //
    // Soundbar (B.18) still gets its job-prep facts (cable type/possession,
    // wall concealment — real information, just never a pricing decision)
    // through this same generic field, worded generically; so does every
    // other resolved service, for free, which is a small net UX
    // improvement rather than a workaround.
    return withBack(
      <PriceConfirmationCard
        serviceName={flow.name}
        ctaLabel={flow.ctaLabel}
        priceCents={state.priceCents}
        disclaimer={state.disclaimer}
        onAddToVisit={handleAddToVisit}
        note={customerNote}
        onNoteChange={setCustomerNote}
        noteLabel={
          flow.bookingType === "TROUBLESHOOT_ONLY"
            ? "What should we tell the technician?"
            : "Anything the technician should know before the visit? (optional)"
        }
        repeatItemLabel={repeatItemLabel}
        quantity={sameScopeQuantity}
        maxQuantity={MAX_SAME_SCOPE_QUANTITY}
        onQuantityChange={repeatItemLabel ? setSameScopeQuantity : undefined}
        additionalPriceCents={repeatItemLabel ? flow.whileWeThereBasePrice : null}
        additionalPriceIsStartingAt={heightAwareRepeat}
        busy={addingToVisit}
      />
    );
  }

  if (state.kind === "resolved_range") {
    return withBack(
      <PriceRangeConfirmationCard
        serviceName={flow.name}
        lowPriceCents={state.lowPriceCents}
        highPriceCents={state.highPriceCents}
        estimate={state.estimate}
        busy={addingToVisit}
        onAddToVisit={handleAddToVisit}
      />
    );
  }

  if (state.kind === "server_pricing") {
    return withBack(
      <div role="status" aria-live="polite" className="rounded-card border border-cardline bg-white p-8 text-center shadow-card">
        <p className="font-display text-lg font-semibold text-navy">Checking whether we can price this online…</p>
      </div>
    );
  }

  if (state.kind === "repeat_location") {
    return (
      <RepeatLocationStep
        serviceId={flow.id}
        parentLineItemId={state.parentLineItemId}
        ui={state.ui}
        onDone={finishAddedService}
        // Reloading uses the existing resume contract: terminal answers are
        // deliberately discarded on entry, so this starts at the service
        // intro while preserving the location already placed in My Visit.
        onStartFresh={() => window.location.reload()}
      />
    );
  }

  if (state.kind === "reroute") {
    return withBack(
      <RerouteNotice
        serviceId={state.serviceId}
        sourceSlug={flow.slug}
        reason={state.reason}
        autoContinue={isSingleChoiceEntryAlias(flow)}
        answers={answers}
        entryServiceId={guidedFlowSession?.entryServiceId}
        entryServiceSlug={guidedFlowSession?.entryServiceSlug}
      />
    );
  }

  if (state.kind === "troubleshooting") {
    // B.4: what will reach the technician, in the same words the destination
    // flow will pre-fill into its own editable note. Built here, once, from
    // context that's always available — not gated on this specific answer
    // having its own authored disclaimer (B.5). Pure function, tested
    // DB-free/DOM-free — see lib/rerouteHandoff.ts.
    const intakeNote = buildTroubleshootingNote(state.originServiceName, state.answerLabel, state.note);

    function bookTroubleshooting() {
      if (!troubleshooting) return;
      try {
        sessionStorage.setItem(
          REROUTE_HANDOFF_KEY,
          serializeHandoff({ targetServiceId: troubleshooting!.id, customerNote: intakeNote })
        );
      } catch {
        // Private browsing, or storage full. The customer starts the
        // diagnostic with an empty note instead of a pre-filled one — worth
        // swallowing, not worth blocking the booking over.
      }
      router.push(`${base}/${troubleshooting.path}`);
    }

    return withBack(
      <div className="rounded-card border border-cardline bg-white p-8 text-center shadow-card">
        <h2 className="font-display text-xl font-bold text-navy">
          This sounds like a troubleshooting job
        </h2>
        <p className="mx-auto mt-4 max-w-lg rounded-card bg-warmwhite p-4 text-left text-sm text-slate">
          {intakeNote}
        </p>
        <p className="mt-2 text-slate">
          Based on your answer, we&rsquo;d rather diagnose the issue first than have you book the
          wrong repair.
          {troubleshooting?.basePrice != null
            ? ` Our diagnostic visit is ${formatCents(troubleshooting.basePrice)}.`
            : ""}
        </p>
        {/* The contractor's own configured terms — never a duration this
            component invents (B.5). Same text a direct visitor to the
            diagnostic service sees via its own PriceConfirmationCard. */}
        {troubleshooting?.disclaimer && (
          <p className="mx-auto mt-2 max-w-lg text-left text-xs text-slate">
            {troubleshooting.disclaimer}
          </p>
        )}
        {/*
          No button until the server has said where it goes. A "Book
          Troubleshooting" button built from a guessed URL is worse than no
          button: it looks like the hand-off worked and lands on a 404. The
          same refusal the resolver makes, made visibly.
        */}
        {troubleshooting ? (
          <button
            onClick={bookTroubleshooting}
            className="mt-6 rounded-pill bg-electric px-7 py-3 font-semibold text-white hover:bg-electric-hover"
          >
            {troubleshooting.basePrice != null
              ? `Book Troubleshooting — ${formatCents(troubleshooting.basePrice)}`
              : "Book Troubleshooting"}
          </button>
        ) : (
          <p className="mt-6 text-sm text-slate">
            Give us a call and we'll get a diagnostic visit on the books.
          </p>
        )}
      </div>
    );
  }

  if (state.kind === "priced_photo_review") {
    return withBack(
      <PricedPhotoReview
        serviceName={flow.name}
        ctaLabel={flow.ctaLabel}
        priceCents={state.priceCents}
        disclaimer={state.disclaimer}
        labels={state.labels}
        safetyNotes={state.safetyNotes}
        note={customerNote}
        onNoteChange={setCustomerNote}
        onConfirm={(photos) => addToVisit(state.priceCents, photos)}
      />
    );
  }

  if (state.kind === "photo_review") {
    return withBack(
      <PhotoReviewNotice
        labels={state.labels}
        safetyNotes={state.safetyNotes}
        photosOptional={hasUncertainAnswer(answers) || state.labels.length === 0}
        floorPriceCents={state.floorPriceCents}
        note={customerNote}
        onNoteChange={setCustomerNote}
        serviceName={flow.name}
        serviceId={flow.id}
        answers={answers}
      />
    );
  }

  return null;
}
