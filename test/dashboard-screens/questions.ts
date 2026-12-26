import { fullStatusFixture } from "../../src/dashboard/test/fixtures";
import { statusApi, type Screen } from "./screen";

const full = fullStatusFixture();
const question = full.questions[0]!;
question.answerable = true;
question.claimedBy = null;
const api = statusApi(full);

export default [
  {
    name: "question-answer-form",
    path: "/issues/ENG-103#issue-questions",
    api,
    act: async (page) => {
      await page.locator("#issue-questions").waitFor();
    },
  },
] satisfies Screen[];
