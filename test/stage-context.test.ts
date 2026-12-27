import { expect, test } from "bun:test";
import { installStage } from "../src/loop";
import type { ObservationHandle } from "../src/plugins";
import { attempt, stage, stageFixture } from "./stage-fixture";

test("verifier gets only observations and evidence references; core pins the runner inputs", async () => {
  const f = stageFixture();
  const input = {
    ...attempt,
    secret: "private-token",
    brief: { ...attempt.brief, checkout: "/candidate" },
    answer: { questionId: "q", text: "yes", credential: "private-token" },
  };
  const invoke = installStage(
    stage(
      ["reportProgress", "launchTrustedCandidate", "runIndependentVerifier", "storeEvidence"],
      async (data, ctx) => {
        expect(JSON.stringify(data)).not.toMatch(/private|candidate/);
        expect(Object.keys(ctx).sort()).toEqual([
          "launchTrustedCandidate",
          "reportProgress",
          "runIndependentVerifier",
          "storeEvidence",
        ]);
        await ctx.reportProgress("Checking progress");
        const handle = await ctx.launchTrustedCandidate();
        expect(Object.keys(handle)).toEqual([]);
        const observation = await ctx.runIndependentVerifier(handle);
        expect(observation.findings[0]?.explanation).toBe("Wrong order");
        expect(JSON.stringify(observation)).not.toContain("private");
        const draft = {
          displayName: "proof.png",
          source: new Blob(["proof"]),
          headCommit: "forged",
          runId: "forged",
        };
        const ref = await ctx.storeEvidence(draft);
        expect(ref).toEqual({ id: "picture", sha256: "d".repeat(64) });
        return { kind: "send_back", findings: observation.findings, evidence: [ref] };
      },
    ),
  );
  expect((await invoke(input, f.host)).kind).toBe("send_back");
  expect(f.commands).toMatchObject([{ argv: ["trusted", "serve"], expectedHead: attempt.head }]);
  expect(f.turns).toMatchObject([
    {
      role: "reviewer",
      worktreePath: "/observation",
      env: {},
      sandbox: {},
      readOnly: true,
      checkpoint: false,
      timeoutMs: 900,
    },
  ]);
  expect(f.turns[0]?.repository).toBeUndefined();
  expect(f.turns[0]?.resume).toBeUndefined();
  expect(f.drafts).toMatchObject([
    { runId: "run", headCommit: attempt.head, checkId: "verify-widgets", attempt: 1 },
  ]);
  expect(f.progress).toEqual(["Checking progress"]);
  expect(f.closed()).toBe(1);
});

test("only declared capabilities exist, with no dependency on missing ports", async () => {
  const f = stageFixture();
  let late: ((note: string) => Promise<void>) | undefined;
  const plugin = stage(["reportProgress"], async (input, ctx) => {
    expect(Object.keys(ctx)).toEqual(["reportProgress"]);
    expect(Object.getPrototypeOf(ctx)).toBeNull();
    expect(input.config).toEqual({ count: 1 });
    late = ctx.reportProgress;
    return { kind: "pass", evidence: [] };
  });
  expect(() => installStage(plugin, { secret: "private" })).toThrow("invalid startup config");
  const config = { count: 1 };
  const run = installStage(plugin, config);
  config.count = 2;
  await run(attempt, {
    signal: f.host.signal,
    reportProgress: f.host.reportProgress,
    assertCurrent: f.host.assertCurrent,
  });
  await expect(late!("late")).rejects.toThrow("capability");
  expect(f.progress).toEqual([]);
});

test("a stage cannot supply command names, invent evidence or reuse an observation across attempts", async () => {
  const f = stageFixture();
  await expect(
    installStage(stage(["runCommand" as never], async () => ({ kind: "pass", evidence: [] })))(
      attempt,
      f.host,
    ),
  ).rejects.toThrow("cannot use");
  await expect(
    installStage(stage(["runIndependentVerifier"], async () => ({ kind: "pass", evidence: [] })))(
      attempt,
      f.host,
    ),
  ).rejects.toThrow("cannot use");
  await expect(
    installStage(
      stage([], async () => ({ kind: "pass", evidence: [{ id: "foreign", sha256: "x" }] })),
    )(attempt, f.host),
  ).rejects.toThrow("Unrecognized");
  let earlier: ObservationHandle | undefined;
  const run = installStage(
    stage(["launchTrustedCandidate", "runIndependentVerifier"], async (_, ctx) => {
      const current = await ctx.launchTrustedCandidate();
      if (earlier) await ctx.runIndependentVerifier(earlier);
      earlier = current;
      return { kind: "blocked", reason: "waiting" };
    }),
  );
  await run(attempt, f.host);
  await expect(run(attempt, f.host)).rejects.toThrow("Invalid observation");
  expect(f.turns).toHaveLength(0);
  expect(f.closed()).toBe(2);
});

test("host errors and credentials do not reach the plugin even if it catches rejection", async () => {
  const f = stageFixture();
  f.host.candidate!.commands.runLogged = async () => {
    throw new Error("private-token");
  };
  let seen = "";
  const run = installStage(
    stage(["launchTrustedCandidate"], async (_, ctx) => {
      await ctx.launchTrustedCandidate().catch((error) => {
        seen = String(error);
      });
      return { kind: "pass", evidence: [] };
    }),
  );
  await expect(run(attempt, f.host)).rejects.toThrow("private-token");
  expect(seen).toContain("capability");
  expect(seen).not.toContain("private-token");
  expect(f.closed()).toBe(1);
});

test("a cancelled attempt or non-independent turn cannot return a pass", async () => {
  const f = stageFixture();
  const run = installStage(
    stage(["launchTrustedCandidate", "runIndependentVerifier"], async (_, ctx) => {
      await ctx.runIndependentVerifier(await ctx.launchTrustedCandidate());
      return { kind: "pass", evidence: [] };
    }),
  );
  f.host.isolatedVerifier!.workspace = "/candidate/.private";
  await expect(run(attempt, f.host)).rejects.toThrow("separate");
  expect(f.commands).toHaveLength(0);
  f.host.isolatedVerifier!.workspace = "/observation";
  f.host.isolatedVerifier!.implementer.session = "private-session";
  await expect(run(attempt, f.host)).rejects.toThrow("not independent");
  f.controller.abort();
  await expect(run(attempt, f.host)).rejects.toThrow();
  expect(f.closed()).toBe(1);
});

test("cancelling ends a check that never answers", async () => {
  const f = stageFixture();
  const started = Promise.withResolvers<void>();
  const invoke = installStage(
    stage([], () => {
      started.resolve();
      return new Promise(() => {});
    }),
  );
  const result = invoke(attempt, f.host);
  await started.promise;
  f.controller.abort(new Error("Cancelled"));
  await expect(result).rejects.toThrow("Cancelled");
});

const flint = "recursive/flint-v1.1:free";
const routed = { provider: "openrouter", model: flint, session: "review" };
const author = { provider: "anthropic", model: "opus", session: "implementation" };
const native = { provider: "openai", model: "gpt-5", session: "review" };

for (const [label, implementer, reviewer, differentModel, independent] of [
  ["a native model and an unverified routed pin", author, routed, true, false],
  [
    "a routed alias and a native reviewer",
    { ...author, provider: "OpenRouter" },
    native,
    true,
    false,
  ],
  [
    "distinct unverified routed pins",
    { ...routed, model: "other/model:free", session: "implementation" },
    routed,
    true,
    false,
  ],
  [
    "the same model across providers",
    { ...author, model: flint },
    { ...native, model: flint },
    true,
    false,
  ],
  [
    "an isolated verifier using the author's model as a fallback",
    author,
    { ...native, model: author.model, fallback: true },
    true,
    false,
  ],
  ["two native models", author, native, true, true],
  ["a shared session under session-only review", routed, routed, false, false],
  [
    "separate sessions on one pin under session-only review",
    { ...routed, session: "implementation" },
    routed,
    false,
    true,
  ],
] as const) {
  test(`independent verifier checks ${label}`, async () => {
    const fixture = stageFixture();
    const turn = fixture.host.isolatedVerifier!;
    const run = turn.run;
    turn.implementer = implementer;
    turn.differentModel = differentModel;
    turn.run = async (options) => ({ ...(await run(options)), identity: reviewer });
    const invoke = installStage(
      stage(["launchTrustedCandidate", "runIndependentVerifier"], async (_, ctx) => {
        await ctx.runIndependentVerifier(await ctx.launchTrustedCandidate());
        return { kind: "pass", evidence: [] };
      }),
    );
    const verdict = invoke(attempt, fixture.host);
    if (independent) expect((await verdict).kind).toBe("pass");
    else await expect(verdict).rejects.toThrow("not independent");
    expect(fixture.closed()).toBe(1);
  });
}
