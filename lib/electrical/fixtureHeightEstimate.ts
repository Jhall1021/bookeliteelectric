export const FIXTURE_HEIGHT_LIMIT_KEY = "fixture_height_limit";
export const FIXTURE_HEIGHT_WITHIN_LIMIT = "within_14";
const COMBINED_HEIGHT_OPTION = "over_14_or_unsure";
const HEIGHT_OPTIONS = ["under_10", "11_12", "13_14"] as const;

type HeightOption = {
  id: string;
  value: string;
  label: string;
  routeAction: string;
  nextQuestionId: string | null;
};

type HeightQuestion = { id: string; key: string; prompt: string; helpText: string | null; options: readonly HeightOption[] };

export function fixtureHeightScenarios(question: { options: readonly Omit<HeightOption, "id">[] }) {
  const priced = HEIGHT_OPTIONS.map((value) =>
    question.options.find((option) => option.value === value && option.routeAction === "CONTINUE" && option.nextQuestionId));
  return priced.every((option) => option !== undefined) ? priced : [];
}

export function questionsWithFixtureHeightEstimate<Q extends HeightQuestion>(questions: Q[]): Q[] {
  const height = questions.find(({ key }) => key === "fixture_height");
  const remote = height?.options.find(({ value, routeAction }) => value === COMBINED_HEIGHT_OPTION && routeAction === "REMOTE_QUOTE");
  if (!height || !remote || fixtureHeightScenarios(height).length === 0
    || questions.some(({ key }) => key === FIXTURE_HEIGHT_LIMIT_KEY)) return questions;

  const limitId = `${height.id}-estimate-limit`;
  const limit = {
    ...height,
    id: limitId,
    key: FIXTURE_HEIGHT_LIMIT_KEY,
    prompt: "Can you confirm the work is 14 feet or less above the floor or ground?",
    helpText: "A rough check is fine. We can compare the prices for heights within this limit.",
    options: [
      { ...remote, id: `${remote.id}-within`, value: FIXTURE_HEIGHT_WITHIN_LIMIT, label: "Yes, 14 feet or less" },
      { ...remote, id: `${remote.id}-cannot-confirm`, value: "cannot_confirm", label: "No, or I can’t tell" },
    ],
  };
  return [...questions.map((question) => question === height ? {
    ...question,
    helpText: "Choose the closest height. If you don’t know it, we’ll ask one quick question to see whether we can estimate the price.",
    options: question.options.flatMap((option) => option === remote ? [
      { ...remote, label: "Over 14 feet" },
      { ...remote, id: `${remote.id}-check-limit`, value: "check_height_limit", label: "I don’t know", routeAction: "CONTINUE", nextQuestionId: limitId,
        requiredPhotoLabels: [], photoGroups: [], photosBlockBooking: false },
    ] : [option]),
  } : question), limit];
}
