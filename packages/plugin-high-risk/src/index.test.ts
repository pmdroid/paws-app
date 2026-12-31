import { expect, test } from "bun:test";
import type {
  CheckInput,
  CheckParts,
  FileChange,
  ReviewOutcome,
  Verdict,
} from "../../../src/plugins/api";
import plugin from "./index";

const { check } = plugin();

const auth: FileChange = { path: "src/auth/session.ts", change: "changed" };
const clean: ReviewOutcome = {
  id: "security-review",
  state: "passed",
  carried: false,
  findings: ["P3"],
};

async function run(
  files: readonly FileChange[],
  { byReviews, reviews = [] }: { byReviews?: boolean; reviews?: readonly ReviewOutcome[] } = {},
): Promise<Verdict> {
  const paws: Pick<CheckParts, "changes" | "reviews"> & { signal: AbortSignal } = {
    signal: new AbortController().signal,
    changes: { matched: async () => files },
    reviews: { results: async () => reviews },
  };
  const input: CheckInput = {
    itemId: "item",
    checkId: "high-risk",
    attemptId: "attempt",
    round: 1,
    repository: "fixture/repository",
    base: "a".repeat(40),
    head: "b".repeat(40),
    config: byReviews === undefined ? {} : { approve_when_reviews_are_clean: byReviews },
  };
  return check.run(paws, input);
}

const reasonFor = async (reviews: readonly ReviewOutcome[]) => {
  const verdict = await run([auth], { byReviews: true, reviews });
  if (verdict.kind !== "needs_approval") return verdict.kind;
  const last = verdict.show.at(-1);
  return last?.kind === "text" && last.once ? last.text : "no reason";
};

test("it asks a person and lists each matched file with what happened to it", async () => {
  const files: FileChange[] = [
    auth,
    { path: "src/auth/new.ts", change: "added" },
    { path: "src/auth/old.ts", change: "removed" },
  ];
  for (const byReviews of [undefined, false])
    expect(await run(files, { byReviews, reviews: [clean] })).toEqual({
      kind: "needs_approval",
      question: "This work changes high-risk files. Is each of these changes right?",
      show: [
        {
          kind: "text",
          title: "Changed files",
          text: "src/auth/session.ts\nsrc/auth/new.ts (added)\nsrc/auth/old.ts (removed)",
        },
      ],
    });
  expect(await run([])).toEqual({ kind: "pass", evidence: [] });
});

test("with the option, it passes only when every review read this commit and found nothing above P3", async () => {
  const independent = { ...clean, id: "independent-review", findings: [] };
  expect(await reasonFor([clean, independent])).toBe("pass");
  const refused: [Partial<ReviewOutcome>, string][] = [
    [{ findings: ["P3", "P2"] }, "independent-review reported a P2 finding."],
    [{ findings: ["P2", "P0"] }, "independent-review reported a P0 finding."],
    [{ findings: null }, "independent-review has no list of findings that Paws can read."],
    [{ carried: true }, "independent-review read an earlier commit, not this one."],
    [{ state: "skipped", findings: null }, "independent-review was skipped."],
    [{ state: "not_passed" }, "independent-review did not pass."],
  ];
  for (const [change, reason] of refused)
    expect(await reasonFor([clean, { ...independent, ...change }])).toBe(reason);
  expect(await reasonFor([])).toBe("This check names no review under `after`.");
});

test("a long list is split over several texts and never cut", async () => {
  const files = Array.from({ length: 900 }, (_, at): FileChange => ({
    path: `src/auth/${"x".repeat(60)}/${at}.ts`,
    change: "changed",
  }));
  const verdict = await run(files);
  if (verdict.kind !== "needs_approval") throw new Error(verdict.kind);
  const texts = verdict.show.map((entry) => (entry.kind === "text" ? entry.text : ""));
  expect(texts.length).toBeGreaterThan(1);
  expect(texts.every((text) => text.length <= 20_000)).toBe(true);
  expect(texts.join("\n").split("\n")).toEqual(files.map(({ path }) => path));
  const many = Array.from({ length: 4000 }, (_, at): FileChange => ({
    path: `${"y".repeat(240)}/${at}`,
    change: "changed",
  }));
  expect(await run(many)).toMatchObject({ kind: "blocked" });
});
