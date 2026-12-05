import type { PrismaClient } from "@prisma/client";
import { PLUMBING_EMERGENCY_PATTERNS } from "./plumbing/intents";
import { HVAC_EMERGENCY_PATTERNS } from "./hvac/intents";

/**
 * "Tell us what you need" — turning a sentence into a service.
 *
 * The problem this solves isn't search. It's that homeowners don't know what
 * the work is called. "The light over my kitchen island" is a pendant. "My
 * outlet stopped working" is troubleshooting, not a replacement. A category
 * menu asks people to already know the answer.
 *
 * THREE STAGES, IN THIS ORDER, AND THE ORDER MATTERS
 *
 *   1. Safety screen — deterministic keywords, no model involved
 *   2. Cache — most sentences have been typed before
 *   3. Classification — the model, against the live catalog
 *
 * The safety screen runs FIRST and never calls anything. If the API is slow,
 * down, rate-limited or simply wrong, someone typing "burning smell from my
 * panel" still gets told to phone rather than being offered a booking. That
 * is not a thing to make probabilistic.
 *
 * A MATCH IS A SUGGESTION, NEVER A DESTINATION
 *
 * Nothing here navigates anyone anywhere. It returns a suggestion the
 * customer confirms, because choosing the service has price consequences —
 * describe a chandelier, get sent to Standard Light Fixture, and you've been
 * quoted $305 for a $530 job. A wrong guess a customer accepts silently is
 * worse than no guess at all.
 *
 * And it never pre-fills the question tree. Suggesting a service is
 * navigation. Answering "yes, there's attic access" because someone mentioned
 * an attic would be the model making a pricing decision from a sentence,
 * which is the thing this whole architecture exists to prevent.
 */

export type Candidate = { slug: string; name: string; categorySlug: string };

export type MatchResult =
  | { kind: "emergency"; matched: string[]; message: string }
  /**
   * Narrowed to a few, but one question short of certain.
   *
   * "Hang a light over my dining room table" is Replace Interior Light
   * Fixture or Install New Ceiling Light depending on whether there's one
   * there now — and those are different prices, so guessing is wrong.
   *
   * Being unsure was already handled. The mistake was that unsure had one
   * destination: the full service list. Sending someone to browse seventy
   * services when the answer is one of two, and the question that separates
   * them is "is there a light there now", is giving up in front of the
   * customer.
   */
  | { kind: "clarify"; question: string; candidates: Candidate[] }
  | { kind: "suggestion"; serviceSlug: string; categorySlug: string; serviceName: string; confidence: number; reason: string }
  | { kind: "out_of_scope"; message: string }
  | { kind: "unsure"; message: string }
  /**
   * More than one job in one sentence.
   *
   * "An outlet for a phone charger in my bedroom and a new dining room light"
   * is two services, and the finder used to have nowhere to put that. The
   * nearest available answer was clarify — two candidate buttons, one of
   * which the customer picks — which quietly dropped half the request while
   * looking like a confident answer.
   *
   * Worse than dropping it: booked separately, two jobs pay two service-call
   * minimums. Two half-hour jobs are $375 on one visit and $500 on two.
   *
   * Each item is resolved independently, so a request that's one real service
   * and one thing Elite doesn't do comes back as exactly that rather than
   * collapsing to whichever half was easier.
   */
  | { kind: "multi"; items: MatchItem[] }
  /**
   * A punch list. Past three, resolving each one through a text box is worse
   * than the service list, so this points there instead of returning nine
   * half-confident guesses.
   */
  | { kind: "too_many"; count: number; message: string };

/**
 * One job within a multi-service request.
 *
 * `label` is the customer's own words for this part, so the answer can be
 * shown against what they asked for rather than against a service name they
 * never used.
 */
export type MatchItem =
  | { kind: "suggestion"; label: string; serviceSlug: string; categorySlug: string; serviceName: string; confidence: number; reason: string }
  | { kind: "clarify"; label: string; question: string; candidates: Candidate[] }
  | { kind: "out_of_scope"; label: string; message: string }
  | { kind: "unsure"; label: string };

/** Past this, the service list is a better tool than a text box. */
export const MAX_INTENTS = 3;

/**
 * Phrases that mean "stop, phone us" — Electrical's own contribution.
 *
 * Deliberately over-inclusive. A false positive costs one phone call that
 * might have been a booking. A false negative is someone booking a $250
 * outlet swap for an active fire hazard, three days out. Those are not
 * comparable, so this errs heavily toward catching.
 *
 * Phrases rather than single words where the single word is ambiguous:
 * "flickering" alone is usually a loose bulb, but a whole house flickering
 * is often a failing neutral, which is genuinely dangerous.
 *
 * TRADE-AUTHORED, TRADE-NEUTRAL AT RUNTIME — G5.
 *
 * This is Electrical's list, kept exactly where it was. It is combined below
 * with Plumbing's and HVAC's own lists into one registry that runs for every
 * storefront regardless of which trade that contractor is enrolled in —
 * see EMERGENCY_PATTERNS and screenForEmergency's own comment for why.
 */
const ELECTRICAL_EMERGENCY_PATTERNS: { pattern: RegExp; why: string }[] = [
  { pattern: /\b(burn(ing|t|ed)?|smoke|smoking|smell.*(burn|smoke|electrical)|electrical smell)\b/i, why: "burning or smoke" },
  { pattern: /\b(spark(s|ing|ed)?|arc(ing|ed)?)\b/i, why: "sparking" },
  { pattern: /\b(shock(ed|ing|s)?|electrocut)/i, why: "electric shock" },
  { pattern: /\b(fire|flame|melt(ed|ing)?|scorch|charred?)\b/i, why: "fire or heat damage" },
  // Both word orders. "hot outlet" and "outlet is hot" are the same
  // report, and only one of them was being caught — people far more often
  // say the second.
  { pattern: /\b(hot|warm)\s+(outlet|receptacle|switch|breaker|panel|wire|cover|plug)/i, why: "something hot to the touch" },
  { pattern: /\b(outlet|receptacle|switch|breaker|panel|wire|cover|plug|plate)\b[^.]{0,20}\b(is|feels|gets|getting|was|really)\b[^.]{0,15}\b(hot|warm)\b/i, why: "something hot to the touch" },
  { pattern: /\b(buzz|hum)(ing)?\s*(sound|noise|from)?\s*(in|from|at)?\s*(the\s+)?(panel|breaker|box|outlet|switch)/i, why: "buzzing at the panel" },
  { pattern: /\bwater\s+(in|near|on|leak).*(panel|breaker|box|outlet)/i, why: "water near electrical equipment" },
  { pattern: /\b(whole|entire)\s+(house|home).*(flicker|dim|surg)/i, why: "whole-house flickering" },
  { pattern: /\bpanel\b.*\b(hot|burn|smell|spark|buzz|water)\b/i, why: "a problem at the panel" },
];

/**
 * The union — G5.
 *
 * ONE screen, run for every contractor regardless of enrolled trade. Not a
 * dispatch: this file never asks which trade a contractor offers, and never
 * will — see screenForEmergency below. A pattern list is authored by the
 * trade that knows it (Electrical's above; Plumbing's in
 * lib/plumbing/intents.ts; HVAC's in lib/hvac/intents.ts), but at runtime
 * there is no distinction between them. Missing a genuine emergency because
 * a contractor "doesn't do that trade" is not an available failure mode —
 * the emergency screen never selects a service, a price, or a trade; it
 * selects nothing but "call us", so widening its vocabulary costs the same
 * one phone call regardless of whose pattern caught it.
 */
const EMERGENCY_PATTERNS: { pattern: RegExp; why: string }[] = [
  ...ELECTRICAL_EMERGENCY_PATTERNS,
  ...PLUMBING_EMERGENCY_PATTERNS,
  ...HVAC_EMERGENCY_PATTERNS,
];

/**
 * The one message. Trade-neutral, and deliberately does not diagnose —
 * it names categories of danger a homeowner can recognize (fire, CO, gas)
 * without asserting which one is present, and it never names a component or
 * a cause. Exported so app/api/service-match/route.ts has no second copy.
 */
export const EMERGENCY_MESSAGE =
  "This may involve an immediate safety hazard, so online booking has been stopped. If there is fire or smoke, a sounding carbon monoxide alarm, a gas odor, or anyone is in immediate danger, leave the affected area and call 911 or the appropriate gas utility from outside. Otherwise, stay clear of the affected equipment and call us so we can help determine the safest next step.";

/**
 * Runs before anything else. No network, no model, no dependencies.
 *
 * TRADE-NEUTRAL BY SIGNATURE, NOT JUST BY BEHAVIOR — G5. This takes exactly
 * one argument: the customer's own words. No contractor id, no trade, no
 * ContractorTrade lookup. That is not an oversight to fill in later; it is
 * the property that makes the union safe (see EMERGENCY_PATTERNS above).
 * Narrowing this to accept a trade and dispatch on it would silently
 * reopen the exact coverage gap G5 closed — a Plumbing or HVAC storefront
 * running Electrical's list alone. scripts/verify-service-match.ts pins
 * this signature.
 */
export function screenForEmergency(text: string): { isEmergency: boolean; matched: string[] } {
  const matched = EMERGENCY_PATTERNS.filter((p) => p.pattern.test(text)).map((p) => p.why);
  return { isEmergency: matched.length > 0, matched: [...new Set(matched)] };
}

/**
 * Remove anything that identifies a person before it's stored.
 *
 * People put their address in a search box. And their phone number, because
 * a box that says "tell us what you need" reads like a contact form to
 * plenty of them.
 *
 * The corpus is worth keeping — it's how we learn what homeowners call
 * things. None of that value depends on knowing who typed it, so the
 * identifying parts come out before anything is written down. Done at the
 * point of storage rather than trusting every future reader of the table.
 */
export function stripIdentifiers(text: string): string {
  return text
    .replace(/\b\d{3}[-.\s]?\d{3}[-.\s]?\d{4}\b/g, "[phone]")
    .replace(/\b[\w.+-]+@[\w-]+\.[\w.]+\b/gi, "[email]")
    // House number plus a street word. Catches "12 Oak Street"; leaves
    // "12 recessed lights" alone.
    .replace(
      /\b\d{1,5}\s+[\w\s]{1,25}\b(street|st|avenue|ave|road|rd|lane|ln|drive|dr|court|ct|circle|cir|boulevard|blvd|way|place|pl|terrace|ter)\b\.?/gi,
      "[address]"
    )
    .trim();
}

/** Lowercased, punctuation stripped, whitespace collapsed — the cache key. */
export function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\w\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

const GENERIC_WORDS = new Set([
  "remove", "replace", "replacement", "install", "installation", "installed",
  "new", "existing", "and", "the", "a", "an", "my", "our", "your", "with",
  "for", "to", "in", "on", "of", "up", "need", "needs", "want", "get",
  "service", "add", "put", "fix", "change", "swap", "out", "please", "would",
  "like", "can", "you", "we", "is", "are", "it", "that", "this", "have",
]);

const REPLACEMENT = /\b(?:replace|swap|change|old|existing|worn)\b/;
const NEW_LOCATION = /\b(?:add|new|another|install|put in|no existing|where there isn t one)\b/;
const OUTLET = /\b(?:outlet|receptacle|socket)s?\b/;
const QUAD_OUTLET = /\b(?:quad|two gang|double gang)\b|\b(?:four|4)\s+(?:plugs?|sockets?|outlets?)\b/;
const EXISTING_DUPLEX = /\b(?:existing|duplex|two (?:plugs?|sockets?)|2 (?:plugs?|sockets?))\b/;
const POWER_LOSS = /\b(?:stopped working|not working|doesn t work|won t work|no power|dead|keeps? tripping)\b/;

type SearchIntent = { slugs: string[]; question?: string };
const suggest = (...slugs: string[]): SearchIntent => ({ slugs });
const clarify = (question: string, ...slugs: string[]): SearchIntent => ({ slugs, question });

function electricalIntent(query: string): SearchIntent | undefined {
  if (OUTLET.test(query) && POWER_LOSS.test(query)) return suggest("electrical-troubleshooting");
  if (/\b(?:duplex|quad|outlets?|receptacles?|sockets?)\b/.test(query)
    && (QUAD_OUTLET.test(query) || (/\b(?:four|4)\b/.test(query) && EXISTING_DUPLEX.test(query)))
    && (EXISTING_DUPLEX.test(query) || /\b(?:convert|upgrade|quad|two gang|double gang)\b/.test(query))) {
    if (/\bnew (?:location|spot)\b/.test(query)) return suggest();
    if (/\b(?:separate|different (?:locations|rooms))\b/.test(query)) {
      return clarify("Do you want four sockets at the existing outlet, or separate new outlets?", "upgrade-duplex-to-quad-outlet", "new-120v-outlet");
    }
    return suggest("upgrade-duplex-to-quad-outlet");
  }
  if (/\b(?:ethernet|rj ?45|cat ?[56]e?|wired internet|network jack)\b/.test(query)) return suggest("new-ethernet-line");
  if (/\b(?:coax(?:ial)?|cable jack)\b/.test(query)
    || (/\bcable tv\b/.test(query) && /\b(?:line|jack|outlet|wiring)\b/.test(query))) return suggest("new-coax-line");
  if (/\b(?:ev (?:charger|charging)|electric (?:car|vehicle) charger|charger for (?:my |an )?electric (?:car|vehicle)|level 2 charger)\b/.test(query)) {
    return suggest("level-2-ev-charger");
  }
  if (/\b(?:garage door opener)\b/.test(query) && OUTLET.test(query)) return suggest("garage-door-opener-outlet-ev", "garage-door-opener-outlet");
  if (/\b(?:freezer|fridge|refrigerator)\b/.test(query) && (OUTLET.test(query) || /\bcircuit\b/.test(query))) {
    return suggest("freezer-fridge-dedicated-circuit", "dedicated-120v-circuit-outlet");
  }
  if (/\b(?:dryer|range|stove)\b/.test(query) && /\b(?:circuit|220v|240v)\b/.test(query) && /\b(?:new|run|add)\b/.test(query)) {
    return suggest("new-240v-appliance-circuit");
  }
  if (OUTLET.test(query) && REPLACEMENT.test(query) && /\b(?:dryer|range|stove)\b/.test(query)) {
    return suggest(/\bdryer\b/.test(query) ? "dryer-receptacle-replacement" : "range-receptacle-replacement");
  }
  if (/\b(?:dedicated (?:circuit|outlet)|own (?:circuit|breaker)|separate (?:circuit|breaker))\b/.test(query)) {
    return suggest("dedicated-120v-circuit-outlet");
  }
  if (OUTLET.test(query)) {
    if (/\busb(?: c)?\b/.test(query)) return suggest("usb-outlet-upgrade");
    if (/\b(?:gfci|gfi|test and reset)\b/.test(query) && REPLACEMENT.test(query)) return suggest("replace-gfci-outlet");
    if (/\b(?:outside|outdoor|exterior|weatherproof)\b/.test(query) && NEW_LOCATION.test(query)) return suggest("exterior-gfci-standard");
    if (/\b(?:replace|swap|change)\b/.test(query) || (REPLACEMENT.test(query) && !NEW_LOCATION.test(query))) return suggest("replace-standard-outlet");
    if (/\bgarage\b/.test(query)) return clarify("What will you plug into the outlet?", "garage-door-opener-outlet", "new-120v-outlet", "new-240v-appliance-circuit");
    if (NEW_LOCATION.test(query) || /\b(?:lamp|phone charger)\b/.test(query)) return suggest("new-120v-outlet");
    return clarify("Is this a new outlet or a replacement in the same spot?", "new-120v-outlet", "replace-standard-outlet");
  }
  if (/\b(?:bathroom|bath)\b/.test(query) && /\b(?:fan|vent)\b/.test(query)) {
    return suggest(/\b(?:light|combo)\b/.test(query) ? "replace-bathroom-exhaust-fan-with-light" : "replace-bathroom-exhaust-fan");
  }
  if (/\b(?:ceiling fan|fan)\b/.test(query) && /\b(?:light|fixture)\b/.test(query) && REPLACEMENT.test(query)) {
    return suggest("fan-replacing-light");
  }
  if (/\bceiling fan\b/.test(query)) {
    if (REPLACEMENT.test(query)) return suggest("replace-ceiling-fan");
    if (NEW_LOCATION.test(query)) return suggest("new-ceiling-fan");
    return clarify("Is there a ceiling fan there already?", "new-ceiling-fan", "replace-ceiling-fan");
  }
  if (/\b(?:pendant|ceiling light|light fixture|hang a light|add a light|light over|light above)\b/.test(query)
    && !/\b(?:outdoor|outside|exterior|recessed|sconce|chandelier|floodlight)\b/.test(query)) {
    if (REPLACEMENT.test(query)) return suggest("replace-interior-light-fixture");
    if (NEW_LOCATION.test(query)) return suggest("new-ceiling-light");
    return clarify("Is there already a light fixture in that spot?", "replace-interior-light-fixture", "new-ceiling-light");
  }
  if (/\b(?:tv|television)\b/.test(query) && /\b(?:mount|wall|hang|replace)\b/.test(query)) {
    if (/\b(?:existing mount|same mount|already mounted)\b/.test(query)) return suggest("tv-install-existing-location");
    return clarify("Do you already have a TV mounted in that spot?", "tv-installation", "tv-install-existing-location");
  }
  if (/\bmicrowave\b/.test(query) && REPLACEMENT.test(query)) {
    return suggest("otr-microwave-install");
  }
}

function matchFallbackJob(label: string, services: Candidate[]): MatchItem {
  const query = normalize(label);
  const intent = electricalIntent(query);
  if (intent) {
    const available = intent.slugs.filter((slug) => services.some((service) => service.slug === slug));
    if (intent.question && available.length < 2) return { kind: "unsure", label };
    return parseItem({
      label,
      slug: intent.question ? null : available[0],
      candidates: intent.question ? available : null,
      clarify: intent.question,
      confidence: 0.65,
    }, services, label);
  }

  const words = (value: string) => new Set(normalize(value).split(" ").filter((word) =>
    word.length >= 2 && !GENERIC_WORDS.has(word)));
  const asked = words(query);
  const matches = services.flatMap((service) => {
    const name = words(service.name);
    const overlap = [...name].filter((word) => asked.has(word)).length;
    if (overlap < 2 && query !== normalize(service.name)) return [];
    return [{ slug: service.slug, score: overlap / name.size }];
  }).sort((a, b) => b.score - a.score);
  const [best, second] = matches;
  const slug = best && best.score >= 0.5 && (!second || best.score > second.score) ? best.slug : null;
  return parseItem({ label, slug, confidence: 0.55 }, services, label);
}

export function keywordFallback(text: string, services: Candidate[]): MatchResult {
  const parts = text.replace(/\bremove and replace\b/gi, "replace").split(
    /\s*;\s*|(?:,\s*|\s+and\s+(?:also\s+)?)(?=(?:(?:add|install|replace|mount|run|hardwire|swap|fix|hang|service)|(?:an? )?new)\b)/i,
  ).map((part) => part.trim()).filter(Boolean);
  if (parts.length > MAX_INTENTS) return tooManyJobs(parts.length);
  return collapseItems(parts.map((part) => matchFallbackJob(part, services)));
}

/**
 * What the model is asked.
 *
 * Built from the LIVE catalog rather than a fixed list, so a service added in
 * the admin is findable immediately with no deploy — and so this works for
 * the next contractor, whose catalog is different.
 */
export function buildPrompt(
  text: string,
  services: { slug: string; name: string; shortDescription: string | null }[]
): string {
  const catalog = services
    .map((s) => `${s.slug} | ${s.name.trim()}${s.shortDescription ? ` — ${s.shortDescription}` : ""}`)
    .join("\n");

  return `A homeowner has described what they need from a residential electrician. Work out how many separate jobs they've described, then match each one to a service from the list.

SERVICES
${catalog}

WHAT THEY TYPED
"${text}"

Reply with JSON only, no other text:
{"items": [{"label": "their words for this job", "slug": "the-service-slug" or null, "candidates": ["slug", "slug"] or null, "clarify": "a question" or null, "confidence": 0.0 to 1.0, "reason": "one short sentence, addressed to the homeowner", "outOfScope": true or false}], "distinctJobs": 1}

HOW MANY JOBS

Most requests are one job and produce one item. Some are two or three.

  "an outlet for a phone charger in my bedroom and a new dining room light"
  -> TWO. Different work in different rooms.

  "install an outlet and a switch in my bedroom"
  -> TWO. An outlet and a switch are separate work even in one room.

  "replace the three broken outlets in my kitchen"
  -> ONE. Same work repeated. Quantity is chosen later, not here.

  "my kitchen lights flicker and the outlets by the sink are dead"
  -> ONE. Two symptoms of what is probably one fault. Troubleshooting covers
     it, and splitting symptoms would sell two visits for one problem.

Split on DIFFERENT WORK — never on different rooms, several fittings of the
same kind, or several symptoms of one fault. When you can't tell, prefer
FEWER items. A customer can always add another service; being sold two jobs
for one piece of work is worse.

Set distinctJobs to how many you found. If it is more than ${MAX_INTENTS},
say so in distinctJobs and return an empty items array — a longer list is
handled better by the full service list than by this.

FOR EACH JOB

Put the homeowner's own words for that part in label — five words or so,
taken from what they typed. Then work through these in order and stop at the
first that applies:

1. NOT SOMETHING THIS LIST COVERS — generators, pools, solar, commercial,
   appliance repair. Set outOfScope true. Better to say so than offer the
   nearest thing.

2. ONE SERVICE CLEARLY FITS. Set slug. Match on the WORK, not the words:
   "light over my island" is a pendant, which is a standard light fixture.
   "outlet stopped working" is troubleshooting, not replacement.

   Changing an existing two-socket outlet into four sockets in the same spot
   is a quad outlet conversion when offered. Count of separate outlet locations
   is a different request. A dead outlet calls for troubleshooting.

   When they ask for a new outlet, what they'll plug in helps decide. A fridge, freezer,
   air conditioner, microwave, space heater or shop equipment needs its own
   circuit — that's the dedicated circuit service, not the standard outlet.
   An outlet for a lamp or a TV is the standard one.

3. TWO OR THREE COULD FIT AND ONE FACT WOULD DECIDE. This is the common case
   and you should expect to use it often. Set slug null, list them in
   candidates, and put the deciding fact in clarify as a question.

     "hang a light over my dining room table"
     -> the replace-a-fixture service and the new-light-location service
     -> "Is there a light fixture there now, or would this be a new spot?"

     "I need a new outlet in my garage"
     -> the standard outlet, the 240V garage outlet, the door-opener outlet
     -> "What will you be plugging in?"

   Ask only about what they can SEE. Is something there now, does it hang or
   sit flat, inside or outside, what will be plugged in. Never about wiring,
   boxes, circuits, amperage or anything behind a wall — they can't answer
   that and shouldn't have to.

4. NOTHING IN THE LIST IS CLOSE. Only now, slug null and candidates null.

Do not reach 4 because deciding was hard. A vague description is normally
case 3, not case 4 — the homeowner described their situation perfectly well,
it just maps to more than one of your services. Asking them one short question
is the right answer, and it's much better than sending them to browse seventy
services.

Confidence below 0.5 means you're guessing — prefer case 3 over a guess.

These four cases apply to each job SEPARATELY. One job being out of scope
says nothing about the other: "put in a bedroom outlet and service my
generator" is one real service and one we don't do, and both belong in the
answer. Never drop a job because another one was easier to place.`;
}

/** One job as the model described it, before it's been checked against the catalog. */
type RawItem = {
  label?: string | null;
  slug?: string | null;
  candidates?: string[] | null;
  clarify?: string | null;
  confidence?: number;
  reason?: string;
  outOfScope?: boolean;
};

type CatalogService = { slug: string; name: string; categorySlug: string };

/**
 * Resolve ONE job against the catalog.
 *
 * The whole of the old single-service logic, unchanged in behavior and now
 * shared: a one-job request runs through this and is returned in exactly the
 * shape it always was, so every existing path in the UI keeps working.
 */
function parseItem(item: RawItem, services: CatalogService[], fallbackLabel: string): MatchItem {
  const label = (item.label ?? "").trim() || fallbackLabel;

  if (item.outOfScope) {
    return {
      kind: "out_of_scope",
      label,
      message:
        "That's not something we handle through the website. Give us a call and we'll let you know if we can help.",
    };
  }

  // Two or three candidates plus the question that separates them. Checked
  // before the unsure path, since this is the better answer whenever it's
  // available.
  if (item.clarify && item.candidates?.length) {
    const found = item.candidates
      .map((slug) => services.find((s) => s.slug === slug))
      .filter((s): s is CatalogService => !!s)
      .slice(0, 3)
      .map((s) => ({ slug: s.slug, name: s.name.trim(), categorySlug: s.categorySlug }));
    if (found.length >= 2) {
      return { kind: "clarify", label, question: item.clarify, candidates: found };
    }
    // Exactly one survived, so the others were slugs that don't exist. The
    // question no longer makes sense with a single option — but the one real
    // candidate is still a better answer than sending someone to browse
    // seventy services because a slug was mistyped.
    if (found.length === 1) {
      return {
        kind: "suggestion",
        label,
        serviceSlug: found[0].slug,
        categorySlug: found[0].categorySlug,
        serviceName: found[0].name,
        // Low: this is the salvage of a partly-wrong answer, and the UI
        // shows "this might be" rather than "this sounds like".
        confidence: 0.4,
        reason: item.reason ?? "",
      };
    }
  }

  if (!item.slug) return { kind: "unsure", label };

  // The model can only be trusted to return a slug that exists if we check.
  const svc = services.find((s) => s.slug === item.slug);
  if (!svc) return { kind: "unsure", label };

  return {
    kind: "suggestion",
    label,
    serviceSlug: svc.slug,
    categorySlug: svc.categorySlug,
    serviceName: svc.name.trim(),
    confidence: typeof item.confidence === "number" ? item.confidence : 0.5,
    reason: item.reason ?? "",
  };
}

/** Drop the per-item label to get back the original single-service shape. */
function asSingle(item: MatchItem): MatchResult {
  switch (item.kind) {
    case "suggestion":
      return {
        kind: "suggestion",
        serviceSlug: item.serviceSlug,
        categorySlug: item.categorySlug,
        serviceName: item.serviceName,
        confidence: item.confidence,
        reason: item.reason,
      };
    case "clarify":
      return { kind: "clarify", question: item.question, candidates: item.candidates };
    case "out_of_scope":
      return { kind: "out_of_scope", message: item.message };
    case "unsure":
      return { kind: "unsure", message: "" };
  }
}

/**
 * Parse the model's reply, tolerating the ways JSON tends to arrive.
 *
 * Accepts both shapes. The current prompt asks for {items:[...]}; a reply in
 * the older single-object form is read as one item, so a cached response or a
 * model that ignores the new instruction still resolves rather than dropping
 * to unsure.
 *
 * A single job comes back in exactly the shape it always did. Only a genuine
 * multi-job request produces the new kind, which is what keeps this from
 * being a rewrite of every path in the UI.
 */
export function parseResponse(raw: string, services: CatalogService[]): MatchResult {
  let parsed: { items?: RawItem[]; distinctJobs?: number } & RawItem;
  try {
    const cleaned = raw.replace(/```json|```/g, "").trim();
    parsed = JSON.parse(cleaned);
  } catch {
    return { kind: "unsure", message: "" };
  }

  const distinct =
    typeof parsed.distinctJobs === "number" ? parsed.distinctJobs : undefined;

  // A punch list. Reported even though items is empty, so the customer is
  // told what happened rather than shown a shrug.
  if (distinct !== undefined && distinct > MAX_INTENTS) return tooManyJobs(distinct);

  // Older single-object shape.
  const rawItems: RawItem[] = Array.isArray(parsed.items)
    ? parsed.items
    : [parsed as RawItem];

  const items = rawItems
    .slice(0, MAX_INTENTS)
    .map((it, i) => parseItem(it, services, `Part ${i + 1}`));

  return collapseItems(items);
}

function tooManyJobs(count: number): MatchResult {
  return { kind: "too_many", count, message: `That's ${count} separate jobs. Pick them from the full service list to group them into one visit.` };
}

function collapseItems(items: MatchItem[]): MatchResult {
  if (items.length === 0) return { kind: "unsure", message: "" };
  if (items.length === 1) return asSingle(items[0]);

  // Two identical suggestions mean the model split one job in half. Collapse
  // rather than offering the same service twice — quantity is chosen in the
  // flow, not here.
  const slugs = new Set(
    items.filter((i) => i.kind === "suggestion").map((i) => (i as { serviceSlug: string }).serviceSlug)
  );
  const allSameService =
    items.every((i) => i.kind === "suggestion") && slugs.size === 1;
  if (allSameService) return asSingle(items[0]);

  return { kind: "multi", items };
}

/**
 * Record what was asked, and whether the suggestion was any good.
 *
 * The corpus is worth more than the feature. It shows which services are
 * named in words nobody uses, which work people want that isn't offered, and
 * where the matching is wrong — and it doubles as the cache.
 *
 * Never stores anything but the phrasing. No name, no address, no session.
 */
export async function recordQuery(
  db: PrismaClient,
  contractorId: string,
  normalized: string,
  raw: string,
  result: MatchResult,
  meta?: { source?: string; inputTokens?: number; outputTokens?: number }
) {
  const slug = result.kind === "suggestion" ? result.serviceSlug : null;
  // A clarify isn't recorded as a match — the whole point is that we don't
  // know which service it is yet, and caching one of the candidates would
  // turn "we asked" into "we guessed" for the next person who types it.
  //
  // A multi isn't either, and for a sharper reason: the cache is keyed on
  // normalized text and returns ONE slug. Storing a two-job request against
  // whichever service came first would mean the next person to phrase it the
  // same way is silently served half their request, straight from cache,
  // without the model ever running. The `slug` line above already yields null
  // for it — this note is here so it stays that way.
  const outcome = {
    suggestion: "SUGGESTED",
    clarify: "CLARIFIED",
    emergency: "EMERGENCY",
    out_of_scope: "OUT_OF_SCOPE",
    unsure: "BROWSE",
    multi: "MULTI",
    too_many: "TOO_MANY",
  }[result.kind];

  // ADR-008: keyed on (contractorId, normalizedText). It was keyed on the
  // phrase alone, which meant a second contractor's write UPDATED the first
  // contractor's row — matched slug, confidence, outcome, source, rawExamples
  // and the token counters, which are cost attribution.
  await db.serviceQuery.upsert({
    where: { contractorId_normalizedText: { contractorId, normalizedText: normalized } },
    create: {
      contractorId,
      normalizedText: normalized,
      rawExamples: [stripIdentifiers(raw).slice(0, 200)],
      matchedServiceSlug: slug,
      confidence: result.kind === "suggestion" ? result.confidence : null,
      isEmergency: result.kind === "emergency",
      outOfScope: result.kind === "out_of_scope",
      outcome,
      source: meta?.source ?? "fallback",
      totalInputTokens: meta?.inputTokens ?? 0,
      totalOutputTokens: meta?.outputTokens ?? 0,
      timesAsked: 1,
    },
    update: {
      timesAsked: { increment: 1 },
      matchedServiceSlug: slug,
      confidence: result.kind === "suggestion" ? result.confidence : null,
      outcome,
      source: meta?.source ?? "fallback",
      totalInputTokens: { increment: meta?.inputTokens ?? 0 },
      totalOutputTokens: { increment: meta?.outputTokens ?? 0 },
    },
  });
}
