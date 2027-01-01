import { describe, expect, test } from "bun:test";
import { applyProfile, type CloseoutRoute } from "../evaluate/profile";
import { policyCanonicalJson, recheckDigest } from "./canonical";
import { loadMemoryPolicy, PUBLIC_POLICY_PATH } from "./resolve";

const command = (id: string, extra = "") =>
  `  - { id: ${id}, kind: command, gate: beforePR, exec: ["true"], timeoutSeconds: 30${extra} }\n`;
const checks = (items: string, rest = "") => `specVersion: "0.1"\n${rest}items:\n${items}`;
const ITEMS = command("test") + command("plan", ', optional: true, paths: ["terraform/**"]');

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

const profile = (text: string) => `profiles:\n  infra: ${text}\n`;

describe("profiles in closeout.yaml", () => {
  test("name checks of this policy, imported ones with their prefix", () => {
    const policy = loaded(
      checks(
        ITEMS,
        `imports:\n  - as: web\n    path: web.yaml\n${profile("{ skip: [test, web/e2e], add: [plan] }")}`,
      ),
      { "web.yaml": checks(command("e2e")) },
    );
    expect(policy.profiles).toEqual({ infra: { skip: ["test", "web/e2e"], add: ["plan"] } });
    expect(policy.items.find((item) => item.id === "plan")?.optional).toBe(true);
  });

  test.each([
    ["{ skip: [tset] }", "profiles.infra.skip names tset, which is not a check"],
    ["{ add: [test] }", "profiles.infra.add names test, which already runs without a profile"],
    ["{ skip: [plan] }", "profiles.infra.skip names plan, which is optional"],
    ["{}", "profiles/infra"],
    ["{ skip: [] }", "profiles/infra/skip"],
    ["{ only: [test] }", "profiles/infra"],
  ])("%s makes the policy invalid", (text, message) => {
    expect(failure(checks(ITEMS, profile(text)))).toContain(message);
  });

  test("only the entry policy has them", () => {
    expect(
      failure(checks(ITEMS, "imports:\n  - as: web\n    path: web.yaml\n"), {
        "web.yaml": checks(command("e2e"), profile("{ skip: [e2e] }")),
      }),
    ).toContain("profiles is only allowed on the entry policy");
  });

  test("a profile and optional change the policy's digest", () => {
    const plain = policyCanonicalJson(loaded(checks(command("test") + command("plan"))));
    const optional = policyCanonicalJson(
      loaded(checks(command("test") + command("plan", ", optional: true"))),
    );
    const profiled = policyCanonicalJson(
      loaded(checks(command("test") + command("plan"), profile("{ skip: [test] }"))),
    );
    expect(new Set([plain, optional, profiled]).size).toBe(3);
    expect(plain).not.toMatch(/optional|profiles/);
  });

  test("the digests of a change with a profile are those of the file", () => {
    const policy = loaded(checks(ITEMS, profile("{ skip: [test], add: [plan] }")));
    const route = { name: "r", profile: "infra", paths: ["**"], maxFiles: 9, maxLines: 9 };
    const applied = applyProfile(
      policy,
      { ...route, highRiskGlobs: [] },
      { paths: ["a"], lines: 1 },
    );
    if (!applied.ok) throw new Error(applied.message);
    expect(applied.policy.items[1]).not.toHaveProperty("optional");
    expect(policyCanonicalJson(applied.policy)).toBe(policyCanonicalJson(policy));
    expect(recheckDigest(applied.policy)).toBe(recheckDigest(policy));
  });

  test("a change to a file that the policy loads skips no check", () => {
    const policy = loaded(
      checks(
        ITEMS,
        `imports:\n  - as: ci\n    path: ci/checks.yaml\n${profile("{ skip: [test] }")}`,
      ),
      { "ci/checks.yaml": checks(command("e2e")) },
    );
    const route = { name: "r", profile: "infra", paths: ["**"], maxFiles: 9, maxLines: 9 };
    const note = (path: string) => {
      const change = { paths: [path], lines: 1 };
      const applied = applyProfile(policy, { ...route, highRiskGlobs: [] }, change);
      return applied.ok ? applied.note : applied.message;
    };
    expect(note("ci/checks.yaml")).toContain("ci/checks.yaml is a high-risk path.");
    expect(note("ci/notes.md")).toBeUndefined();
  });

  test("a profile or optional on a `recheck: true` check sends accepted work back, others don't", () => {
    const digest = (extra: string, rest = "") =>
      recheckDigest(
        loaded(checks(command("audit", `, recheck: true${extra}`) + command("test"), rest)),
      );
    const plain = digest("");
    const optional = digest(", optional: true");
    const added = digest(", optional: true", profile("{ add: [audit] }"));
    const skipped = digest("", profile("{ skip: [audit] }"));
    expect(new Set([plain, optional, added, skipped]).size).toBe(4);
    expect(digest("", profile("{ skip: [test] }"))).toBe(plain);
  });

  test("an added check runs whatever changed, and a skip holds only while the change fits", () => {
    const policy = loaded(checks(ITEMS, profile("{ skip: [test], add: [plan] }")));
    const route: CloseoutRoute = {
      name: "infra-work",
      profile: "infra",
      paths: ["terraform/**"],
      maxFiles: 3,
      maxLines: 100,
      highRiskGlobs: [],
    };
    const applied = (paths: string[] | null, name = "infra") =>
      applyProfile(policy, { ...route, profile: name }, { paths, lines: 1 });
    const fits = applied(["terraform/main.tf"]);
    if (!fits.ok) throw new Error(fits.message);
    expect(fits.note).toBeUndefined();
    expect(fits.policy.items[0]).toMatchObject({
      skipped: "skipped by profile infra of route infra-work",
    });
    for (const paths of [["src/a.ts"], null]) {
      const outgrown = applied(paths);
      if (!outgrown.ok) throw new Error(outgrown.message);
      expect(outgrown.note).toContain("skipped no check");
      const [first, plan] = outgrown.policy.items;
      expect(first).not.toHaveProperty("skipped");
      expect(plan).not.toHaveProperty("optional");
      expect(plan).not.toHaveProperty("paths");
    }
    for (const name of ["infrq", "constructor"])
      expect(applied(["terraform/main.tf"], name)).toMatchObject({
        ok: false,
        message: expect.stringContaining(`asks for the profile ${name}`),
      });
  });
});
