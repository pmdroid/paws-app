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
