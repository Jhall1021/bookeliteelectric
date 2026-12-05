import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { keywordFallback, screenForEmergency, type Candidate, type MatchResult } from "../lib/serviceMatch";

const catalog: Candidate[] = [
  ["upgrade-duplex-to-quad-outlet", "Convert an Existing Outlet to a Quad Outlet", "outlets-switches"],
  ["replace-standard-outlet", "Replace Standard Outlet", "outlets-switches"],
  ["replace-gfci-outlet", "Replace GFCI Outlet", "outlets-switches"],
  ["electrical-troubleshooting", "Electrical Troubleshooting", "troubleshooting"],
  ["new-120v-outlet", "New 120V Outlet — General Use", "new-outlets"],
  ["dedicated-120v-circuit-outlet", "New Dedicated Outlet", "new-outlets"],
  ["freezer-fridge-dedicated-circuit", "Freezer / Refrigerator Dedicated Circuit", "dedicated-circuits"],
  ["garage-door-opener-outlet", "New Garage Outlet", "new-outlets"],
  ["garage-door-opener-outlet-ev", "Garage Door Opener Outlet", "new-outlets"],
  ["new-240v-appliance-circuit", "New Dryer or Range Circuit & Outlet", "dedicated-circuits"],
  ["dryer-receptacle-replacement", "Remove and Replace Existing 220V Dryer Outlet", "outlets-switches"],
  ["new-ethernet-line", "Install New Ethernet / Network Line", "tv-data"],
  ["new-coax-line", "Install New Coax / Cable TV Line", "tv-data"],
  ["new-ceiling-light", "Install New Ceiling Light", "lighting"],
  ["replace-interior-light-fixture", "Replace Interior Light Fixture", "lighting"],
  ["replace-ceiling-fan", "Replace Existing Ceiling Fan", "fans"],
  ["fan-replacing-light", "Remove Existing Light and Replace with Ceiling Fan", "fans"],
  ["new-ceiling-fan", "Install New Ceiling Fan", "fans"],
  ["replace-bathroom-exhaust-fan", "Replace Bathroom Exhaust Fan", "fans"],
  ["replace-bathroom-exhaust-fan-with-light", "Replace Bathroom Exhaust Fan with Light", "fans"],
  ["tv-installation", "Professional TV Installation", "tv-data"],
  ["tv-install-existing-location", "Install TV in Existing Location", "tv-data"],
  ["otr-microwave-install", "Remove and Replace Existing Microwave", "appliances"],
  ["level-2-ev-charger", "Hardwired Level 2 EV Charger Installation", "dedicated-circuits"],
  ["video-doorbell-existing-wiring", "Video Doorbell — Existing Wiring", "exterior"],
  ["replace-led-dimmer", "Replace LED Dimmer", "outlets-switches"],
  ["generator-inlet-interlock", "Generator Inlet + Interlock", "dedicated-circuits"],
  ["usb-outlet-upgrade", "USB / USB-C Outlet Upgrade", "outlets-switches"],
].map(([slug, name, categorySlug]) => ({ slug, name, categorySlug }));

function outcome(result: MatchResult): string {
  if (result.kind === "suggestion") return result.serviceSlug;
  if (result.kind === "multi") return result.items.map(({ kind, ...item }) =>
    kind === "suggestion" && "serviceSlug" in item ? item.serviceSlug : kind).join("+");
  return result.kind;
}

const scenarios = [
  ["Turn my existing two-socket wall outlet into four sockets in the same spot", "upgrade-duplex-to-quad-outlet"],
  ["Upgrade a duplex receptacle to a quad", "upgrade-duplex-to-quad-outlet"],
  ["Make the existing outlet a 4 plug outlet", "upgrade-duplex-to-quad-outlet"],
  ["Swap the two-plug receptacle for four", "upgrade-duplex-to-quad-outlet"],
  ["Install four separate outlets in the basement", "new-120v-outlet"],
  ["Add a new standard outlet for a lamp in the bedroom", "new-120v-outlet"],
  ["I need an outlet for my phone charger", "new-120v-outlet"],
  ["My kitchen outlet stopped working", "electrical-troubleshooting"],
  ["The outlets in two rooms are dead", "electrical-troubleshooting"],
  ["Swap my worn outlet for another standard receptacle", "replace-standard-outlet"],
  ["Replace the outlet with test and reset buttons", "replace-gfci-outlet"],
  ["An outlet on its own breaker", "dedicated-120v-circuit-outlet"],
  ["A separate circuit for the freezer in my basement", "freezer-fridge-dedicated-circuit"],
  ["Add an outlet for a refrigerator in the garage", "freezer-fridge-dedicated-circuit"],
  ["Put in a garage door opener outlet", "garage-door-opener-outlet-ev"],
  ["I need a new outlet in my garage", "clarify"],
  ["Add an outlet", "new-120v-outlet"],
  ["Outlet", "clarify"],
  ["Replace the 220V outlet for my dryer", "dryer-receptacle-replacement"],
  ["Run a new 240V circuit for the dryer", "new-240v-appliance-circuit"],
  ["Hardwire a charger for my electric car", "level-2-ev-charger"],
  ["Run an RJ45 jack to the upstairs office", "new-ethernet-line"],
  ["Wired internet to the bedroom", "new-ethernet-line"],
  ["Add a cable TV wall jack", "new-coax-line"],
  ["Replace the pendant light over my kitchen island", "replace-interior-light-fixture"],
  ["Add a light where there isn't one now", "new-ceiling-light"],
  ["Hang a light above our dining table", "clarify"],
  ["Replace an old ceiling fan", "replace-ceiling-fan"],
  ["Swap a ceiling light for a fan", "fan-replacing-light"],
  ["Put a ceiling fan in a new location", "new-ceiling-fan"],
  ["Swap my noisy bathroom vent fan", "replace-bathroom-exhaust-fan"],
  ["Replace a bathroom exhaust fan with a light", "replace-bathroom-exhaust-fan-with-light"],
  ["Mount my television on the wall", "clarify"],
  ["Mount my cable TV on the wall", "clarify"],
  ["Replace the TV on its existing mount", "tv-install-existing-location"],
  ["Replace the microwave over my range", "otr-microwave-install"],
  ["Swap my LED dimmer", "replace-led-dimmer"],
  ["Service my generator", "unsure"],
  ["Help please", "unsure"],
  ["Run Ethernet upstairs and add an outlet for a lamp", "new-ethernet-line+new-120v-outlet"],
  ["Replace the island pendant and mount my television", "replace-interior-light-fixture+clarify"],
  ["Add an outlet and install a new ceiling fan", "new-120v-outlet+new-ceiling-fan"],
  ["Replace three outlets", "replace-standard-outlet"],
  ["Put in a bedroom outlet and a new ceiling fan", "new-120v-outlet+new-ceiling-fan"],
  ["Put an Ethernet jack in the den; service my generator", "new-ethernet-line+unsure"],
  ["Add a single quad outlet at a new location", "unsure"],
  ["Run a new cable line; mount my TV; add an outlet; replace my ceiling fan", "too_many"],
  ["Run Ethernet upstairs and run Ethernet downstairs", "new-ethernet-line"],
  ["Turn my existing outlet into four outlets in different rooms", "clarify"],
] as const;

const argv = process.argv.slice(2);
const catalogPath = argv.find((arg) => !arg.startsWith("--"));
const services: Candidate[] = catalogPath ? JSON.parse(readFileSync(catalogPath, "utf8")) : catalog;
const failures = scenarios.flatMap(([phrase, expected]) => {
  const actual = outcome(keywordFallback(phrase, services));
  return expected === actual ? [] : [{ phrase, expected, actual }];
});
console.log(`${scenarios.length - failures.length}/${scenarios.length} search phrases matched expectations.`);
if (failures.length) console.table(failures);
if (!argv.includes("--report")) {
  assert.equal(failures.length, 0);
  assert(screenForEmergency("My panel is sparking and I need a new quad outlet").isEmergency);
  assert.equal(outcome(keywordFallback("convert a duplex into a quad", services.filter((s) => s.slug !== "upgrade-duplex-to-quad-outlet"))), "unsure");
  assert.deepEqual(scenarios.map(([phrase]) => outcome(keywordFallback(phrase, services))),
    scenarios.map(([phrase]) => outcome(keywordFallback(phrase, [...services].reverse()))));
}
