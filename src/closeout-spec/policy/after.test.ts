import { describe, expect, test } from "bun:test";
import { policyCanonicalJson, recheckDigest } from "./canonical";
import { afterOrder, earlyCommands } from "./after";
import { loadMemoryPolicy, PUBLIC_POLICY_PATH } from "./resolve";

const command = (id: string, extra = "") =>
  `  - { id: ${id}, kind: command, gate: beforePR, exec: ["true"], timeoutSeconds: 30${extra} }\n`;
const plugin = (id: string, extra = "") =>
  `  - { id: ${id}, kind: flow, gate: beforePR, config: {}${extra} }\n`;
const checks = (items: string, rest = "") => `specVersion: "0.1"\n${rest}items:\n${items}`;

function load(entry: string, files: Record<string, string> = {}) {
  return loadMemoryPolicy(
    new Map(
      Object.entries({ [PUBLIC_POLICY_PATH]: entry, ...files }).map(([path, text]) => [
        path,
        new TextEncoder().encode(text),
      ]),
    ),
  );
}

function loaded(entry: string, files?: Record<string, string>) {
  const result = load(entry, files);
  if (!result.ok || result.absent) throw new Error(result.ok ? "absent" : result.message);
  return result.policy;
}

const failure = (entry: string, files?: Record<string, string>) => {
  const result = load(entry, files);
  return result.ok ? undefined : result.message;
};

describe("after in closeout.yaml", () => {
  test("names checks of the same file, and the prefixed name from outside it", () => {
    const { items } = loaded(
      checks(
        plugin("verifier", ", after: [lint, web/e2e]") + command("lint"),
        "imports:\n  - as: web\n    path: web.yaml\n",
      ),
      { "web.yaml": checks(command("test") + command("e2e", ", after: [test]")) },
    );
    expect(items.map(({ id, after }) => [id, after])).toEqual([
      ["web/test", undefined],
      ["web/e2e", ["web/test"]],
      ["verifier", ["lint", "web/e2e"]],
      ["lint", undefined],
    ]);
  });

  test("an id that is not a check makes the policy invalid", () => {
    const message = failure(checks(command("a", ", after: [tset]")));
    expect(message).toContain("item a");
    expect(message).toContain("tset");
    expect(failure(checks(command("a", ", after: [a]")))).toContain("item a");
    expect(
      failure(
        checks(
          command("a", ", after: [install]"),
          'setup:\n  - { id: install, exec: ["true"], timeoutSeconds: 30 }\n',
        ),
      ),
    ).toContain("install");
  });

  test("a circle makes the policy invalid and names it", () => {
    const message = failure(
      checks(
        command("a", ", after: [c]") + command("b", ", after: [a]") + command("c", ", after: [b]"),
      ),
    );
    for (const id of ["a", "b", "c"]) expect(message).toMatch(new RegExp(`\\b${id}\\b`));
  });

  test("changes the policy's digest, and not the digest of a check's result", () => {
    const without = loaded(checks(command("a") + command("b", ", recheck: true")));
    const withAfter = loaded(checks(command("a") + command("b", ", recheck: true, after: [a]")));
    expect(policyCanonicalJson(withAfter)).not.toBe(policyCanonicalJson(without));
    expect(policyCanonicalJson(without)).not.toContain("after");
    expect(recheckDigest(withAfter)).toBe(recheckDigest(without));
  });

  test("review_first needs a fast command that waits for no slow check", () => {
    const { items } = loaded(
      checks(
        command("quick", ", fast: true, after: [slow]") +
          command("format", ", fast: true, after: [lint]") +
          command("lint", ", fast: true") +
          command("slow"),
      ),
    );
    expect([...earlyCommands(items)].sort()).toEqual(["format", "lint"]);
  });
});

describe("config.evidence", () => {
  const proof = (extra = "") =>
    `  - { id: visual-proof, kind: evidence, gate: beforePR, media: [image]${extra} }\n`;
  const look = (after: string, evidence = "visual-proof") =>
    [
      "  - id: look",
      "    kind: flow",
      "    gate: beforePR",
      `    after: [${after}]`,
      "    config:",
      `      evidence: ${evidence}`,
      "",
    ].join("\n");

  test("reads an evidence check that runs before, whose files then count only at their own commit", () => {
    const { items } = loaded(
      checks(look("visual-proof") + proof() + proof().replace("visual", "other")),
    );
    expect(items.map((item) => [item.id, "thisCommit" in item && item.thisCommit])).toEqual([
      ["look", false],
      ["visual-proof", true],
      ["other-proof", false],
    ]);
  });

  test("in an imported file names the check of that file", () => {
    const entry = checks(command("lint"), "imports:\n  - as: web\n    path: web.yaml\n");
    const { items } = loaded(entry, { "web.yaml": checks(proof() + look("visual-proof")) });
    expect(items.find(({ id }) => id === "web/look")).toMatchObject({
      after: ["web/visual-proof"],
      config: { evidence: "web/visual-proof" },
    });
    expect(failure(entry, { "web.yaml": checks(look("test") + command("test")) })).toStartWith(
      "web.yaml:8: item web/look: config.evidence names web/visual-proof, which is not a check",
    );
  });

  test("is an error with file and line when the name is missing, no evidence, or runs later", () => {
    const at = `${PUBLIC_POLICY_PATH}:9: item look: config.evidence names`;
    const wrong = (items: string) => failure(checks(command("lint") + items));
    expect(wrong(look("lint", "nothing"))).toBe(`${at} nothing, which is not a check`);
    expect(wrong(look("lint", "lint"))).toBe(`${at} lint, which is a command check, not evidence`);
    for (const extra of ["", ", after: [look]"])
      expect(wrong(look("lint") + proof(extra))).toBe(
        `${at} visual-proof, which doesn't run before it; list visual-proof under after`,
      );
  });

  test("an evidence check that asks a person itself is refused at its line", () => {
    expect(failure(checks(command("lint") + proof(", approval: human")))).toStartWith(
      `${PUBLIC_POLICY_PATH}:4: item visual-proof: an evidence check only collects files`,
    );
  });
});

test("the order of the file stays where after leaves it open", () => {
  const steps = [
    { id: "report", after: ["flow"] },
    { id: "lint" },
    { id: "flow", after: ["test"] },
    { id: "test" },
  ];
  expect(afterOrder(steps, (step) => step).map(({ id }) => id)).toEqual([
    "lint",
    "test",
    "flow",
    "report",
  ]);
});

test("approval: always is for plugin checks only, and is part of what the policy says", () => {
  const { items } = loaded(checks(plugin("look", ", approval: always") + plugin("other")));
  expect(items.map((item) => ("approval" in item ? item.approval : undefined))).toEqual([
    "always",
    undefined,
  ]);
  expect(policyCanonicalJson(loaded(checks(plugin("look", ", approval: always"))))).not.toBe(
    policyCanonicalJson(loaded(checks(plugin("look")))),
  );
  expect(failure(checks(plugin("look", ", approval: human")))).toBeString();
});
