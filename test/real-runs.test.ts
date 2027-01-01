import { expect, test } from "bun:test";
import { realRuns } from "./real/runs";

const ALL = [
  {
    provider: "boat" as const,
    ...{ PAWS_REAL_BOAT_KEY: "boat-key", PAWS_REAL_BOAT_ACCOUNT: "user_test" },
  },
  {
    provider: "exe-dev" as const,
    ...{ PAWS_REAL_EXE_DEV_KEY: "exe-key", PAWS_REAL_EXE_DEV_ACCOUNT: "paws@example.test" },
  },
];
type Work = Parameters<typeof realRuns<(typeof ALL)[number]>>[1];

async function run(work: Work, options: { signal?: AbortSignal; withinMs?: number } = {}) {
  const lines: string[] = [];
  const ok = await realRuns(ALL, work, {
    ...{ say: (line) => lines.push(line), signal: new AbortController().signal, ...options },
  });
  return { ok, lines, ...JSON.parse(lines.at(-1)!) };
}

test("a failure at Boat still runs exe.dev, and each has its own result", async () => {
  const { ok, lines, runs } = await run(async ({ settings, steps }) => {
    await steps.step("The VM starts", async () => {
      if (settings.provider === "boat") throw new Error("Boat refused boat-key.");
    });
  });
  expect(ok).toBe(false);
  expect(runs).toMatchObject([
    { provider: "Boat", ok: false, steps: [{ ok: false }], problem: "Boat refused [key]." },
    { provider: "exe.dev", ok: true, steps: [{ ok: true }] },
  ]);
  expect(lines.slice(-3, -1)).toEqual(["failed  Boat: Boat refused [key].", "ok      exe.dev"]);
  expect(lines.join("\n")).not.toContain("boat-key");
});

test("a run that takes too long ends alone, and both can pass", async () => {
  const late = await run(
    async ({ settings, wait }) => void (settings.provider === "boat" && (await wait(60_000))),
    { withinMs: 20 },
  );
  expect(late.runs).toMatchObject([
    { ok: false, problem: expect.stringContaining("took longer") },
    { ok: true },
  ]);
  expect((await run(async () => {})).ok).toBe(true);
});

test("a stopped run cleans up, and the next provider never starts", async () => {
  const stopped = new AbortController();
  const seen: string[] = [];
  const { runs } = await run(
    async ({ settings, wait }) => {
      seen.push(settings.provider);
      try {
        setTimeout(() => stopped.abort(new Error("You stopped the run.")));
        await wait(60_000);
      } finally {
        seen.push("cleaned up");
      }
    },
    { signal: stopped.signal },
  );
  expect(seen).toEqual(["boat", "cleaned up"]);
  expect(runs).toMatchObject([
    { ok: false, problem: "You stopped the run." },
    { ok: false, problem: "You stopped the run.", steps: [] },
  ]);
});
