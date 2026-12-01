import { describe, expect, test } from "bun:test";
import { setJournalSink } from "../../journal";
import policySchema from "../schema/policy.schema.json" with { type: "json" };
import { recheckDigest } from "./canonical";
import { createPolicyParser, parsePolicy } from "./document";
import { createFakeGitReader } from "./git";
import { loadPolicy } from "./load";
import { loadMemoryPolicy, PUBLIC_POLICY_PATH } from "./resolve";

const CI_POLICY = `specVersion: "0.1"
items:
  - id: test
    kind: command
    gate: beforePR
    exec: ["bun", "test"]
    timeoutSeconds: 600
    ci: "test (*)"
`;

/** The parser of a runner from before `ci` and `recheck`: the 0.1.48 schema. */
function olderParser() {
  const schema = structuredClone(policySchema);
  const defs = schema.$defs;
  for (const properties of [
    defs.command.properties,
    defs.review.properties,
    defs.evidence.properties,
    defs.rule.properties,
  ] as Array<Record<string, unknown>>) {
    delete properties.recheck;
    delete properties.ci;
  }
  return createPolicyParser(schema);
}

function policyWith(items: string): Map<string, Uint8Array> {
  return new Map([
    [PUBLIC_POLICY_PATH, new TextEncoder().encode(`specVersion: "0.1"\nitems:\n${items}`)],
  ]);
}

function command(id: string, extra = ""): string {
  return `  - id: ${id}\n    kind: command\n    gate: beforePR\n    exec: ["true"]\n    timeoutSeconds: 30\n${extra}`;
}

function digestOf(files: Map<string, Uint8Array>): { digest: string; recheck: string } {
  const loaded = loadMemoryPolicy(files);
  if (!loaded.ok || loaded.absent) throw new Error("expected a policy");
  return { digest: loaded.policy.digest, recheck: recheckDigest(loaded.policy) };
}

describe("policy keys a parser does not know", () => {
  test("a policy with an unknown key validates with a warning on an older parser", () => {
    const older = olderParser()(CI_POLICY);
    expect(older).toMatchObject({ ok: true, unknownKeys: ["/items/0/ci"] });
    if (older.ok) expect(older.document.items?.[0]).not.toHaveProperty("ci");
    // The current parser knows `ci` and keeps it.
    expect(parsePolicy(CI_POLICY)).toMatchObject({
      ok: true,
      unknownKeys: [],
      document: { items: [{ id: "test", ci: "test (*)" }] },
    });
  });

  test("the keys an older parser knows are still validated strictly", () => {
    expect(olderParser()(CI_POLICY.replace("timeoutSeconds: 600", "timeoutSeconds: soon"))).toEqual(
      { ok: false, message: "/items/0/timeoutSeconds must be integer" },
    );
    expect(olderParser()(`specVersion: "0.2"\nlater: true\n`)).toMatchObject({ ok: false });
  });

  test("an unknown key is journaled once per policy digest", async () => {
    const lines: string[] = [];
    const restore = setJournalSink((line) => lines.push(line));
    try {
      const files = policyWith(command(`lint-${crypto.randomUUID()}`, "    someday: true\n"));
      const git = createFakeGitReader(
        Object.fromEntries(
          [...files].map(([path, bytes]) => [path, new TextDecoder().decode(bytes)]),
        ),
      );
      for (let run = 0; run < 3; run++) {
        const loaded = await loadPolicy({ repo: "/nonexistent", git });
        expect(loaded.ok && loaded.warnings.map((warning) => warning.code)).toEqual([
          "unknown-policy-keys",
        ]);
      }
      expect(lines.filter((line) => line.includes("/items/0/someday"))).toHaveLength(1);
    } finally {
      restore();
    }
  });
});

test("a command check declares its resources as positive numbers", () => {
  const sized = command("test", "    resources: { cpus: 1.5, memory_gb: 2 }\n");
  expect(parsePolicy(`specVersion: "0.1"\nitems:\n${sized}`)).toMatchObject({
    ok: true,
    document: { items: [{ resources: { cpus: 1.5, memory_gb: 2 } }] },
  });
  expect(
    parsePolicy(`specVersion: "0.1"\nitems:\n${sized.replace("cpus: 1.5", "cpus: 0")}`),
  ).toEqual({ ok: false, message: "/items/0/resources/cpus must be > 0" });
});

describe("recheck digest", () => {
  test("is empty without a check marked `recheck: true`, and ignores the other checks", () => {
    const before = digestOf(policyWith(command("lint") + command("test")));
    expect(before.recheck).toBe("");
    const after = digestOf(
      policyWith(command("lint") + command("test").replace('"true"', '"false"')),
    );
    expect(after.digest).not.toBe(before.digest);
    expect(after.recheck).toBe("");
  });

  test("changes when a check marked `recheck: true` changes", () => {
    const marked = "    recheck: true\n";
    const before = digestOf(policyWith(command("lint") + command("test", marked)));
    expect(before.recheck).toMatch(/^sha256:[0-9a-f]{64}$/);
    const otherCheck = digestOf(
      policyWith(command("lint").replace("30", "60") + command("test", marked)),
    );
    expect(otherCheck.digest).not.toBe(before.digest);
    expect(otherCheck.recheck).toBe(before.recheck);
    const markedCheck = digestOf(
      policyWith(command("lint") + command("test", marked).replace("30", "60")),
    );
    expect(markedCheck.recheck).not.toBe(before.recheck);
  });
});

describe("command dir", () => {
  test("keeps a normalized path inside the repository and refuses anything else", () => {
    const loaded = loadMemoryPolicy(policyWith(command("test", "    dir: apps/x\n")));
    expect(loaded.ok && !loaded.absent && loaded.policy.items[0]).toMatchObject({ dir: "apps/x" });
    for (const dir of ["../x", "/x", ".", "apps/x/", "apps/../x", "apps//x", "./apps"]) {
      expect(
        parsePolicy(`specVersion: "0.1"\nitems:\n${command("test", `    dir: "${dir}"\n`)}`),
      ).toEqual({
        ok: false,
        message: `item test: dir ${dir} must be a normalized path inside the repository, such as apps/web`,
      });
    }
  });
});
