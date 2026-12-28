import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  MINIMUM_RUNNER_VERSION,
  RUNNER_TOKEN_HEADER,
  type RunnerEvent,
} from "../src/runner-protocol";

type Paws = {
  coordinator: typeof import("../src/runner-coordinator");
  db: typeof import("../src/db");
  credentials: typeof import("../src/credentials");
  workspace: typeof import("../src/workspace");
  pglite: typeof import("../test/pglite");
  fixtures: typeof import("../test/pglite-fixtures");
  plugins: typeof import("../test/plugin-sources");
  vmHosts: typeof import("../src/vm-hosts");
};
type Runner = {
  daemon: typeof import("../src/runner-daemon");
  protocol: typeof import("../src/runner-protocol");
};

export type CompatibilityReport = {
  refusals: string[];
  heartbeatError: string | null;
  delivered: boolean;
  rejected: string[];
  credentialDelivered: boolean;
  issueVmError: string | null;
  issueVmBodies: string[][];
  eventRefusals: string[];
  unsampledEvents: string[];
};

type Schema = {
  def: {
    type: string;
    innerType: Schema;
    getter(): Schema;
    in: Schema;
    out: Schema;
    values: unknown[];
    entries: Record<string, unknown>;
    options: Schema[];
    element: Schema;
    valueType: Schema;
    shape: Record<string, Schema>;
  };
  safeParse(value: unknown): { success: boolean };
};

const REPOSITORY = resolve(import.meta.dir, "..");

async function run(argv: string[], cwd = REPOSITORY) {
  const child = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`${argv.join(" ")} exited ${code}: ${stderr || stdout}`);
  return stdout;
}

async function checkout(ref: string, root: string, name: string) {
  if (ref === ".") return REPOSITORY;
  const dir = join(root, name);
  mkdirSync(dir);
  const commit = (await run(["git", "rev-parse", "--verify", `${ref}^{commit}`])).trim();
  await run([
    "bash",
    "-o",
    "pipefail",
    "-c",
    'git archive "$1" | tar -x -C "$2"',
    "-",
    commit,
    dir,
  ]);
  await run(["bun", "install", "--frozen-lockfile"], dir);
  return dir;
}

async function loadPaws(tree: string): Promise<Paws> {
  return {
    coordinator: await import(join(tree, "src/runner-coordinator/index.ts")),
    db: await import(join(tree, "src/db/index.ts")),
    credentials: await import(join(tree, "src/credentials/index.ts")),
    workspace: await import(join(tree, "src/workspace/index.ts")),
    pglite: await import(join(tree, "test/pglite.ts")),
    fixtures: await import(join(tree, "test/pglite-fixtures.ts")),
    plugins: await import(join(tree, "test/plugin-sources.ts")),
    vmHosts: await import(join(tree, "src/vm-hosts/index.ts")),
  };
}

async function loadRunner(tree: string): Promise<Runner> {
  return {
    daemon: await import(join(tree, "src/runner-daemon/index.ts")),
    protocol: await import(join(tree, "src/runner-protocol/index.ts")),
  };
}

async function serverTls(root: string) {
  const key = join(root, "server.key");
  const cert = join(root, "server.pem");
  await run([
    "openssl",
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:P-256",
    "-nodes",
    "-keyout",
    key,
    "-out",
    cert,
    "-days",
    "1",
    "-subj",
    "/CN=localhost",
    "-config",
    "/dev/null",
    "-addext",
    "subjectAltName=DNS:localhost,IP:127.0.0.1",
  ]);
  chmodSync(key, 0o600);
  return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
}

function everyHostField(runner: Runner, sampled: Record<string, unknown>) {
  const host: Record<string, unknown> = { ...sampled };
  const shape = runner.protocol.RunnerHostStatusSchema.shape as Record<
    string,
    { safeParse(value: unknown): { success: boolean } }
  >;
  for (const [name, field] of Object.entries(shape)) {
    if (host[name] !== undefined) continue;
    const value = [null, "runner", 1, "1.0.0", []].find(
      (candidate) => field.safeParse(candidate).success,
    );
    if (value !== undefined) host[name] = value;
  }
  return host;
}

const LEAVES: unknown[] = [
  "a".repeat(40),
  "a".repeat(64),
  "00000000-0000-4000-8000-000000000000",
  "text/plain",
  "paws-preview-a-1",
  "https://paws-preview-a-1.example.invalid/",
  1,
  true,
  null,
];

function largestValid(schema: Schema, value: Record<string, unknown>, optional: string[]) {
  if (schema.safeParse(value).success) return [value];
  if (optional.length > 10) return [];
  const subsets = Array.from({ length: 1 << optional.length }, (_, mask) =>
    optional.filter((_key, index) => mask & (1 << index)),
  ).sort((a, b) => a.length - b.length);
  const covered = new Set<string>();
  const kept: Record<string, unknown>[] = [];
  for (const drop of subsets) {
    const sample = Object.fromEntries(Object.entries(value).filter(([key]) => !drop.includes(key)));
    if (!schema.safeParse(sample).success || Object.keys(sample).every((key) => covered.has(key)))
      continue;
    kept.push(sample);
    for (const key of Object.keys(sample)) covered.add(key);
  }
  return kept;
}

export function eventSamples(schema: Schema, depth = 0): unknown[] {
  const def = schema.def;
  if (depth > 12) return [];
  switch (def.type) {
    case "optional":
    case "nullable":
    case "default":
    case "readonly":
      return eventSamples(def.innerType, depth);
    case "lazy":
      return eventSamples(def.getter(), depth + 1);
    case "pipe":
      return eventSamples(def.in.def.type === "transform" ? def.out : def.in, depth);
    case "literal":
      return def.values;
    case "enum":
      return Object.values(def.entries);
    case "union":
      return def.options.flatMap((option) => eventSamples(option, depth + 1));
    case "array": {
      const values = eventSamples(def.element, depth + 1);
      return schema.safeParse(values).success ? [values] : values.map((value) => [value]);
    }
    case "record": {
      const values = eventSamples(def.valueType, depth + 1);
      const record = Object.fromEntries(values.map((value, index) => [`a${index}`, value]));
      return schema.safeParse(record).success ? [record] : values.map((value) => ({ a: value }));
    }
    case "object": {
      const shape = def.shape;
      const fields = Object.entries(shape).map(
        ([key, field]) => [key, eventSamples(field, depth + 1)] as const,
      );
      if (fields.some(([, values]) => !values.length)) return [];
      const base = Object.fromEntries(fields.map(([key, values]) => [key, values[0]]));
      const optional = Object.keys(shape).filter((key) => shape[key]!.safeParse(undefined).success);
      return [
        base,
        ...fields.flatMap(([key, values]) =>
          values.slice(1).map((value) => ({ ...base, [key]: value })),
        ),
      ].flatMap((value) => largestValid(schema, value, optional));
    }
    default:
      return LEAVES.filter((value) => schema.safeParse(value).success).slice(0, 1);
  }
}

export async function checkRunnerCompatibility(options: {
  pawsTree: string;
  runnerTree: string;
  root: string;
  unknownHostField?: string;
  refusedIssueVmField?: string;
  pawsFirstPreDeploy?: boolean;
}): Promise<CompatibilityReport> {
  const paws = await loadPaws(options.pawsTree);
  const runner = await loadRunner(options.runnerTree);
  const identity = join(options.root, "identity");
  const secretsDir = join(options.root, "secrets");
  mkdirSync(secretsDir, { mode: 0o700 });
  const tls = await serverTls(options.root);
  const { db, close } = await paws.pglite.tempStore();
  const now = Date.now();
  const userId = await paws.db.putWorkspaceUser(db, {
    id: paws.workspace.workspaceId(),
    linearUserId: "owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const workspace = await paws.db.consumeWorkspaceBootstrap(db, {
    id: paws.workspace.workspaceId(),
    organizationId: "org",
    name: "Compatibility",
    userId,
    tokenHash: paws.workspace.workspaceTokenHash(
      await paws.workspace.issueWorkspaceBootstrap(db, "org", now),
    ),
    now,
  });
  const principal = {
    workspaceId: workspace.id,
    userId,
    role: "admin" as const,
    authenticatedAt: now,
    teamIds: [],
  };
  const logged: string[] = [];
  const warn = console.warn;
  console.warn = (...parts: unknown[]) => logged.push(parts.map(String).join(" "));
  const issueVmBodies: string[][] = [];
  const issueVms = async (request: Request, runnerId: string) => {
    if (new URL(request.url).pathname !== "/v1/issue-vms") return null;
    const keys = Object.keys((await request.clone().json()) as object);
    issueVmBodies.push(keys);
    if (options.refusedIssueVmField && keys.includes(options.refusedIssueVmField))
      return Response.json({ error: "The unit report is not valid." }, { status: 400 });
    return paws.vmHosts.handleVmHostRunnerRequest(request, runnerId, db);
  };
  const coordinator = await paws.coordinator
    .openRunnerCoordinator({
      eventKey: Buffer.alloc(32, 7),
      root: identity,
      db,
      secretsDir,
      agents: paws.plugins.ownAgents(),
      onError: () => {},
      issueVms,
    })
    .finally(() => {
      console.warn = warn;
    });
  const address = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls,
    fetch: (request, server) =>
      new URL(request.url).pathname.startsWith("/v1/")
        ? coordinator.api(request, (seconds) => server.timeout(request, seconds))
        : coordinator.hostEnrollment(request),
  });
  let held: { bindingId: string; agent: "codex" }[] = [];
  const received: string[] = [];
  const oauthFiles = (iat: number, exp: number) => {
    const claims = Buffer.from(JSON.stringify({ iat, exp })).toString("base64url");
    const tokens = { access_token: `e30.${claims}.test`, refresh_token: "fixture-refresh" };
    return [
      {
        path: ".codex/auth.json",
        data: Buffer.from(JSON.stringify({ tokens })).toString("base64"),
      },
    ];
  };
  const sample = runner.daemon.createRunnerHostSampler({ workRoot: options.root });
  const daemon = runner.daemon.openRunnerDaemon({
    root: join(options.root, "runner"),
    controlPlaneUrl: `https://127.0.0.1:${address.port}`,
    serverCa: tls.cert,
    allowedRepositories: ["fixture/repository"],
    concurrency: 1,
    conversationConcurrency: 1,
    sampleHost: () =>
      ({
        ...everyHostField(runner, sample()),
        ...(options.unknownHostField ? { [options.unknownHostField]: null } : {}),
      }) as never,
    accountBindings: () => held,
    agentCredentials: {
      write: (account, _agent, files) => {
        if (files.length) received.push(account.bindingId);
      },
      busy: () => false,
      remove: () => {},
    },
  });
  try {
    const enrollment = await coordinator.control.createEnrollment(principal, {
      name: "Compatibility runner",
    });
    const paired = await daemon.enroll("Compatibility runner", enrollment.token);
    if (paired.phase !== "paired") throw new Error("The runner did not pair.");
    await coordinator.control.setStatus(principal, paired.runnerId, "active");
    await paws.fixtures.signInFixtureRunner(db, paired.runnerId, "codex");
    const [bound] = await paws.db.runnerNamedBindings(db, paired.runnerId, workspace.id);
    assert(bound, "The fixture account is not bound to the runner.");
    held = [{ bindingId: bound.bindingId, agent: "codex" }];
    const files = oauthFiles(now / 1000, now / 1000 + 3600);
    let written = "stale_version";
    for (let version = 1; written !== "written" && version <= 4; version++)
      written = await db.transaction((q) =>
        paws.credentials.writeAgentCredentialSteps(q, secretsDir, {
          accountId: bound.accountId,
          runnerId: paired.runnerId,
          version,
          blob: JSON.stringify(files),
          now,
          signInMethod: "device",
        }),
      );
    assert.equal(written, "written", "The fixture sign-in was not stored.");
    const heartbeatError = await daemon
      .heartbeat([], [], [], [], [])
      .then(() => daemon.heartbeat([], [], [], [], []))
      .then(
        () => null,
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
    const refusals = logged.filter((line) => /\/v1\/heartbeat answered 403/.test(line));
    if (heartbeatError)
      return {
        refusals,
        heartbeatError,
        delivered: false,
        rejected: [],
        credentialDelivered: false,
        issueVmError: null,
        issueVmBodies,
        eventRefusals: [],
        unsampledEvents: [],
      };
    const command = await coordinator.health.request(principal, paired.runnerId, {
      type: "login_check",
      agent: "codex",
    });
    const polled = await daemon.pollCommands();
    const rejected = polled.rejected.map(String);
    if (polled.commands.some((entry) => entry.id === command.commandId)) {
      try {
        await daemon.prepareCredentials(command.commandId);
      } catch (error) {
        rejected.push(`Preparing the sign-in failed: ${error}`);
      }
    }
    const issueVmError = await daemon.issueVmHost([], [], ["01JVM00000000000000000000A"]).then(
      () => null,
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    const eventSchema = runner.protocol.RunnerEventSchema as unknown as Schema;
    const events = (eventSamples(eventSchema) as RunnerEvent[]).filter(
      (event) =>
        !(
          options.pawsFirstPreDeploy &&
          event.type === "closeout" &&
          event.progress.type === "output"
        ),
    );
    for (const event of events) {
      if (event.type !== "closeout" || event.progress.type !== "output") continue;
      const bytes = runner.protocol.CLOSEOUT_LIVE_OUTPUT_MAX_BYTES ?? 4_000;
      event.progress.tail = "\x01".repeat(bytes);
      event.progress.bytes = bytes;
    }
    const eventTypes = eventSchema.def.options.flatMap(
      (option) => option.def.shape.type!.def.values as string[],
    );
    const eventRefusals: string[] = [];
    for (const [index, event] of events.entries()) {
      if (options.pawsFirstPreDeploy && event.type === "test_permit") continue;
      const before = logged.length;
      const failure = await daemon
        .sendEvent(
          {
            runId: "01JVM00000000000000000000B",
            generation: 1,
            sequence: index + 1,
            event,
          } as never,
          "a".repeat(43),
        )
        .then(
          () => null,
          (error: { status?: number }) => (error.status === 409 ? null : String(error)),
        );
      const fields = logged
        .slice(before)
        .find((line) => /\/v1\/events answered .*rejected fields:/.test(line))
        ?.split("rejected fields:")[1];
      if (fields) eventRefusals.push(`rejected fields of the ${event.type} event:${fields}`);
      else if (failure) eventRefusals.push(`did not take the ${event.type} event: ${failure}`);
    }
    return {
      eventRefusals: [...new Set(eventRefusals)],
      unsampledEvents: eventTypes.filter((type) => !events.some((event) => event.type === type)),
      refusals,
      heartbeatError,
      delivered: polled.commands.some((entry) => entry.id === command.commandId),
      rejected,
      credentialDelivered: received.includes(bound.bindingId),
      issueVmError,
      issueVmBodies,
    };
  } finally {
    daemon.close();
    await address.stop(true);
    await coordinator.stop();
    await close();
  }
}

export function compatibilityFailures(
  report: CompatibilityReport,
  revisions = { paws: "candidate", runner: "candidate" },
): string[] {
  return [
    ...report.eventRefusals.map(
      (refusal) => `Paws ${revisions.paws} ${refusal}, runner ${revisions.runner}`,
    ),
    ...report.unsampledEvents.map((type) => `The check could not build a ${type} event.`),
    ...report.refusals,
    ...(report.heartbeatError ? [`Heartbeat failed: ${report.heartbeatError}`] : []),
    ...(report.delivered ? [] : ["The login_check command was not delivered."]),
    ...report.rejected.map((reason) => `The runner rejected a command: ${reason}`),
    ...(report.credentialDelivered ? [] : ["The command's sign-in was not delivered."]),
    ...(report.issueVmError ? [`The unit report failed: ${report.issueVmError}`] : []),
  ];
}

async function revision(ref: string) {
  const commit = (
    await run(["git", "rev-parse", "--verify", `${ref === "." ? "HEAD" : ref}^{commit}`])
  ).trim();
  return `${ref === "." ? "candidate" : ref} (${commit.slice(0, 12)})`;
}

async function hasRunnerToken(ref: string) {
  if (ref === ".") return true;
  const argv = ["git", "grep", "-q", RUNNER_TOKEN_HEADER, `${ref}^{commit}`, "--"];
  const child = Bun.spawn([...argv, "src/runner-protocol"], { cwd: REPOSITORY, stderr: "pipe" });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (code > 1) throw new Error(`Can't read ${ref}: ${stderr}`);
  return code === 0;
}

/* Why: A runner and a Paws can talk only when both know the runner token. A pair with a release from before it says nothing about the candidate. */
export async function compatibilityPairs(
  options: { pawsRef?: string; runnerRef: string; pawsFirst?: boolean },
  hasToken: (ref: string) => Promise<boolean> = hasRunnerToken,
) {
  const { pawsRef, runnerRef, pawsFirst = false } = options;
  const pairs: { paws: string; runner: string; preDeploy?: boolean }[] = [];
  const skipped: string[] = [];
  if (pawsRef) {
    if (await hasToken(pawsRef))
      pairs.push({ paws: pawsRef, runner: runnerRef, preDeploy: pawsFirst });
    else if (pawsFirst)
      skipped.push(
        `runner ${runnerRef} against Paws ${pawsRef}: this Paws has no runner tokens yet`,
      );
    else
      throw new Error(
        `Paws ${pawsRef} is from before runner tokens, so no runner of this release can connect to it. Deploy a Paws with runner tokens first, or name the commit that is about to be deployed.`,
      );
    const minimum = `v${MINIMUM_RUNNER_VERSION.join(".")}`;
    if (await hasToken(minimum)) pairs.push({ paws: ".", runner: minimum });
    else skipped.push(`runner ${minimum} against this Paws: this runner has no token yet`);
  }
  if (!pawsRef || pawsFirst) pairs.push({ paws: ".", runner: runnerRef });
  return { pairs, skipped };
}

async function main(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      "paws-ref": { type: "string" },
      "runner-ref": { type: "string", default: "." },
      "paws-first": { type: "boolean" },
    },
  });
  const { pairs, skipped } = await compatibilityPairs({
    pawsRef: values["paws-ref"],
    runnerRef: values["runner-ref"],
    pawsFirst: values["paws-first"],
  });
  for (const line of skipped) console.log(`SKIP ${line}`);
  const root = mkdtempSync(join(tmpdir(), "paws-runner-compat-"));
  let failed = false;
  try {
    for (const [index, pair] of pairs.entries()) {
      const revisions = { paws: await revision(pair.paws), runner: await revision(pair.runner) };
      const pawsFirstPreDeploy = pair.preDeploy ?? false;
      const label = `runner ${revisions.runner} against Paws ${revisions.paws}${pawsFirstPreDeploy ? " (pre-deploy, excluding Closeout output and test permits)" : ""}`;
      const dir = join(root, String(index));
      mkdirSync(dir);
      const failures = compatibilityFailures(
        await checkRunnerCompatibility({
          pawsTree: await checkout(pair.paws, dir, "paws"),
          runnerTree: await checkout(pair.runner, dir, "runner"),
          root: dir,
          pawsFirstPreDeploy,
        }),
        revisions,
      );
      failed ||= failures.length > 0;
      console.log(failures.length ? `FAIL ${label}\n  ${failures.join("\n  ")}` : `PASS ${label}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return failed ? 1 : 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
