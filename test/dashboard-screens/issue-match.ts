import { fullStatusFixture } from "../../src/dashboard/test/fixtures";
import { waitForIssueView, statusApi, type Screen } from "./screen";

function match(state: "met" | "missing" | "settled" | "empty"): Screen {
  const full = fullStatusFixture();
  const itemId = "ENG-101";
  const verdict = full.verdicts.find((v) => v.itemId === itemId)!;
  verdict.issueMatch = {
    itemId,
    review: "review",
    points:
      state === "empty"
        ? []
        : [
            {
              id: "one",
              text: "Retry the export when the server is busy",
              verdict: "met",
              proof: "src/export.ts:88",
              reason: "Retries on 429.",
            },
            {
              id: "two",
              text: "Ask a person after five attempts",
              verdict: state === "met" ? "met" : "missing",
              reason:
                state === "met"
                  ? "Covered by the retry limit test."
                  : "The exporter stops silently after the last attempt.",
              ...(state === "settled"
                ? {
                    choice: {
                      by: "Jamie Chen",
                      at: "2026-10-09T21:55:00.000Z",
                      decision: "not_needed",
                    },
                  }
                : {}),
            },
          ],
    notAskedFor:
      state === "met"
        ? []
        : [{ location: "src/settings.ts:92", what: "Added a setting for the retry delay." }],
  };
  return {
    name: "issue-match-" + state,
    path: "/issues/" + itemId + "#issue",
    widths: [1440, 390],
    api: statusApi(full),
    async act(page) {
      await waitForIssueView(page);
    },
  };
}
export default [match("met"), match("missing"), match("settled"), match("empty")];
