import { openedView } from "../../test/fixtures";
import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, rmSync, writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { beginImplementRun, insertQueuedItem } from "../../../db";
import { createLiveStatusProvider } from "./provider";
import { issueRecords } from "../../test/issue-records";
import {
  fullAgentTranscript as parseTranscript,
  readLocalAgentTranscript,
} from "../../../runner-transcripts";
import { render } from "../client/render";
import { handleStatusRequest } from "../server/handler";
import { tempStore } from "../../../../test/pglite";

function tempHome() {
  return mkdtempSync(join(tmpdir(), "paws-transcript-"));
}

function fullAgentTranscript(home: string, runId: string, at: string, env: NodeJS.ProcessEnv) {
  return parseTranscript(
    [readLocalAgentTranscript(home, `${runId}-classify`), readLocalAgentTranscript(home, runId)],
    at,
    env,
  );
}

function message(text: string) {
  return {
    event: {
      type: "session_update",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    },
  };
}

test("full transcript reads unfinished ACP output, tools and classification while the status view links to it", async () => {
  const { db, close } = await tempStore();
  const home = tempHome();
  const item = await insertQueuedItem(db, { id: "transcript-item", sessionKey: "visible" });
  const { run } = await beginImplementRun(db, item.id, 1000);
  const directory = join(home, "runs", run.id);
  mkdirSync(directory, { recursive: true });
  mkdirSync(`${directory}-classify`);
  writeFileSync(
    join(`${directory}-classify`, "acp.jsonl"),
    JSON.stringify(message("Preparing a screenshot task")) + "\n",
  );
  const file = join(directory, "acp.jsonl");
  const hidden = {
    event: {
      type: "session_update",
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "private reasoning" },
      },
    },
  };
  const tool = {
    event: {
      type: "session_update",
      update: { sessionUpdate: "tool_call", title: "Start browser", status: "in_progress" },
    },
  };
  writeFileSync(
    file,
    [
      message("Opening create VM dialog <script>bad()</script>"),
      hidden,
      tool,
      message("fixture-secret-"),
      message("value"),
    ]
      .map((x) => JSON.stringify(x) + "\n")
      .join("") + "{unfinished",
  );
  const provider = createLiveStatusProvider(db, {
    pawsHome: home,
    sessionIds: ["visible"],
    env: { API_KEY: "fixture-secret-value" },
  });
  const env = { API_KEY: "fixture-secret-value" };
  const read = () => [...fullAgentTranscript(home, run.id, new Date(0).toISOString(), env)];
  const first = await issueRecords(provider);
  expect("transcript" in first.runs[0]!).toBe(false);
  expect(read().map((x) => x.text)).toEqual([
    "Preparing a screenshot task",
    "Opening create VM dialog <script>bad()</script>",
    "Start browser · in_progress",
    "[redacted]",
  ]);
  const itemId = first.runs[0]!.itemId;
  const html = render({
    route: { view: "issues", id: itemId },
    phase: "ready",
    issue: await provider.issue(itemId),
    error: null,
    engineUrl: null,
    closeout: openedView(),
  }).content;
  expect(html).toContain(`href="/dashboard/runs/${run.id}/transcript"`);
  expect(html).toContain('target="_blank"');
  expect(html).toContain("Open full agent transcript");
  expect(html).not.toContain("Opening create VM dialog");
  expect(html).not.toContain("private reasoning");
  appendFileSync(file, "}\n" + JSON.stringify(message("Screenshot captured")) + "\n");
  expect(read().at(-1)?.text).toContain("Screenshot captured");
  expect(
    (
      await issueRecords(
        createLiveStatusProvider(db, {
          pawsHome: home,
          sessionIds: ["other"],
        }),
      )
    ).runs,
  ).toEqual([]);
  await close();
});

test("the transcript route answers JSON entries when the page asks for them", async () => {
  const { db, close } = await tempStore();
  const home = tempHome();
  const item = await insertQueuedItem(db, { id: "json-item", sessionKey: "visible" });
  const { run } = await beginImplementRun(db, item.id, 1000);
  mkdirSync(join(home, "runs", run.id), { recursive: true });
  writeFileSync(
    join(home, "runs", run.id, "acp.jsonl"),
    [
      message("First line\n\nwith a blank line"),
      message(" continues"),
      { event: { type: "prompt_complete", stopReason: "end_turn" } },
    ]
      .map((x) => JSON.stringify({ t: "2026-10-19T10:00:00.000Z", ...x }) + "\n")
      .join(""),
  );
  const url = `http://127.0.0.1/api/runs/transcript?run=${run.id}`;
  const options = { store: db, closeoutHome: home, sessionIds: ["visible"] };
  const asked = (await handleStatusRequest(
    new Request(url, { headers: { Accept: "application/json" } }),
    options,
  ))!;
  expect(asked.headers.get("content-type")).toContain("application/json");
  expect(await asked.json()).toEqual([
    {
      at: "2026-10-19T10:00:00.000Z",
      kind: "system",
      text: "First line\n\nwith a blank line continues",
      session: 1,
    },
    {
      at: "2026-10-19T10:00:00.000Z",
      kind: "system",
      text: "Agent turn ended: end_turn",
      session: 1,
      turnEnded: true,
    },
  ]);
  const plain = (await handleStatusRequest(new Request(url), options))!;
  expect(plain.headers.get("content-type")).toContain("text/plain");
  rmSync(join(home, "runs", run.id, "acp.jsonl"));
  const empty = (await handleStatusRequest(
    new Request(url, { headers: { Accept: "application/json" } }),
    options,
  ))!;
  expect(await empty.json()).toEqual([]);
  const hidden = (await handleStatusRequest(
    new Request(url, { headers: { Accept: "application/json" } }),
    { ...options, sessionIds: ["other"] },
  ))!;
  expect(hidden.status).toBe(404);
  await close();
});

test("adjacent runner progress and agent text keep their own authors", () => {
  const notice = { event: { type: "progress", text: "Running review." } };
  const source = Buffer.from(
    [message("Before"), notice, message("After"), message(" review")]
      .map((row) => JSON.stringify(row))
      .join("\n"),
  );
  const entries = [...parseTranscript([source], new Date(0).toISOString(), {})];
  expect(entries.map((row) => [row.text, row.pawsUpdate])).toEqual([
    ["Before", undefined],
    ["Running review.", true],
    ["After review", undefined],
  ]);
});
