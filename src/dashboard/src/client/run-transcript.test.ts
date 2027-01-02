import { afterEach, expect, test } from "bun:test";
import type { TranscriptEntry } from "../contract";
import { runTranscript, syncRunTranscript } from "./run-transcript";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function serve(body: unknown) {
  const urls: string[] = [];
  globalThis.fetch = (async (url: string) => {
    urls.push(url);
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  return urls;
}

const entry: TranscriptEntry = {
  at: "2026-12-31T20:06:12.562Z",
  kind: "tool",
  text: "git status",
  session: 1,
};

test("the issue page loads the transcript of the run it shows and repaints once it changes", async () => {
  const urls = serve([entry]);
  let paints = 0;
  expect(runTranscript("run-1")).toEqual([]);
  await syncRunTranscript(() => paints++);
  expect(urls).toEqual(["/api/runs/transcript?run=run-1"]);
  expect(paints).toBe(1);
  expect(runTranscript("run-1")).toEqual([entry]);
  await syncRunTranscript(() => paints++);
  expect(paints).toBe(1);
});

test("the transcript is loaded again only after a page showed its run", async () => {
  serve([entry]);
  await syncRunTranscript(() => {});
  const urls = serve([entry]);
  runTranscript("run-3");
  await syncRunTranscript(() => {});
  await syncRunTranscript(() => {});
  expect(urls).toEqual(["/api/runs/transcript?run=run-3"]);
});

test("a transcript the page cannot read leaves the last one in place", async () => {
  serve([entry]);
  runTranscript("run-2");
  await syncRunTranscript(() => {});
  serve([{ nope: true }]);
  runTranscript("run-2");
  await syncRunTranscript(() => {});
  expect(runTranscript("run-2")).toEqual([entry]);
});

const row = (minute: number, text: string): TranscriptEntry => ({
  at: `2026-12-31T20:0${minute}:00.000Z`,
  kind: "tool",
  text,
  session: 1,
});

/* Why: Each request waits until the test answers it, so a test picks the order in which answers arrive. */
function hold() {
  const urls: string[] = [];
  const answers = new Map<string, (body: unknown, status?: number) => void>();
  globalThis.fetch = ((url: string) => {
    const run = url.split("=")[1]!;
    urls.push(run);
    const { promise, resolve } = Promise.withResolvers<Response>();
    answers.set(run, (body, status = 200) => resolve(Response.json(body, { status })));
    return promise;
  }) as typeof fetch;
  return { urls, answer: (run: string, ...of: [unknown, number?]) => answers.get(run)!(...of) };
}

test.each([
  ["text", { text: "git status · completed" }],
  ["kind", { kind: "err" as const }],
  ["time", { at: "2026-12-31T20:09:00.000Z" }],
  ["session", { session: 2 }],
  ["end of a turn", { turnEnded: true as const }],
])("a changed %s in an earlier row repaints, unchanged rows do not", async (name, change) => {
  const rows = [row(0, "git status"), row(1, "bun test")];
  const run = `changed-${name}`;
  let paints = 0;
  const load = async (body: TranscriptEntry[]) => {
    serve(body);
    runTranscript(run);
    await syncRunTranscript(() => paints++);
  };
  await load(rows);
  await load(rows);
  expect(paints).toBe(1);
  const changed = [{ ...rows[0]!, ...change }, rows[1]!];
  await load(changed);
  expect(paints).toBe(2);
  expect(runTranscript(run)).toEqual(changed);
});

test("going from A to B to C shows C at once, and late answers for A and B change nothing", async () => {
  const { urls, answer } = hold();
  const painted: string[] = [];
  const open = (run: string) => {
    runTranscript(run);
    return syncRunTranscript(() => painted.push(runTranscript("C")[0]?.text ?? "nothing"));
  };
  const loads = [open("A"), open("B"), open("C")];
  expect(urls).toEqual(["A", "B", "C"]);
  answer("C", [row(2, "C")]);
  await loads[2];
  answer("A", [row(0, "A")]);
  answer("B", [row(1, "B")]);
  await Promise.all(loads);
  expect(painted).toEqual(["C"]);
  expect(runTranscript("C")).toEqual([row(2, "C")]);
  expect(urls).toEqual(["A", "B", "C"]);
});

test.each([
  ["answers", 200],
  ["fails", 500],
])("a page that moved on to B gets B as soon as A %s", async (name, status) => {
  const [a, b] = [`${name}-A`, `${name}-B`];
  serve([row(1, "B")]);
  runTranscript(b);
  await syncRunTranscript(() => {});
  const { urls, answer } = hold();
  runTranscript(a);
  const load = syncRunTranscript(() => {});
  expect(runTranscript(b)).toEqual([row(1, "B")]);
  answer(a, [row(0, "A")], status);
  while (urls.length < 2) await Promise.resolve();
  expect(runTranscript(b)).toEqual([row(1, "B")]);
  answer(b, [row(1, "B"), row(2, "more")]);
  await load;
  expect(urls).toEqual([a, b]);
  expect(runTranscript(b)).toHaveLength(2);
});

test("a repaint that asks for the same run does not load it again by itself", async () => {
  const { urls, answer } = hold();
  runTranscript("repaint");
  const load = syncRunTranscript(() => runTranscript("repaint"));
  runTranscript("repaint");
  await syncRunTranscript(() => {});
  answer("repaint", [entry]);
  await load;
  expect(urls).toEqual(["repaint"]);
});

test.each([
  ["a refused request", async () => new Response("no", { status: 500 })],
  ["a broken answer", async () => new Response("[{")],
  ["a lost connection", async () => Promise.reject(new Error("offline"))],
])("%s keeps the run's last rows, and the next load works again", async (name, reply) => {
  serve([entry]);
  runTranscript(name);
  await syncRunTranscript(() => {});
  let paints = 0;
  globalThis.fetch = reply as unknown as typeof fetch;
  expect(runTranscript(name)).toEqual([entry]);
  await syncRunTranscript(() => paints++);
  expect(paints).toBe(0);
  expect(runTranscript(name)).toEqual([entry]);
  serve([entry, row(9, "next")]);
  await syncRunTranscript(() => paints++);
  expect(paints).toBe(1);
  expect(runTranscript(name)).toHaveLength(2);
});

test("the transcript of a run that is over is loaded until nothing new comes", async () => {
  const load = async (run: string, ended: boolean, body: TranscriptEntry[]) => {
    const urls = serve(body);
    const entries = runTranscript(run, ended);
    await syncRunTranscript(() => {});
    return { entries, asked: urls.length };
  };
  const [first, late] = [row(0, "git status"), row(1, "bun test")];
  await load("over", false, [first]);
  await load("over", false, [first]);
  expect(await load("over", true, [first, late])).toEqual({ entries: [first], asked: 1 });
  expect(await load("over", true, [first, late])).toEqual({ entries: [first, late], asked: 1 });
  expect(await load("over", true, [])).toEqual({ entries: [first, late], asked: 0 });
  expect((await load("other", true, [row(2, "other")])).asked).toBe(1);
  expect(await load("over", true, [first, late])).toEqual({ entries: [], asked: 1 });
  expect((await load("over", true, [first, late])).asked).toBe(1);
  expect((await load("over", true, [])).asked).toBe(0);
  expect((await load("over", false, [first, late])).asked).toBe(1);
});

test("going back to a run that is over keeps a late answer for the other run away", async () => {
  serve([row(0, "A")]);
  for (let load = 0; load < 2; load++) {
    runTranscript("back-A", true);
    await syncRunTranscript(() => {});
  }
  const { urls, answer } = hold();
  runTranscript("back-B");
  const other = syncRunTranscript(() => {});
  runTranscript("back-A", true);
  await syncRunTranscript(() => {});
  answer("back-B", [row(1, "B")]);
  await other;
  expect(runTranscript("back-A", true)).toEqual([row(0, "A")]);
  expect(urls).toEqual(["back-B"]);
});
