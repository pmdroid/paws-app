import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { evaluate } from "./evaluate/evaluate";
import type { ResolvedVerify } from "./types";
import { verifyItems, type VerifyStages } from "./verify";

test("a verification receipt requires the same canonical configuration and matching input digests", async () => {
  const root = await mkdtemp(join(tmpdir(), "verify-config-"));
  try {
    let runs = 0;
    let target = "repo";
    const registry: VerifyStages = {
      async resolve() {
        return {
          displayName: "Flow",
          implementationVersion: "1",
          inputDigests: { scenario: "approved", target },
          async run() {
            runs++;
            return { kind: "pass", evidence: [{ id: "screenshot", sha256: "a".repeat(64) }] };
          },
        };
      },
    };
    const check = async (config: ResolvedVerify["config"], execute = true) => {
      const item: ResolvedVerify = {
        id: "browser",
        stageId: "flow",
        kind: "verify",
        gate: "beforePR",
        config,
      };
      const policy = {
        source: "repo" as const,
        entryPath: "policy",
        digest: "same",
        files: [],
        setup: [],
        items: [item],
      };
      const decision = evaluate(policy, [], {
        base: "base",
        head: "head",
        task: "task",
        gate: "beforePR",
        candidate: { session: "s", model: "m", provider: "p" },
      });
      await verifyItems(decision, policy, registry, root, execute ? item.id : undefined);
      return decision.items[0]!;
    };
    expect((await check({ a: 1, b: true })).state).toBe("passed");
    expect((await check({ b: true, a: 1 }, false)).stage?.evidence[0]?.id).toBe("screenshot");
    expect((await check({ b: false, a: 1 }, false)).state).toBe("missing");
    expect((await check({ a: 1, b: false })).state).toBe("passed");
    target = "another";
    expect((await check({ a: 1, b: false })).state).toBe("passed");
    expect(runs).toBe(3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a check that can't run blocks with its reason, also when its plugin goes away during Closeout", async () => {
  const root = await mkdtemp(join(tmpdir(), "verify-hold-"));
  try {
    const hold = { hold: "browser needs the flow plugin, which isn't installed." };
    let version: string | null = null;
    let leaves = false;
    let runs = 0;
    const registry: VerifyStages = {
      async resolve(_, __, checkId) {
        expect(checkId).toBe("browser");
        if (version === null) return hold;
        return {
          displayName: "Flow",
          implementationVersion: version,
          inputDigests: { scenario: "none" },
          async run() {
            runs++;
            if (leaves) version = null;
            return { kind: "pass", evidence: [] };
          },
        };
      },
    };
    const policy = {
      source: "repo" as const,
      entryPath: "policy",
      digest: "same",
      files: [],
      setup: [],
      items: [
        { id: "browser", stageId: "flow", kind: "verify", gate: "beforePR", config: {} },
      ] satisfies ResolvedVerify[],
    };
    const check = async () => {
      const decision = evaluate(policy, [], {
        base: "base",
        head: "head",
        task: "task",
        gate: "beforePR",
        candidate: { session: "s", model: "m", provider: "p" },
      });
      await verifyItems(decision, policy, registry, root, policy.items[0]!.id);
      return {
        decision: decision.decision,
        state: decision.items[0]!.state,
        message: decision.items[0]!.message,
      };
    };
    const held = {
      decision: "blocked" as const,
      state: "unsupported" as const,
      message: hold.hold,
    };
    expect(await check()).toEqual(held);
    version = "1";
    leaves = true;
    expect(await check()).toEqual(held);
    leaves = false;
    version = "2";
    expect((await check()).state).toBe("passed");
    expect(runs).toBe(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a result that asks a person stays pending across verification until exactly that is approved", async () => {
  const root = await mkdtemp(join(tmpdir(), "verify-visual-"));
  try {
    let runs = 0;
    let approved = "";
    const ref = { id: "shot", sha256: "a".repeat(64) };
    const registry: VerifyStages = {
      async resolve() {
        return {
          displayName: "Flow",
          implementationVersion: "1",
          inputDigests: { scenario: "approved" },
          async run() {
            runs++;
            return {
              kind: "needs_approval",
              question: "Is that right?",
              show: [{ kind: "image", title: "Shelf", file: ref }],
            };
          },
          async approved(head, digest) {
            return approved === `${head}:${digest}`;
          },
        };
      },
    };
    const policy = {
      source: "repo" as const,
      entryPath: "policy",
      digest: "same",
      files: [],
      setup: [],
      items: [
        { id: "visual", stageId: "flow", kind: "verify", gate: "beforePR", config: {} },
      ] satisfies ResolvedVerify[],
    };
    const check = async (head: string, execute = true) => {
      const decision = evaluate(policy, [], {
        base: "base",
        head,
        task: "task",
        gate: "beforePR",
        candidate: { session: "s", model: "m", provider: "p" },
      });
      await verifyItems(decision, policy, registry, root, execute ? "visual" : undefined);
      return decision.items[0]!;
    };
    const asked = await check("head");
    expect(asked).toMatchObject({
      state: "missing",
      message: "Is that right?",
      stage: { visualReview: true, evidence: [ref] },
    });
    expect(await check("head", false)).toMatchObject({ state: "missing" });
    expect(runs).toBe(1);
    approved = `head:${asked.stage!.approval!.digest}`;
    expect(await check("head", false)).toMatchObject({ state: "passed" });
    expect(await check("new")).toMatchObject({ state: "missing" });
    expect(runs).toBe(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function asking(run: (check: ReturnType<typeof checker>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "verify-ask-"));
  try {
    await run(checker(root));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

type Verdict = Awaited<
  ReturnType<Extract<Awaited<ReturnType<VerifyStages["resolve"]>>, { run: unknown }>["run"]>
>;

function checker(root: string) {
  const given = {
    ...{ base: "base", head: "head", policy: "policy", version: "1", preview: "run-1" },
    inputs: { scenario: "none", build: "one" } as Record<string, string>,
    config: {} as ResolvedVerify["config"],
    approval: undefined as "always" | undefined,
    approved: new Set<string>(),
    verdict: { kind: "pass", evidence: [] } as Verdict,
  };
  const registry: VerifyStages = {
    async resolve() {
      return {
        displayName: "Flow",
        implementationVersion: given.version,
        inputDigests: given.inputs,
        run: async () => given.verdict,
        approved: async (head, digest) => given.approved.has(`${head}:${digest}`),
        preview: async () => given.preview,
        describe: async (refs) =>
          refs.map((file) => ({ kind: "image" as const, title: `File ${file.id}`, file })),
      };
    },
  };
  return {
    given,
    async result(execute = true) {
      const item: ResolvedVerify = {
        ...{ id: "look", stageId: "flow", kind: "verify", gate: "beforePR" },
        config: given.config,
        ...(given.approval ? { approval: given.approval } : {}),
      };
      const policy = {
        ...{ source: "repo" as const, entryPath: "policy", digest: given.policy },
        ...{ files: [], setup: [], items: [item] },
      };
      const decision = evaluate(policy, [], {
        ...{ base: given.base, head: given.head, task: "task", gate: "beforePR" },
        candidate: { session: "s", model: "m", provider: "p" },
      });
      await verifyItems(decision, policy, registry, root, execute ? "look" : undefined);
      return decision.items[0]!;
    },
  };
}

const shot = (id: string, hash = "a") => ({ id, sha256: hash.repeat(64) });

test("an approval ends with a new commit, base, policy, setting, build, file, order, question or preview", async () => {
  await asking(async ({ given, result }) => {
    const ask = (question = "Right?", files = [shot("one"), shot("two", "b")]): Verdict => ({
      kind: "needs_approval",
      question,
      show: [
        ...files.map((file, index) => ({ kind: "image" as const, title: `Shot ${index}`, file })),
        { kind: "preview", title: "Live" },
      ],
    });
    given.verdict = ask();
    const first = await result();
    given.approved.add(`head:${first.stage!.approval!.digest}`);
    expect(await result()).toMatchObject({ state: "passed", message: "Approved in Paws" });

    const start = { ...given };
    const seen = new Set([first.stage!.approval!.digest]);
    const changes: Partial<typeof given>[] = [
      { head: "next" },
      { base: "moved" },
      { policy: "other" },
      { config: { pages: ["/"] } },
      { version: "2" },
      { inputs: { ...given.inputs, build: "two" } },
      { inputs: { ...given.inputs, scenario: "other" } },
      { preview: "run-2" },
      // Why: Each of these is the check's own answer, so it needs a version whose answer isn't saved yet.
      { version: "3", verdict: ask("Really right?") },
      { version: "4", verdict: ask("Right?", [shot("one", "c"), shot("two", "b")]) },
      { version: "5", verdict: ask("Right?", [shot("two", "b"), shot("one")]) },
      { version: "6", verdict: ask("Right?", [shot("one")]) },
    ];
    for (const change of changes) {
      Object.assign(given, start, change);
      const again = await result();
      expect({ change, state: again.state }).toEqual({ change, state: "missing" });
      const { digest } = again.stage!.approval!;
      expect(seen.has(digest)).toBe(false);
      seen.add(digest);
    }
    Object.assign(given, start);
    expect((await result()).state).toBe("passed");
  });
});

test("approval: always asks a person about a check that passed, and a failed one stays failed", async () => {
  await asking(async ({ given, result }) => {
    given.verdict = { kind: "pass", evidence: [shot("one")] };
    expect(await result()).toMatchObject({ state: "passed" });

    given.approval = "always";
    given.version = "2";
    const asked = await result();
    expect(asked).toMatchObject({
      state: "missing",
      message: "The check passed. Is the result right?",
      stage: {
        visualReview: true,
        approval: { show: [{ kind: "image", title: "File one", file: shot("one") }] },
      },
    });
    given.approved.add(`head:${asked.stage!.approval!.digest}`);
    expect(await result(false)).toMatchObject({ state: "passed", message: "Approved in Paws" });

    given.version = "3";
    given.verdict = { kind: "pass", evidence: [] };
    expect((await result()).stage?.approval?.show).toEqual([
      { kind: "text", title: "Result", text: "Flow passed and has nothing to show." },
    ]);

    given.version = "4";
    given.verdict = {
      kind: "pass",
      evidence: Array.from({ length: 50 }, (_, index) => shot(`file-${index}`)),
    };
    const many = (await result()).stage!.approval!.show;
    expect(many).toHaveLength(41);
    expect(many.at(-1)).toEqual({
      ...{ kind: "text", title: "More files", text: "10 more are under Evidence." },
    });

    given.version = "5";
    given.verdict = {
      kind: "send_back",
      evidence: [],
      findings: [
        { severity: "P1", location: "/", explanation: "The page is empty.", evidence: "none" },
      ],
    };
    expect((await result()).state).toBe("failed");
  });
});

test("a request that Paws can't show blocks the check and says why", async () => {
  await asking(async ({ given, result }) => {
    const file = shot("one");
    const image = { kind: "image", title: "Shelf", file } as const;
    const text = { kind: "text", title: "Note", text: "Fine" } as const;
    const preview = { kind: "preview", title: "Live" } as const;
    const refused: [show: unknown, reason: string, question?: string][] = [
      [[], "there is nothing to show"],
      ["all", "there is nothing to show"],
      [Array.from({ length: 42 }, () => text), "there are more than 41 things to show"],
      [[text], "the question is empty", " "],
      [[text], "the question is longer than 300 characters", "?".repeat(301)],
      [[text], "the question is not one line of plain text", "Right?\nApprove"],
      [[{ ...text, title: "" }], "A title is empty"],
      [[{ ...text, title: "\u202egnp" }], "A title is not one line of plain text"],
      [[{ ...text, text: " " }], 'the text "Note" is empty'],
      [[{ ...text, text: "x".repeat(20_001) }], 'the text "Note" is longer than 20,000 characters'],
      [[{ ...image, file: undefined }], '"Shelf" has no saved file'],
      [[{ ...image, file: { id: "one", sha256: "short" } }], '"Shelf" has no saved file'],
      [[image, { ...image, title: "Again" }], '"Again" is listed twice'],
      [[{ kind: "compare", title: "Both", before: file, after: file }], '"Both" is listed twice'],
      [[text, text], '"Note" is listed twice'],
      [[preview, { ...preview, title: "Other" }], '"Other" is listed twice'],
      [[{ kind: "page", title: "Frame" }], `"Frame" is of a kind that Paws can't show`],
    ];
    for (const [index, [show, reason, question = "Right?"]] of refused.entries()) {
      given.version = `refused-${index}`;
      given.verdict = { kind: "needs_approval", question, show } as unknown as Verdict;
      const { state, message } = await result();
      expect({ state, message }).toEqual({
        state: "invalid",
        message: `look can't ask a person, because ${reason}.`,
      });
    }
  });
});
