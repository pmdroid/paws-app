import { join } from "node:path";
import { readFileSync, readdirSync, rmSync } from "node:fs";
import { scratchDirectory } from "./local/scratch";
import { createRunnerInputStore } from "../src/runner-inputs";
import type { RunnerWork } from "../src/runner-work";
import { AccountRedaction } from "../src/acp";
import { accountSafeEvent } from "../src/runner-worker/account-events";
import { checkoutInputs, targetEnvironments } from "../src/runner-worker/secrets";
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  RunnerCommandSchema,
  RunnerInputFileSchema,
  RunnerInputFilesSchema,
  signRunnerCommand,
  verifyRunnerCommand,
  type RunnerCommand,
} from "../src/runner-protocol";

const file = {
  id: 0,
  path: ".paws-linear-inputs/turn/file.png",
  mimeType: "image/png",
  sizeBytes: 4,
  sha256: "a".repeat(64),
};
const command: Extract<RunnerCommand, { type: "run" }> = {
  id: "command",
  runnerId: "runner",
  workspaceId: "workspace",
  issuedAt: 1,
  expiresAt: 100,
  type: "run",
  runId: "run",
  itemId: "item",
  generation: 1,
  repository: { id: "fixture/repo", baseSha: "b".repeat(40) },
  profile: { agent: "codex", model: null },
  prompt: "Inspect attachment",
  inputFiles: [file],
};
test("sealed inputs survive an exact retry and authorized download without plaintext on disk", async () => {
  const root = scratchDirectory("sealed-run-input-");
  try {
    const inputs = join(root, "inputs");
    const live = { ...command };
    const work = { authorizeAsync: async () => ({ command: live }) } as unknown as RunnerWork;
    const store = createRunnerInputStore({ root: inputs, work, secretsDir: join(root, "keys") });
    const source = {
      mimeType: "application/vnd.paws.secrets+json",
      bytes: Buffer.from('{"EXAMPLE":"synthetic-run-secret"}'),
      path: "private.json",
    };
    live.inputFiles = await store.stage(command.id, [source]);
    live.secrets = { fileId: 0, targets: { EXAMPLE: ["agent"] } };
    expect(await store.stage(command.id, [source])).toEqual(live.inputFiles);
    const folder = join(inputs, readdirSync(inputs)[0]!);
    for (const path of readdirSync(folder))
      expect(readFileSync(join(folder, path), "utf8")).not.toContain("synthetic-run-secret");
    const chunk = await store.read(
      { runnerId: command.runnerId, runId: command.runId, token: "test" },
      { commandId: command.id, generation: 1, fileId: 0, offset: 0 },
    );
    expect(Buffer.from(chunk.data, "base64")).toEqual(source.bytes);
    await expect(
      store.stage(command.id, [{ ...source, bytes: Buffer.from("{}") }]),
    ).rejects.toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("run secrets stay out of agent progress, check output and tracker messages", () => {
  const value = "example-run-secret-string";
  const keys = new AccountRedaction();
  keys.remember([value]);
  for (const event of [
    { type: "progress", text: value },
    { type: "reply", text: value },
    {
      type: "closeout",
      progress: {
        type: "output",
        command: "test",
        tail: value,
        id: "test",
        head: "a".repeat(40),
        kind: "command",
        attempt: 1,
        maxAttempts: null,
        bytes: 40,
        elapsedMs: 20,
      },
    },
    { type: "acp", event: { type: "progress", text: value } },
  ] as const)
    expect(JSON.stringify(accountSafeEvent(event, keys))).not.toContain(value);
  expect(() =>
    accountSafeEvent(
      { type: "tool", name: "docs__search", arguments: { query: value }, requestId: "req" },
      keys,
    ),
  ).toThrow();
});
test("a signed run contains only secret metadata and the worker isolates targets", () => {
  const mimeType = "application/vnd.paws.secrets+json";
  const bytes = Buffer.from(
    JSON.stringify({ TEST_DB: "value-for-preview", TEST_AGENT: "value-for-agent" }),
  );
  const input = {
    ...command,
    inputFiles: [{ ...file, mimeType }],
    secrets: { fileId: 0, targets: { TEST_DB: ["preview"], TEST_AGENT: ["agent"] } },
  };
  const run = RunnerCommandSchema.parse(input);
  expect(JSON.stringify(run)).not.toContain("value-for-preview");
  expect(targetEnvironments(run, [{ mimeType, bytes }])).toEqual({
    checks: {},
    preview: { TEST_DB: "value-for-preview" },
    agent: { TEST_AGENT: "value-for-agent" },
  });
  expect(
    RunnerCommandSchema.safeParse({ ...input, secrets: { ...input.secrets, fileId: 1 } }).success,
  ).toBe(false);
  expect(RunnerCommandSchema.safeParse({ ...input, secrets: undefined }).success).toBe(false);
  expect(RunnerCommandSchema.safeParse({ ...input, inputFiles: undefined }).success).toBe(false);
  const both = RunnerCommandSchema.parse({
    ...input,
    skillsInputId: 1,
    inputFiles: [
      file,
      { ...file, id: 1, path: "skills.json", mimeType: "application/vnd.paws.skills+json" },
      { ...file, id: 2, path: "secret.json", mimeType },
    ],
    secrets: { ...input.secrets, fileId: 2 },
  });
  if (both.type !== "run") throw new Error("Expected run");
  expect(checkoutInputs(both, ["photo", "skills", "secret"])).toEqual(["photo"]);
});
test("input metadata is signed with the exact run and repository authority", () => {
  const keys = generateKeyPairSync("ed25519");
  const envelope = signRunnerCommand({ keyId: "key", privateKey: keys.privateKey, command });
  const context = {
    trustedKeys: new Map([["key", keys.publicKey]]),
    runnerId: "runner",
    workspaceId: "workspace",
    now: 2,
    allowedRepositories: ["fixture/repo"],
    claimCommand: () => true,
  };
  const verified = verifyRunnerCommand(envelope, context);
  expect(verified.ok).toBe(true);
  const modified = JSON.parse(Buffer.from(envelope.payload, "base64url").toString("utf8"));
  modified.inputFiles[0].sha256 = "c".repeat(64);
  expect(
    verifyRunnerCommand(
      { ...envelope, payload: Buffer.from(JSON.stringify(modified)).toString("base64url") },
      context,
    ),
  ).toEqual({ ok: false, reason: "invalid_signature" });
  expect(RunnerCommandSchema.safeParse({ ...command, type: "review" }).success).toBe(true);
  expect(
    RunnerCommandSchema.safeParse({
      id: "health",
      runnerId: "runner",
      workspaceId: "workspace",
      issuedAt: 1,
      expiresAt: 100,
      type: "login_check",
      agent: "codex",
      inputFiles: [file],
    }).success,
  ).toBe(false);
});
test("input manifests reject malformed MIME, hidden Git paths, overlapping paths and noncanonical indices", () => {
  for (const changed of [
    { ...file, mimeType: "text/plain;token=value" },
    { ...file, path: "a/.GIT/config" },
    { ...file, path: "a\\b" },
    { ...file, path: "a//b" },
    { ...file, path: "../outside" },
    { ...file, sizeBytes: -1 },
    { ...file, sha256: "invalid" },
  ])
    expect(RunnerInputFileSchema.safeParse(changed).success).toBe(false);
  expect(
    RunnerInputFilesSchema.safeParse([
      { ...file, path: "a" },
      { ...file, id: 1, path: "a/b" },
    ]).success,
  ).toBe(false);
  expect(RunnerInputFilesSchema.safeParse([{ ...file, id: 1 }]).success).toBe(false);
  expect(
    RunnerInputFilesSchema.safeParse([
      { ...file, sizeBytes: 20 * 1024 * 1024 },
      { ...file, id: 1, path: "other", sizeBytes: 1 },
    ]).success,
  ).toBe(false);
});

test("private input storage recovers Unicode manifests, directory faults and interrupted publication", () => {
  const proof = JSON.parse(
    execFileSync(process.execPath, ["--no-env-file", "test/local/runner-input-faults.ts"], {
      encoding: "utf8",
    }),
  );
  expect(proof.observations).toHaveLength(4);
  expect(proof.observations.every((value: { passed: boolean }) => value.passed)).toBe(true);
});

test("skill bundle purpose and digest are bound to a signed implementation command", () => {
  const skills = {
    ...command,
    skillsInputId: 0,
    inputFiles: [{ ...file, mimeType: "application/vnd.paws.skills+json" }],
  };
  const keys = generateKeyPairSync("ed25519");
  const envelope = signRunnerCommand({
    keyId: "key",
    privateKey: keys.privateKey,
    command: skills,
  });
  const changed = { ...skills, skillsInputId: undefined };
  expect(
    verifyRunnerCommand(
      { ...envelope, payload: Buffer.from(JSON.stringify(changed)).toString("base64url") },
      {
        trustedKeys: new Map([["key", keys.publicKey]]),
        runnerId: "runner",
        workspaceId: "workspace",
        now: 2,
        allowedRepositories: ["fixture/repo"],
        claimCommand: () => true,
      },
    ),
  ).toEqual({ ok: false, reason: "invalid_signature" });
  expect(RunnerCommandSchema.safeParse({ ...skills, type: "review" }).success).toBe(false);
  expect(RunnerCommandSchema.safeParse({ ...skills, skillsInputId: 1 }).success).toBe(false);
  expect(RunnerCommandSchema.safeParse({ ...command, skillsInputId: 0 }).success).toBe(false);
});

test("ordinary attachments cannot use the reserved transfer slots", () => {
  const inputFiles = Array.from({ length: 21 }, (_, id) => ({ ...file, id, path: `file-${id}` }));
  expect(RunnerCommandSchema.safeParse({ ...command, inputFiles }).success).toBe(false);
  expect(RunnerCommandSchema.safeParse({ ...command, type: "review", inputFiles }).success).toBe(
    false,
  );
  expect(RunnerCommandSchema.safeParse({ ...command, inputFiles, skillsInputId: 20 }).success).toBe(
    false,
  );
  inputFiles[20]!.mimeType = "application/vnd.paws.skills+json";
  expect(RunnerCommandSchema.safeParse({ ...command, inputFiles, skillsInputId: 20 }).success).toBe(
    true,
  );
});
