import { describe, expect, test } from "bun:test";
import { recheckDigest } from "./canonical";
import { parsePolicy } from "./document";
import { loadMemoryPolicy, PUBLIC_POLICY_PATH } from "./resolve";

const SKILL = ".agents/skills/review/SKILL.md";

const ITEMS = `items:
  - id: lint
    kind: command
    gate: beforePR
    exec: ["bun", "run", "lint"]
    timeoutSeconds: 60
    fast: true
  - id: behaviors-changed
    kind: command
    gate: beforePR
    exec: ["bun", "test"]
    timeoutSeconds: 600
  - id: independent-review
    kind: review
    gate: beforePR
    skill: ${SKILL}
    independence: { differentSession: true, differentModel: true }
    failOn: P1
`;

function load(text: string) {
  const encode = (value: string) => new TextEncoder().encode(value);
  return loadMemoryPolicy(
    new Map([
      [PUBLIC_POLICY_PATH, encode(`specVersion: "0.1"\n${text}`)],
      [SKILL, encode("# Review\n")],
    ]),
  );
}

function policy(text: string) {
  const loaded = load(text);
  if (!loaded.ok || loaded.absent) throw new Error(loaded.ok ? "absent" : loaded.message);
  return loaded.policy;
}

function failure(text: string): string {
  const loaded = load(text);
  if (loaded.ok) throw new Error("expected a policy error");
  return loaded.message;
}

describe("review_first and fast", () => {
  test("review_first and fast parse onto the resolved policy and command", () => {
    const loaded = policy(`review_first:\n  since_reviews: [independent-review]\n${ITEMS}`);
    expect(loaded.unknownKeys).toEqual([]);
    expect(loaded.review_first).toEqual({ since_reviews: ["independent-review"] });
    expect(loaded.items.find((item) => item.id === "lint")).toMatchObject({ fast: true });
    expect(loaded.items.find((item) => item.id === "behaviors-changed")).not.toHaveProperty("fast");
    expect(policy(`review_first: {}\n${ITEMS}`).review_first).toEqual({});
  });

  test("both keys change the digest", () => {
    const plain = policy(ITEMS.replace("    fast: true\n", "")).digest;
    expect(policy(ITEMS).digest).not.toBe(plain);
    expect(policy(ITEMS.replace("fast: true", "fast: false")).items[0]).not.toHaveProperty("fast");
    expect(policy(`review_first: {}\n${ITEMS}`).digest).not.toBe(policy(ITEMS).digest);
    expect(
      policy(`review_first:\n  since_reviews: [independent-review]\n${ITEMS}`).digest,
    ).not.toBe(policy(`review_first: {}\n${ITEMS}`).digest);
  });

  test("fast alone keeps the recheck digest, so accepted work stays accepted", () => {
    const marked = ITEMS.replace("    fast: true\n", "    fast: true\n    recheck: true\n");
    expect(recheckDigest(policy(marked))).not.toBe("");
    expect(recheckDigest(policy(marked))).toBe(
      recheckDigest(policy(marked.replace("    fast: true\n", ""))),
    );
  });

  test("review_first without a fast command or with an unknown review is refused", () => {
    expect(failure(`review_first: {}\n${ITEMS.replace("    fast: true\n", "")}`)).toBe(
      `${PUBLIC_POLICY_PATH}: review_first needs at least one fast command`,
    );
    expect(
      failure(
        `review_first: {}\n${ITEMS.replace("    fast: true\n", '    fast: true\n    paths: ["src/**"]\n')}`,
      ),
    ).toBe(
      `${PUBLIC_POLICY_PATH}: review_first needs at least one fast command without paths or except`,
    );
    expect(failure(`review_first:\n  since_reviews: [missing]\n${ITEMS}`)).toBe(
      `${PUBLIC_POLICY_PATH}: review_first.since_reviews names missing, which is not a check`,
    );
    expect(failure(`review_first:\n  since_reviews: [lint]\n${ITEMS}`)).toBe(
      `${PUBLIC_POLICY_PATH}: review_first.since_reviews names lint, which is a command check, not a review`,
    );
    expect(failure(`review_first:\n  since_reviews: []\n${ITEMS}`)).toContain(
      "/review_first/since_reviews",
    );
    expect(failure(`review_first:\n  later: true\n${ITEMS}`)).toContain("has unknown key 'later'");
  });

  test("fast is only allowed as a boolean on commands", () => {
    const parsed = parsePolicy(`specVersion: "0.1"\n${ITEMS.replace("fast: true", "fast: 1")}`);
    expect(parsed.ok).toBe(false);
  });
});
