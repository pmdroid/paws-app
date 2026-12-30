import { expect, test } from "bun:test";
import { join } from "node:path";
import { sealSecret } from "../credentials";
import { writeSecretSteps } from "../db";
import { setJournalSink } from "../journal";
import { tempHome } from "../../test/helpers";
import { tempStore } from "../../test/pglite";
import { SESSION_RULES_VERSION, sessionPassages } from "./passages";
import { sessionSecrets } from "./redact";

function event(update: unknown, at: number) {
  return JSON.stringify({
    t: new Date(at).toISOString(),
    event: { type: "session_update", update },
  });
}

function message(text: string, at = 1) {
  return event({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }, at);
}

test("only streamed answers, the last plan per run, supplied messages and file names become passages", () => {
  const first = [
    event({ sessionUpdate: "plan", entries: [{ content: "Stale step" }] }, 1),
    message("An ", 2),
    "{unfinished",
    message("answer", 3),
    event({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thought" } }, 4),
    event(
      {
        sessionUpdate: "tool_call",
        title: "read",
        rawInput: { steps: [{ content: "Not a plan" }] },
        rawOutput: "File contents",
      },
      5,
    ),
    event(
      {
        sessionUpdate: "tool_call_update",
        _meta: { terminal_output: { data: "Terminal output" } },
      },
      6,
    ),
    JSON.stringify({ event: { type: "progress", text: "Command output" } }),
    event({ sessionUpdate: "tool_call", title: "update_plan", toolCallId: "1" }, 7),
    event(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "1",
        rawInput: { steps: [{ content: "Finish changes" }] },
        rawOutput: "Done",
      },
      8,
    ),
  ].join("\n");
  const second = event({ sessionUpdate: "plan", entries: [{ content: "Review" }] }, 10);
  const result = sessionPassages(
    {
      transcripts: [
        { at: 0, bytes: Buffer.from(first) },
        { at: 9, bytes: Buffer.from(second) },
      ],
      messages: [{ at: 1, text: "Please help" }],
      changedPaths: ["src/a.ts", "test/a.ts"],
      changedAt: 11,
    },
    { secrets: [] },
  );
  expect(result).toEqual({
    rulesVersion: SESSION_RULES_VERSION,
    leftOut: 0,
    paths: ["src/a.ts", "test/a.ts"],
    passages: [
      { at: 1, kind: "person", text: "Please help" },
      { at: 2, kind: "agent", text: "An answer" },
      { at: 8, kind: "plan", text: "Finish changes" },
      { at: 10, kind: "plan", text: "Review" },
      { at: 11, kind: "change", text: "src/a.ts\ntest/a.ts" },
    ],
  });
});

test("shape and known-value cleaning runs before splitting, and leaves commit and work ids intact", () => {
  const secret = "sample special:/& value";
  const commit = "aabbccdd1234567890eebbaaccdd1234567890ff";
  const item = "01KDEXAMPLE000000000000000";
  const plants = [
    "lin_api_abcdefghijklmnopqrstuvwxyz",
    "lin_oauth_abcdefghijklmnopqrstuvwxyz",
    "lin_wh_abcdefghijklmnopqrstuvwxyz",
    "ghp_abcdefghijklmnopqrstuvwxyz",
    "github_pat_abcdefghijklmnopqrstuvwxyz0123",
    "sk-abcdefghijklmnopqrstuvwxyz",
    "xoxb-1234567890-abc",
    "AKIA0123456789ABCDEF",
    "eyJabcdefgh.ijklmnop.qrstuvwx",
    "aWw0MzFzNC0xzM+v8qO_h340dcPy",
    encodeURIComponent(secret),
    Buffer.from(secret).toString("base64"),
    Buffer.from(secret).toString("base64url"),
    secret,
  ];
  const raw = [
    ...plants,
    "Bearer bearerFixture",
    "Basic basicFixture",
    "https://user:passwordFixture@example.com/path?key=queryFixture",
    "-----BEGIN RSA PRIVATE KEY-----\nkeyFixture\n-----END RSA PRIVATE KEY-----",
    "password='passwordFixture with spaces'",
    'api_key="keyFixture"',
    "token=tokenFixture",
    "cookie: cookieFixture",
    commit + "\n" + item,
  ];
  const output = sessionPassages(
    {
      transcripts: [
        {
          at: 1,
          bytes: Buffer.from(message("Known sample spe") + "\n" + message("cial:/& value")),
        },
      ],
      messages: raw.map((text, at) => ({ at, text })),
      changedPaths: ["src/" + secret, "safe"],
    },
    { secrets: [secret] },
  );
  expect(output.leftOut).toBe(0);
  expect(output.paths).toEqual(["safe"]);
  const text = output.passages.map((p) => p.text).join("\n");
  for (const value of [...plants, "Fixture", "with spaces"]) expect(text).not.toContain(value);
  expect(text).toContain("Known [redacted]");
  expect(text).toContain(commit);
  expect(text).toContain(item);
});

test("discard residual credentials and skip malformed records without logging their text", () => {
  const logs: string[] = [];
  const restore = setJournalSink((line) => logs.push(line));
  try {
    const output = sessionPassages(
      {
        transcripts: [{ at: 1, bytes: Buffer.from('{broken "veryPrivate"\n' + message("Safe")) }],
        messages: [
          { at: 2, text: "Do not keep this ghp_abcdefg\nhijklmnopqrstuvwxyz" },
          { at: 3, text: "Wrapped very\nPrivate" },
        ],
        changedPaths: [],
      },
      { secrets: ["veryPrivate"] },
    );
    expect(output.leftOut).toBe(2);
    expect(output.passages).toEqual([{ kind: "agent", at: 1, text: "Safe" }]);
    expect(logs).toEqual([]);
  } finally {
    restore();
  }
});

test("long passages break on paragraphs, then at a character boundary", () => {
  const text = "First paragraph\n\n" + "x".repeat(1999) + "🧑" + "y".repeat(500);
  const output = sessionPassages(
    { transcripts: [], messages: [{ at: 1, text }], changedPaths: [] },
    { secrets: [] },
  );
  expect(output.passages.map((p) => p.text)).toEqual([
    "First paragraph",
    "x".repeat(1999),
    "🧑" + "y".repeat(500),
  ]);
});

test("environment and encrypted JSON values are available for in-memory cleaning only", async () => {
  const { db, close } = await tempStore();
  try {
    const dir = tempHome();
    const saved = JSON.stringify({ nested: [{ value: "fixture-saved-value" }, "short"] });
    const ciphertext = sealSecret(dir, "my-key", saved);
    await db.run((q) => writeSecretSteps(q, "my-key", ciphertext, null));
    const values = await sessionSecrets(db, dir, {
      GITHUB_TOKEN: "fixture-env-value",
      HOME: "my-unrelated-path",
    });
    expect(values).toContain(saved);
    expect(values).toContain("fixture-saved-value");
    expect(values).toContain("fixture-env-value");
    expect(values).not.toContain("short");
    expect(values).not.toContain("my-unrelated-path");
  } finally {
    await close();
  }
});

test("a secret saved in a subfolder opens with that folder's own key", async () => {
  const { db, close } = await tempStore();
  try {
    const dir = tempHome();
    const ciphertext = sealSecret(
      join(dir, "runner-identity"),
      "runner-authority.json",
      "fixture-nested-value",
    );
    await db.run((q) =>
      writeSecretSteps(q, "runner-identity/runner-authority.json", ciphertext, null),
    );
    const values = await sessionSecrets(db, dir, {});
    expect(values).toContain("fixture-nested-value");
  } finally {
    await close();
  }
});
