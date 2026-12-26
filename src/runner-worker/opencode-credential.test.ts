import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { returnRunnerAgentCredentials } from "../runner-execution";
import {
  GOOGLE_AI_PLAN_CREDENTIAL_FILE,
  type RunnerAgentCredentialFiles,
} from "../runner-protocol";
import {
  GOOGLE_AI_PLAN_TOO_OLD,
  googleAiPlanAllowance,
  googleAiPlanModel,
  OPENCODE_CREDENTIAL_FILE,
  OPENCODE_DATABASE,
  refreshOpenCodeReturn,
  collectOpenCodeCredential,
  followOpenCodeRenewals,
  placeOpenCodeCredential,
} from "./opencode-credential";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const credential = JSON.stringify({
  type: "oauth",
  methodID: "device",
  refresh: "refresh-1",
  access: "access-1",
  expires: 1_900_000_000_000,
});

function home(file: string | null = credential): string {
  const root = mkdtempSync(join(tmpdir(), "paws-opencode-credential-"));
  roots.push(root);
  if (file !== null) {
    mkdirSync(dirname(join(root, OPENCODE_CREDENTIAL_FILE)), { recursive: true });
    writeFileSync(join(root, OPENCODE_CREDENTIAL_FILE), file);
  }
  return root;
}

function migrate(root: string, calls: string[] = []) {
  return async () => {
    calls.push(root);
    mkdirSync(dirname(join(root, OPENCODE_DATABASE)), { recursive: true });
    const db = new Database(join(root, OPENCODE_DATABASE));
    db.run("CREATE TABLE `session` (`id` text PRIMARY KEY)");
    db.run(`CREATE TABLE \`credential\` (
      \`id\` text PRIMARY KEY,
      \`integration_id\` text,
      \`label\` text NOT NULL,
      \`value\` text NOT NULL,
      \`connector_id\` text,
      \`method_id\` text,
      \`active\` integer,
      \`time_created\` integer NOT NULL,
      \`time_updated\` integer NOT NULL
    )`);
    db.close();
  };
}

function rows(root: string) {
  const db = new Database(join(root, OPENCODE_DATABASE), { readonly: true });
  try {
    return db
      .query<
        { id: string; integration_id: string; label: string; value: string; active: number },
        []
      >("SELECT id, integration_id, label, value, active FROM credential ORDER BY id")
      .all();
  } finally {
    db.close();
  }
}

function insert(root: string, id: string, integration: string, value: string) {
  const db = new Database(join(root, OPENCODE_DATABASE));
  db.run(
    "INSERT INTO credential (id, integration_id, label, value, time_created, time_updated) VALUES (?, ?, 'OAuth', ?, 1, 1)",
    [id, integration, value],
  );
  db.close();
}

function refresh(root: string, value: string) {
  const db = new Database(join(root, OPENCODE_DATABASE));
  db.run("UPDATE credential SET value = ? WHERE integration_id = 'opencode'", [value]);
  db.close();
}

function returned(root: string): RunnerAgentCredentialFiles {
  let files: RunnerAgentCredentialFiles = [];
  returnRunnerAgentCredentials(root, "opencode", "01JEXECUTION00000000000000", (read) => {
    files = read;
  });
  return files;
}

test("creates the database through the CLI and upserts the credential before a turn", async () => {
  const root = home();
  const calls: string[] = [];
  expect(await placeOpenCodeCredential(root, "opencode", migrate(root, calls))).toBe(credential);
  expect(calls).toEqual([root]);
  const [row] = rows(root);
  expect(rows(root)).toHaveLength(1);
  expect(row).toMatchObject({ integration_id: "opencode", label: "OAuth", value: credential });
  expect(row?.active).toBe(1);
  expect(row?.id.startsWith("cred_")).toBe(true);
});

test("replaces an existing OpenCode row and leaves other integrations alone", async () => {
  const root = home();
  await migrate(root)();
  insert(root, "cred_old", "opencode", '{"type":"oauth","access":"stale"}');
  insert(root, "cred_older", "opencode", '{"type":"oauth","access":"older"}');
  insert(root, "cred_xai", "xai", '{"type":"key","key":"k"}');
  const calls: string[] = [];
  await placeOpenCodeCredential(root, "opencode", migrate(root, calls));
  expect(calls).toEqual([]);
  const opencode = rows(root).filter((row) => row.integration_id === "opencode");
  expect(opencode).toHaveLength(1);
  expect(opencode[0]?.value).toBe(credential);
  expect(rows(root).find((row) => row.integration_id === "xai")?.value).toBe(
    '{"type":"key","key":"k"}',
  );
});

test("uploads a row the CLI refreshed during the turn", async () => {
  const root = home();
  const placed = await placeOpenCodeCredential(root, "opencode", migrate(root));
  const refreshed = JSON.stringify({ ...JSON.parse(credential), access: "access-2" });
  refresh(root, refreshed);
  expect(collectOpenCodeCredential(root, placed!)).toBe(true);
  const file = returned(root).find((entry) => entry.path === OPENCODE_CREDENTIAL_FILE);
  expect(Buffer.from(file!.data, "base64").toString("utf8")).toBe(refreshed);
});

test("keeps the delivered credential when the row did not change", async () => {
  const root = home();
  const placed = await placeOpenCodeCredential(root, "opencode", migrate(root));
  expect(collectOpenCodeCredential(root, placed!)).toBe(false);
  expect(readFileSync(join(root, OPENCODE_CREDENTIAL_FILE), "utf8")).toBe(credential);
  const file = returned(root).find((entry) => entry.path === OPENCODE_CREDENTIAL_FILE);
  expect(Buffer.from(file!.data, "base64").toString("utf8")).toBe(credential);
});

test("writes nothing for other agents or without a delivered credential", async () => {
  for (const agent of ["claude", "codex", "grok"] as const) {
    const root = home();
    const calls: string[] = [];
    expect(await placeOpenCodeCredential(root, agent, migrate(root, calls))).toBeNull();
    expect(calls).toEqual([]);
    expect(existsSync(join(root, OPENCODE_DATABASE))).toBe(false);
  }
  const root = home(null);
  expect(await placeOpenCodeCredential(root, "opencode", migrate(root))).toBeNull();
  expect(existsSync(join(root, OPENCODE_DATABASE))).toBe(false);
});

test("stops when the CLI does not create its database", async () => {
  const root = home();
  await expect(placeOpenCodeCredential(root, "opencode", async () => {})).rejects.toThrow(
    "OpenCode did not create its database",
  );
});

const google = {
  type: "oauth",
  methodID: "google-ai-plan",
  access: "ya29.access",
  refresh: "",
  expires: 1_900_000_000_000,
  metadata: { email: "a@example.com", sub: "1", dpopKey: { kty: "EC" }, dpopNonce: "n" },
};

function googleHome(): string {
  const root = home(null);
  mkdirSync(dirname(join(root, GOOGLE_AI_PLAN_CREDENTIAL_FILE)), { recursive: true });
  writeFileSync(join(root, GOOGLE_AI_PLAN_CREDENTIAL_FILE), JSON.stringify(google));
  return root;
}

test("writes a Google AI plan credential as its own integration and drops the OpenCode row", async () => {
  const root = googleHome();
  await migrate(root)();
  insert(root, "cred_zen", "opencode", credential);
  expect(
    await placeOpenCodeCredential(root, "opencode", migrate(root), async () => "2.5.1"),
  ).toBeNull();
  const stored = rows(root);
  expect(stored.map((row) => row.integration_id)).toEqual(["google-ai-plan"]);
  expect(stored[0]?.active).toBe(1);
  expect(JSON.parse(stored[0]!.value)).toEqual({ ...google, methodID: "google" });
});

test("refuses a Google AI plan turn on OpenCode older than v2.5.0", async () => {
  for (const version of [async () => "2.4.5", async () => null]) {
    const root = googleHome();
    const calls: string[] = [];
    await expect(
      placeOpenCodeCredential(root, "opencode", migrate(root, calls), version),
    ).rejects.toThrow(GOOGLE_AI_PLAN_TOO_OLD);
    expect(calls).toEqual([]);
  }
});

test("passes the Google AI plan model with its provider", () => {
  expect(googleAiPlanModel("gemini-4-neon")).toBe("google-ai-plan/gemini-4-neon");
  expect(googleAiPlanModel("google-ai-plan/gemini-4-neon")).toBe("google-ai-plan/gemini-4-neon");
  expect(googleAiPlanModel(null)).toBeNull();
});

test("reports the monthly allowance with its reset time and ignores a burst", () => {
  const now = 1_800_000_000_000;
  const text = (reset: string) =>
    `You've reached your monthly Google AI Ultra plan allowance in third-party apps.${reset} Switch to a Gemini API key (https://aistudio.google.com/apikey) or wait for it to reset. Learn more: https://ai.dev/connect`;
  expect(googleAiPlanAllowance(text(" It resets in 5h 18m."), now)).toEqual({
    window: "monthly allowance",
    usedPercent: 100,
    resetsAt: now + 318 * 60_000,
  });
  expect(googleAiPlanAllowance(text(" It resets in 2d 3h."), now)?.resetsAt).toBe(
    now + (2 * 1440 + 180) * 60_000,
  );
  expect(googleAiPlanAllowance(text(""), now)?.resetsAt).toBeNull();
  expect(
    googleAiPlanAllowance("Google is limiting requests right now. Retrying shortly.", now),
  ).toBeNull();
  expect(googleAiPlanAllowance(undefined, now)).toBeNull();
});

test("an execution returns only its own refresh and never reinstates a removed login", async () => {
  const account = home();
  const directory = home(null);
  const placed = await placeOpenCodeCredential(
    account,
    "opencode",
    migrate(directory),
    undefined,
    directory,
  );
  expect(placed).toBe(credential);
  expect(existsSync(join(account, OPENCODE_DATABASE))).toBe(false);
  const renewed = credential.replace("access-1", "access-2");
  refresh(directory, renewed);
  const files = [
    { path: OPENCODE_CREDENTIAL_FILE, data: Buffer.from(credential).toString("base64") },
  ];
  refreshOpenCodeReturn(files, directory, placed!);
  refreshOpenCodeReturn(files, directory, placed!);
  expect(Buffer.from(files[0]!.data, "base64").toString()).toBe(renewed);
  expect(readFileSync(join(account, OPENCODE_CREDENTIAL_FILE), "utf8")).toBe(credential);
  const signedOut: RunnerAgentCredentialFiles = [];
  refreshOpenCodeReturn(signedOut, directory, placed!);
  expect(signedOut).toEqual([]);
  const newer = [
    { path: OPENCODE_CREDENTIAL_FILE, data: Buffer.from("new login").toString("base64") },
  ];
  refreshOpenCodeReturn(newer, directory, placed!);
  expect(Buffer.from(newer[0]!.data, "base64").toString()).toBe("new login");
});

test("the Google AI plan uses the execution database only", async () => {
  const account = googleHome();
  const directory = home(null);
  await placeOpenCodeCredential(
    account,
    "opencode",
    migrate(directory),
    async () => "2.6.4",
    directory,
  );
  expect(existsSync(join(account, OPENCODE_DATABASE))).toBe(false);
  expect(rows(directory).map((row) => row.integration_id)).toEqual(["google-ai-plan"]);
});

test.each(["opencode", "google-ai-plan"] as const)(
  "a turn gets a renewed %s sign-in and never an older one",
  async (integration) => {
    const plan = integration === "google-ai-plan";
    const path = plan ? GOOGLE_AI_PLAN_CREDENTIAL_FILE : OPENCODE_CREDENTIAL_FILE;
    const signIn = (access: string, expires: number, renewal = "") =>
      JSON.stringify({ type: "oauth", access, refresh: renewal, expires });
    const account = home(null);
    mkdirSync(dirname(join(account, path)), { recursive: true });
    const deliver = (value: string) => writeFileSync(join(account, path), value);
    deliver(signIn("first", 1_000));
    const directory = home(null);
    await placeOpenCodeCredential(
      account,
      "opencode",
      migrate(directory),
      async () => "2.6.4",
      directory,
    );
    const id = rows(directory)[0]!.id;
    const errors: unknown[] = [];
    let check = () => {};
    let stopped = false;
    const stop = followOpenCodeRenewals(
      account,
      directory,
      (error) => errors.push(error),
      (run) => {
        check = run;
        return () => (stopped = true);
      },
    );
    const held = () => rows(directory).map((row) => ({ id: row.id, ...JSON.parse(row.value) }));

    check();
    deliver(signIn("second", 2_000));
    check();
    expect(held()).toMatchObject([{ id, access: "second", expires: 2_000 }]);
    deliver(signIn("late", 1_500));
    check();
    deliver(signIn("own-refresh", 3_000, "refresh"));
    check();
    expect(held()).toMatchObject([{ id, access: "second" }]);

    deliver("private-half");
    check();
    check();
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).not.toContain("private");
    deliver(signIn("third", 3_000));
    check();
    expect(held()).toMatchObject([{ id, access: "third" }]);
    rmSync(join(account, path));
    check();
    expect(errors).toHaveLength(1);
    stop();
    expect(stopped).toBe(true);
  },
);

test("a renewed sign-in never brings back one OpenCode removed", async () => {
  const account = home(credential.replace("refresh-1", ""));
  const directory = home(null);
  await placeOpenCodeCredential(account, "opencode", migrate(directory), undefined, directory);
  const db = new Database(join(directory, OPENCODE_DATABASE));
  db.run("DELETE FROM credential");
  db.close();
  let check = () => {};
  followOpenCodeRenewals(
    account,
    directory,
    (error) => {
      throw error;
    },
    (run) => {
      check = run;
      return () => {};
    },
  );
  check();
  expect(rows(directory)).toEqual([]);
});
