import { allowsParallel, runCommandBatches } from "./run/batches";
import { journalCaught } from "../journal";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { checkoutPatterns } from "../worktree-checkout";
import { delimiter, join } from "node:path";
import { afterOrder, earlyCommands, prerequisites, waitingMessage } from "./policy/after";
import { anyPathMatches, pathsMatch } from "./policy/paths";
import { loadMemoryPolicy, type TreePolicy } from "./policy/resolve";
import type { PolicyFilesLoad } from "./policy/load";
import { changesPolicyInput } from "./policy/inputs";
import { POLICY_SCHEMA_SUMMARY } from "./policy/schema-summary";
import {
  credentialSecrets,
  pullRequestDraftKey,
  scrubCommandEnv,
  usesPullRequestDraft,
  withPrivateTemp,
  withPullRequestDraft,
  type PullRequestDraft,
} from "./run/env";
import { scrubText } from "./run/scrub";
import { trackCommandOutput, type LiveCommandOutput } from "./command-output";
import { changedLines, git, highRiskGlobsAt, readHead, resolveCommit } from "./run/exec";
import { applyProfile, skipReason, type CloseoutRoute } from "./evaluate/profile";
import { executeProbe, PROBE_TIMEOUT_SECONDS } from "./run/probe";
import { probeArgv, probeCheckId } from "./rule-result";
import {
  localRulecheckDigest,
  RULECHECK_CHECK_ID,
  RULECHECK_REUSED,
  rulecheckPasses,
  runRulecheck,
  type RulecheckResult,
} from "./run/rulecheck";
import {
  countEvidence,
  evidenceRequest,
  previewRequest,
  VISUAL_REVIEW_HINT,
} from "./evaluate/evaluate";
import { publishedAtHead } from "./published";
import { withSince } from "./since";
import type {
  PublishedEvidence,
  ResolvedEvidence,
  ResolvedItem,
  ResolvedRequirement,
  ResolvedRule,
  ResolvedSetup,
  TestSelect,
  TestResources,
} from "./types";
import {
  failedTestFiles,
  failedTestsText,
  fittedTests,
  missingDir,
  runTestCheck,
  scrubFailures,
  storedFailedTests,
  storedTestSelection,
  type FailedTest,
  type StoredFailedTests,
  type StoredTestSelection,
} from "./tests";

export type SessionCommandResult = {
  argv: string[];
  head: string;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  timeoutSeconds: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  failedTests?: FailedTest[];
  testRetryKey?: string;
  testSelection?: StoredTestSelection;
};

export type SessionRuleResult = {
  argv: string[];
  head: string;
  // Security: Trust only the policy digest, never the candidate checkout.
  probeSha256: string;
  exitCode: number | null;
  timedOut: boolean;
  dirty: boolean;
  headMoved: boolean;
  durationMs: number;
  timeoutSeconds: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
};

export type CloseoutSession = {
  /* Invariant: `probes` adds each listed rule's result. A probe runs at most once per fingerprint
   * (head, policy digest and changed files). `list_checks` in implement and fix turns and the
   * turn-end report ask for it. A result never changes `pending` or `blocked` unless `rulesFirst`
   * is set.
   */
  report(options?: {
    finish?: boolean;
    progress?: boolean;
    probes?: boolean;
    partial?: { signal: AbortSignal; snapshot?: () => string };
  }): Promise<string>;
  run(id: string, model?: string, keepGoing?: boolean): Promise<string>;
  recorded(): Promise<string | undefined>;
  lastRecorded(): Promise<string | undefined>;
  runRemaining(rulecheckMode?: "shadow" | "enforce"): Promise<string>;
  settled(): Promise<void>;
};

export type CloseoutSessionOptions = {
  policy: () => Promise<PolicyFilesLoad>;
  signal?: AbortSignal;
  /* Why: Bin dirs of the task's installed runtimes. A check's `PATH` starts with them, so it
   * finds those runtimes before the system ones. Without them the check inherits `PATH`
   * unchanged.
   */
  runtimeBinPaths?: readonly string[];
  basePath?: string;
  checkEnv?: Record<string, string>;
  rulecheckFallbackPath?: string;
  allowCommand?: (argv: readonly string[]) => void;
  onProgress?: (event: CloseoutSessionEvent) => void;
  withTestPermit?: <T>(
    check: CloseoutAttempt,
    resources: TestResources,
    signal: AbortSignal,
    run: (onProgress: CloseoutSessionOptions["onProgress"]) => Promise<T>,
  ) => Promise<T>;
  rulesFirst?: boolean;
  probeChecks?: boolean;
  fromCi?: readonly string[];
  carried?: readonly string[];
  builtinRulecheck?: boolean;
  testRetries?: readonly { id: string; key: string; attempt: number; files: readonly string[] }[];
  focus?: CloseoutFocus;
  pullRequest?: () => Promise<PullRequestDraft | undefined>;
  route?: CloseoutRoute;
};

export type CloseoutFocus = {
  scope: "failed" | "changed";
  head: string;
  policyDigest: string;
  passed: readonly string[];
  since?: readonly string[];
};

export type CloseoutSessionCheck = {
  id: string;
  kind: string;
  command: string;
  status: string;
  failedAttempts: number;
};

type CloseoutAttempt = {
  head: string;
  id: string;
  kind: string;
  command: string;
  attempt: number;
  maxAttempts: number | null;
};

export type CloseoutSessionEvent =
  | {
      type: "report";
      head: string;
      maxAttempts: number | null;
      checks: CloseoutSessionCheck[];
      blocked: string | null;
    }
  | ({ type: "started" } & CloseoutAttempt)
  | ({ type: "output" } & CloseoutAttempt & LiveCommandOutput)
  | {
      type: "finished";
      head: string;
      id: string;
      kind: string;
      command: string;
      attempt: number;
      maxAttempts: number | null;
      state: "passed" | "failed" | "exhausted" | "cancelled";
      exitCode: number | null;
      timedOut: boolean;
      durationMs: number;
      stdout: string;
      stderr: string;
      truncated: boolean;
      base?: string;
      policyDigest?: string;
      clean?: boolean;
      failedTests?: StoredFailedTests;
      testSelection?: StoredTestSelection;
    };

const PROGRESS_OUTPUT_CHARS = 16_000;
const FINISHED_EVENT_BYTES = 200_000;
const LOG_DIR = ".paws-closeout";
const MAX_LOG_CHARS = 16_000_000;

type ItemMemory = {
  failures: number;
  passed: boolean;
  stale: boolean;
  kind: string;
  result?: SessionCommandResult;
  pass?: Extract<CloseoutSessionEvent, { type: "finished" }>;
  covered?: Covered;
};

type Covered = { policyDigest: string; paths: string[]; except?: string[]; digest: string };

type Listed = {
  id: string;
  kind: string;
  hint: string;
  exec?: string[];
  timeoutSeconds?: number;
  paths?: string[];
  except?: string[];
  differentModel: boolean;
  matched: string[];
  evidence?: ResolvedEvidence;
  select?: TestSelect;
  resources?: TestResources;
  dir?: string;
  fast?: boolean;
  after?: string[];
  probe?: { rule: ResolvedRule; bytes: Uint8Array };
  rulecheck?: { base: string; digest: string; mode: "shadow" | "enforce" };
};

type Prepared =
  | { kind: "empty"; policyChanged: boolean }
  | { kind: "blocked"; message: string; unavailable?: true }
  | {
      kind: "ready";
      policy: TreePolicy;
      required: Listed[];
      rules: ListedRule[];
      published: PublishedEvidence[];
      deferred: Deferred;
      skipped: ReadonlyMap<string, "from_ci" | "carried" | "skipped">;
      policyChanged: boolean;
    };

type Deferred = { head: string; ids: ReadonlySet<string>; failed: ReadonlySet<string> } | undefined;

type ListedRule = {
  id: string;
  summary: string;
  matched_paths: string[];
  result?: SessionRuleResult;
};

export function createCloseoutSession(
  workspace: string,
  options: CloseoutSessionOptions,
): CloseoutSession {
  const memory = new Map<string, ItemMemory>();
  const skipped = new Map<string, "from_ci" | "carried" | "skipped">();
  for (const id of options.carried ?? []) skipped.set(id, "carried");
  for (const id of options.fromCi ?? []) skipped.set(id, "from_ci");
  let fingerprint: string | undefined;
  let draftKey: string | undefined;
  let checkedHead: string | undefined;
  let probed = new Map<string, SessionRuleResult>();
  let probedKey: string | undefined;
  let chain: Promise<unknown> = Promise.resolve();
  let listed: Prepared | undefined;
  let last: { report: string; head: string | undefined } | undefined;
  let builtin: { base: string; head: string; result: RulecheckResult | undefined } | undefined;
  let builtinMode: "shadow" | "enforce" | undefined;
  const halt: Halt = { controller: new AbortController(), finished: 0, last: new Map() };
  const running = new Map<string, Promise<{ ok: boolean; text: string }>>();
  const once: Once = (id, work) => {
    let run = running.get(id);
    if (!run) {
      run = work().finally(() => running.delete(id));
      running.set(id, run);
    }
    return run;
  };
  const inFlight = new Set<Promise<string>>();
  const failedOn: FailedOn = new Map();

  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const run = chain.then(work, work);
    chain = run.then(
      () => undefined,
      (caughtError1) => {
        journalCaught(caughtError1, "session.createCloseoutSession", null);
        return undefined;
      },
    );
    return run;
  };

  const prepare = async (): Promise<Prepared> => {
    const source = await options.policy();
    if (!source.ok) return { kind: "blocked", ...source };
    if (source.absent) {
      const changes = await changedPaths(workspace, false);
      return {
        kind: "empty",
        policyChanged: changes.ok && changesPolicyInput({ files: [], items: [] }, changes.paths),
      };
    }
    const loaded = loadMemoryPolicy(source.files);
    if (!loaded.ok) return { kind: "blocked", message: loaded.message };
    if (loaded.absent || loaded.policy.digest !== source.digest)
      return { kind: "blocked", message: "The Closeout policy does not match its digest" };
    const focus = options.focus;
    const chosen = await profiled(
      workspace,
      options.route,
      focus?.since && focus.policyDigest === loaded.policy.digest
        ? withSince(loaded.policy, { head: focus.head, ids: focus.since })
        : loaded.policy,
    );
    if (!chosen.ok) return { kind: "blocked", message: chosen.message };
    const { policy } = chosen;
    const current = await candidateOf(workspace, policy);
    if (!current.ok) return { kind: "blocked", message: current.message };
    const { head, paths, fingerprint: next } = current;
    if (fingerprint !== undefined && fingerprint !== next) {
      for (const [id, kept] of await keptAfterChange(
        workspace,
        memory,
        current,
        checkedHead,
        policy,
      )) {
        const state = memory.get(id)!;
        state.passed = kept;
        state.stale = !kept;
      }
    }
    fingerprint = next;
    checkedHead = head;
    const draft = pullRequestDraftKey(await options.pullRequest?.());
    if (draftKey !== undefined && draftKey !== draft) staleDraftChecks(policy, memory);
    draftKey = draft;
    const published = source.published
      ? await publishedAtHead(
          workspace,
          head,
          source.published,
          policy.items,
          commandEnv(),
          await comparisonBase(workspace),
        )
      : [];
    const rulecheck =
      options.probeChecks && source.rulecheckMode
        ? await listedRulecheck(workspace, policy, source.rulecheckMode)
        : undefined;
    const required = [
      ...(rulecheck ? [rulecheck] : []),
      ...select(policy, paths, options.probeChecks),
    ];
    const left = policy.items.filter((item) => item.skipped !== undefined);
    return {
      kind: "ready",
      policy,
      required,
      rules: options.probeChecks ? [] : selectRules(policy.rules, paths),
      published,
      deferred: await deferredOf(workspace, policy, required, options.focus),
      skipped: new Map([...skipped, ...left.map((item) => [item.id, "skipped"] as const)]),
      policyChanged: changesPolicyInput(policy, paths),
    };
  };

  const judgeRules = async (prepared: Prepared, signal = options.signal): Promise<void> => {
    if (prepared.kind !== "ready") return;
    if (!options.rulesFirst && !commandsPassed(prepared, memory)) return;
    const probeKey = `${fingerprint}\n${pullRequestDraftKey(await options.pullRequest?.())}`;
    if (probedKey !== probeKey) {
      probed = new Map();
      probedKey = probeKey;
    }
    const unprobed = prepared.rules.filter(
      (rule) => !probed.has(rule.id) && !prepared.skipped.has(probeCheckId(rule.id)),
    );
    for (const rule of prepared.rules) {
      const result = probed.get(rule.id);
      if (result) rule.result = result;
    }
    await runProbes(workspace, { ...prepared, rules: unprobed }, { ...options, signal });
    for (const rule of unprobed) if (rule.result) probed.set(rule.id, rule.result);
  };

  const ruleBreak = (prepared: Prepared): string | undefined => {
    if (!options.rulesFirst || prepared.kind !== "ready") return undefined;
    const broken = prepared.rules.find((rule) => rule.result && ruleBroke(rule.result));
    return broken
      ? `Rule ${broken.id} broke. Stop and finish this turn; Paws asks the team about it before any check runs.`
      : undefined;
  };

  const rulecheck = async () => {
    if (!options.builtinRulecheck || options.carried?.includes(RULECHECK_REUSED)) return;
    options.signal?.throwIfAborted();
    const gitEnv = commandEnv();
    const base = await resolveCommit(workspace, "refs/remotes/origin/main", gitEnv);
    const head = await readHead(workspace, gitEnv);
    if (base === null || head === null) return;
    if (builtin?.base === base && builtin.head === head) return builtin.result;
    const env = commandEnv({
      runtimeBinPaths: options.runtimeBinPaths,
      basePath: options.basePath,
    });
    const result = await runRulecheck({
      repo: workspace,
      base,
      head,
      env: withRulecheckFallback(env, options.rulecheckFallbackPath),
      mode: builtinMode,
      signal: options.signal,
    });
    options.signal?.throwIfAborted();
    builtin = { base, head, result };
    return result;
  };

  return {
    report: (request) =>
      exclusive(async () => {
        const partial = request?.partial;
        const signal = partial?.signal;
        signal?.throwIfAborted();
        const rulecheckResult = await rulecheck();
        const prepared = await prepare();
        signal?.throwIfAborted();
        listed = prepared;
        if (partial)
          partial.snapshot = () => {
            const listing = reportOf(prepared, memory, checkedHead);
            if (prepared.kind === "ready" && prepared.rules.length > 0) {
              listing.rules = prepared.rules.map((rule) =>
                rule.result ? rule : { ...rule, status: "Not evaluated" },
              );
            }
            return boundedReport({ ...listing, partial: true });
          };
        if (request?.probes || options.rulesFirst) await judgeRules(prepared, signal);
        signal?.throwIfAborted();
        const broken = ruleBreak(prepared);
        const retained = await retainedPasses(workspace, prepared, memory, checkedHead);
        const listing = reportOf(prepared, memory, checkedHead, retained);
        for (const entry of listing.required as { id: string; running?: boolean }[])
          if (running.has(entry.id)) entry.running = true;
        const report = {
          ...listing,
          ...(rulecheckResult ? { rulecheck: rulecheckResult } : {}),
          ...(broken ? { pending: [], blocked: broken } : {}),
        };
        if (request?.progress && checkedHead !== undefined)
          notifyReport(options, checkedHead, prepared, report);
        if (request?.finish && !broken) for (const pass of retained.values()) notify(options, pass);
        last = { report: boundedReport(report), head: checkedHead };
        return last.report;
      }),
    run: (id, _model, keepGoing = false) => {
      const since = halt.finished;
      const run = (async () => {
        const ready = await exclusive(async () => {
          await rulecheck();
          const prepared = await prepare();
          listed = prepared;
          if (prepared.kind === "blocked") return prepared.message;
          if (prepared.kind === "empty") return `No closeout check ${id}. Call list_checks.`;
          const skip = prepared.skipped.get(id);
          if (skip && prepared.required.some((item) => item.id === id)) {
            if (skip === "skipped") return `Check ${id} is skipped for this kind of work.`;
            return skip === "from_ci"
              ? `Check ${id} was taken from CI.`
              : `Check ${id} was carried from an earlier pass.`;
          }
          if (options.rulesFirst) await judgeRules(prepared);
          return ruleBreak(prepared) ?? { prepared, fingerprint: fingerprint! };
        });
        if (typeof ready === "string") return ready;
        return runId(workspace, ready.prepared, memory, id, options, once, {
          halt,
          since,
          keepGoing,
          failedOn,
          fingerprint: ready.fingerprint,
          busy: (check) => running.has(check),
        });
      })();
      inFlight.add(run);
      return run.finally(() => inFlight.delete(run));
    },
    async runRemaining(rulecheckMode) {
      if (rulecheckMode !== builtinMode) builtin = undefined;
      builtinMode = rulecheckMode;
      options.signal?.throwIfAborted();
      const initial = await this.report({ progress: rulecheckMode !== undefined });
      const report = JSON.parse(initial);
      if (
        rulecheckMode === "enforce" &&
        report.rulecheck &&
        !rulecheckPasses(report.rulecheck, rulecheckMode)
      )
        return initial;
      if (report.blocked !== null || listed?.kind !== "ready") return this.report({ probes: true });
      const remaining = (id: string, kind: string) =>
        report.required.some(
          (check: { id: string; kind: string; status: string; result?: unknown }) =>
            check.id === id &&
            check.kind === kind &&
            !check.result &&
            check.status !== "from_ci" &&
            check.status !== "carried" &&
            check.status !== "skipped",
        );
      for (const setup of listed.policy.setup.filter((entry) => remaining(entry.id, "setup"))) {
        options.signal?.throwIfAborted();
        await this.run(setup.id, undefined, true);
      }
      const commands = listed.policy.items.filter((item) => remaining(item.id, "command"));
      await runCommandBatches(
        afterOrder(commands, (item) => item),
        (item) => rulecheckMode === undefined && allowsParallel(item),
        async (command) => {
          options.signal?.throwIfAborted();
          await this.run(command.id, undefined, true);
          options.signal?.throwIfAborted();
        },
      );
      return this.report({ probes: true });
    },
    settled: async () => {
      while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
    },
    recorded: async () => {
      let prepared = listed;
      if (prepared === undefined || prepared.kind === "blocked") return undefined;
      let view = memory;
      let recordedHead = checkedHead;
      if (prepared.kind === "ready") {
        const policy = prepared.policy;
        const current = await candidateOf(workspace, policy);
        if (!current.ok) {
          prepared = { kind: "blocked", message: current.message };
        } else if (current.fingerprint !== fingerprint) {
          const kept = await keptAfterChange(workspace, memory, current, checkedHead, policy);
          view = new Map(
            [...memory].map(([id, state]) => [
              id,
              kept.has(id) ? { ...state, passed: kept.get(id)!, stale: !kept.get(id) } : state,
            ]),
          );
          const required = [
            ...prepared.required.filter((item) => item.rulecheck),
            ...select(policy, current.paths, options.probeChecks),
          ];
          prepared = {
            ...prepared,
            required,
            rules: options.probeChecks ? [] : selectRules(policy.rules, current.paths),
            published: [],
            deferred: await deferredOf(workspace, prepared.policy, required, options.focus),
            policyChanged: changesPolicyInput(prepared.policy, current.paths),
          };
        }
        if (
          draftKey !== undefined &&
          pullRequestDraftKey(await options.pullRequest?.()) !== draftKey
        ) {
          view = new Map([...view].map(([id, state]) => [id, { ...state }]));
          staleDraftChecks(policy, view);
        }
        recordedHead = current.ok ? current.head : undefined;
      }
      const broken = ruleBreak(prepared);
      const retained = await retainedPasses(workspace, prepared, view, recordedHead);
      last = {
        report: boundedReport({
          ...reportOf(prepared, view, recordedHead, retained),
          ...(broken ? { pending: [], blocked: broken } : {}),
        }),
        head: recordedHead,
      };
      return last.report;
    },
    lastRecorded: async () => {
      if (last === undefined || last.head === undefined) return undefined;
      const current = await git(workspace, ["rev-parse", "HEAD"], commandEnv());
      if (!current.ok || current.stdout.toString("utf8").trim() !== last.head) return undefined;
      return last.report;
    },
  };
}

async function retainedPasses(
  workspace: string,
  prepared: Prepared,
  memory: Map<string, ItemMemory>,
  head: string | undefined,
) {
  const retained = new Map<string, NonNullable<ItemMemory["pass"]>>();
  if (prepared.kind !== "ready" || head === undefined) return retained;
  const byHead = new Map<string, string[] | undefined>();
  const env = commandEnv();
  for (const item of prepared.required) {
    const state = memory.get(item.id);
    const pass = state?.pass;
    if (
      !state?.passed ||
      !state.covered ||
      !pass?.clean ||
      pass.head === head ||
      prepared.skipped.has(item.id) ||
      item.select !== undefined ||
      usesPullRequestDraft(item.exec ?? [])
    )
      continue;
    if (!byHead.has(pass.head)) {
      const diff = await git(
        workspace,
        ["diff", "--name-only", "--no-renames", "-z", pass.head, head, "--"],
        env,
      );
      byHead.set(pass.head, diff.ok ? names(diff.stdout) : undefined);
    }
    const changed = byHead.get(pass.head);
    if (changed && matchedPaths(state.covered, changed).length === 0)
      retained.set(item.id, { ...pass, head });
  }
  if (retained.size > 0 && (!(await clean(workspace)) || (await readHead(workspace, env)) !== head))
    retained.clear();
  return retained;
}

async function keptAfterChange(
  workspace: string,
  memory: Map<string, ItemMemory>,
  current: { head: string; paths: string[] },
  previousHead: string | undefined,
  policy: TreePolicy,
): Promise<Map<string, boolean>> {
  const kept = new Map<string, boolean>();
  const base = await comparisonBase(workspace);
  for (const [id, state] of memory) {
    if (!state.passed && !(state.stale && state.covered)) continue;
    if (state.covered === undefined) {
      const samePolicy = state.pass?.policyDigest === policy.digest;
      kept.set(id, state.kind === "setup" && previousHead === current.head && samePolicy);
      continue;
    }
    kept.set(
      id,
      base !== undefined &&
        state.covered.policyDigest === policy.digest &&
        coveredDigest(workspace, base, state.covered, current.paths) === state.covered.digest,
    );
  }
  return kept;
}

async function coveredOf(
  workspace: string,
  item: Listed,
  policyDigest: string,
): Promise<Covered | undefined> {
  if (item.paths === undefined || item.paths.length === 0) return undefined;
  const base = await comparisonBase(workspace);
  if (base === undefined) return undefined;
  const changes = await listChanges(workspace, base);
  if (changes === undefined) return undefined;
  const scope = {
    paths: item.paths,
    ...(item.except !== undefined ? { except: item.except } : {}),
  };
  return { policyDigest, ...scope, digest: coveredDigest(workspace, base, scope, changes.paths) };
}

function coveredDigest(
  workspace: string,
  base: string,
  scope: { paths: string[]; except?: string[] },
  changed: readonly string[],
): string {
  const hash = createHash("sha256");
  hash.update(base);
  hash.update("\0");
  for (const path of matchedPaths(scope, changed)) {
    hash.update(path);
    hash.update("\0");
    hash.update(blobId(workspace, path));
    hash.update("\0");
  }
  return hash.digest("hex");
}

function blobId(workspace: string, path: string): string {
  const mark = fileMark(workspace, path);
  if (mark === "missing") return "deleted";
  const bytes = mark === "link" ? linkTarget(workspace, path) : mark;
  if (typeof bytes === "string") return bytes;
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

function linkTarget(workspace: string, path: string): Buffer | string {
  try {
    return Buffer.from(readlinkSync(join(workspace, ...path.split("/"))));
  } catch (caughtError) {
    journalCaught(caughtError, "session.linkTarget.readlinkSync", null, "link may be gone");
    return "deleted";
  }
}

function staleDraftChecks(policy: TreePolicy, memory: Map<string, ItemMemory>): void {
  for (const rule of policy.rules) {
    const state = memory.get(probeCheckId(rule.id));
    if (state?.passed) {
      state.passed = false;
      state.stale = true;
    }
  }
  for (const item of [...policy.setup, ...policy.items]) {
    const state = memory.get(item.id);
    if (!state?.passed || !("exec" in item) || !usesPullRequestDraft(item.exec)) continue;
    delete state.covered;
    state.passed = false;
    state.stale = true;
  }
}

async function candidateOf(
  workspace: string,
  policy: TreePolicy,
): Promise<
  { ok: true; head: string; paths: string[]; fingerprint: string } | { ok: false; message: string }
> {
  const needsPaths = [...policy.setup, ...policy.items, ...policy.rules].some(
    (item) => item.paths !== undefined && item.paths.length > 0,
  );
  const changes = await changedPaths(workspace, needsPaths);
  if (!changes.ok) return { ok: false, message: "changed paths are unavailable" };
  const current = await git(workspace, ["rev-parse", "HEAD"], commandEnv());
  if (!current.ok) return { ok: false, message: "candidate commit is unavailable" };
  const head = current.stdout.toString("utf8").trim();
  return {
    ok: true,
    head,
    paths: changes.paths,
    fingerprint: `${head}:${changes.base}:${policy.digest}:${fingerprintOf(workspace, changes.paths)}`,
  };
}

function notifyReport(
  options: CloseoutSessionOptions,
  head: string,
  prepared: Prepared,
  report: Record<string, unknown>,
): void {
  if (!options.onProgress) return;
  const commands = new Map(
    prepared.kind === "ready"
      ? prepared.required.map((item) => [item.id, item.exec?.join(" ") ?? item.hint])
      : [],
  );
  const required = report.required as {
    id: string;
    kind: string;
    status: string;
    failed_attempts: number;
  }[];
  notify(options, {
    type: "report",
    head,
    maxAttempts: prepared.kind === "ready" ? maxAttempts(prepared.policy) : null,
    checks: required.map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      command: commands.get(entry.id) ?? entry.id,
      status: entry.status,
      failedAttempts: entry.failed_attempts,
    })),
    blocked: typeof report.blocked === "string" ? report.blocked : null,
  });
}

function notify(options: CloseoutSessionOptions, event: CloseoutSessionEvent): void {
  try {
    options.onProgress?.(event);
  } catch (caughtError1) {
    journalCaught(caughtError1, "session.notify.onProgress", null);
  }
}

function maxAttempts(policy: TreePolicy): number | null {
  return policy.retry?.maxFailedAttemptsPerItem ?? 3;
}

function lastChars(text: string): { text: string; cut: boolean } {
  return text.length > PROGRESS_OUTPUT_CHARS
    ? { text: text.slice(-PROGRESS_OUTPUT_CHARS), cut: true }
    : { text, cut: false };
}

function reportOf(
  listing: Prepared,
  memory: Map<string, ItemMemory>,
  head: string | undefined,
  retained?: ReadonlyMap<string, NonNullable<ItemMemory["pass"]>>,
): Record<string, unknown> {
  const prepared =
    listing.kind === "ready" && head !== undefined
      ? { ...listing, required: listing.required.filter((item) => item.rulecheck?.base !== head) }
      : listing;
  if (prepared.kind === "empty") {
    return {
      required: [],
      pending: [],
      blocked: null,
      bypassed: false,
      ...(prepared.policyChanged ? { policy_schema: POLICY_SCHEMA_SUMMARY } : {}),
    };
  }
  if (prepared.kind === "blocked") {
    const { message: blocked, unavailable } = prepared;
    return { required: [], pending: [], blocked, bypassed: false, unavailable };
  }
  const max = prepared.policy.retry?.maxFailedAttemptsPerItem ?? 3;
  const scope = prepared.policy.retry?.scope ?? null;
  const { deferred } = prepared;
  const deferredNow = (item: Listed) => {
    if (!deferred?.ids.has(item.id)) return false;
    const now = statusOf(memory.get(item.id), item.kind === "setup" ? 2 : max);
    return now === "missing" || now === "stale";
  };
  const status = (item: Listed) =>
    prepared.skipped.get(item.id) ??
    (item.kind === "preview" || item.kind === "verify"
      ? "pending"
      : item.evidence
        ? evidenceStatus(item.evidence, prepared.published)
        : deferredNow(item)
          ? "deferred"
          : statusOf(memory.get(item.id), item.kind === "setup" ? 2 : max));
  const order = runOrder(prepared, memory);
  const blocker = failingCheck(prepared, memory);
  const blockerExhausted =
    blocker !== undefined &&
    statusOf(
      memory.get(blocker),
      prepared.required.find((item) => item.id === blocker)?.kind === "setup" ? 2 : max,
    ) === "exhausted";
  const waiting = (item: Listed) =>
    blocker !== undefined &&
    item.id !== blocker &&
    (item.kind === "command" || item.kind === "setup") &&
    holdsTurn(prepared, item) &&
    ["missing", "stale"].includes(status(item));
  const required = prepared.required.map((item) => {
    const state = memory.get(item.id);
    const pass = retained?.get(item.id);
    const failures = state?.failures ?? 0;
    const reviewCap =
      item.kind === "review" ? prepared.policy.retry?.maxFailedReviewAttempts : undefined;
    const later = laterChecks(prepared, item);
    return {
      id: item.id,
      kind: item.kind,
      hint: item.hint,
      matched_paths: item.matched,
      status: blockerExhausted && waiting(item) ? "deferred" : status(item),
      failed_attempts: failures,
      remaining_attempts:
        reviewCap !== undefined || max === null
          ? null
          : Math.max(0, (item.kind === "setup" ? 2 : max) - failures),
      ...(reviewCap !== undefined
        ? {
            retry_limits: {
              max_failed_review_attempts: reviewCap,
              max_failed_attempts_per_key: max,
            },
          }
        : {}),
      retry_scope: scope,
      different_model: item.differentModel,
      ...(item.fast !== undefined ? { fast: item.fast } : {}),
      ...(holdsTurn(prepared, item) ? {} : { holds_turn: false }),
      ...(deferred && deferredNow(item)
        ? { note: `passed on ${deferred.head.slice(0, 12)}; Closeout reruns it at the end` }
        : {}),
      ...(item.after !== undefined ? { after: item.after } : {}),
      ...(later.length > 0
        ? { detail: `${waitingMessage(later)}; Closeout runs it after this turn` }
        : {}),
      ...(waiting(item) ? { detail: `not run: fix ${blocker} first` } : {}),
      ...(state?.result && !state.stale
        ? { result: pass ? { ...state.result, head: pass.head } : state.result }
        : {}),
    };
  });
  const pending = prepared.required
    .filter(
      (item) =>
        item.kind !== "review" &&
        item.kind !== "preview" &&
        holdsTurn(prepared, item) &&
        !prepared.skipped.has(item.id) &&
        !deferredNow(item) &&
        !(blockerExhausted && waiting(item)) &&
        (item.evidence
          ? status(item) === "missing"
          : runnable(memory.get(item.id), item.kind === "setup" ? 2 : max)),
    )
    .map((item) => item.id)
    .sort((left, right) => rank(order, left) - rank(order, right));
  const exhausted = prepared.required.filter(
    (item) =>
      holdsTurn(prepared, item) &&
      !prepared.skipped.has(item.id) &&
      statusOf(memory.get(item.id), item.kind === "setup" ? 2 : max) === "exhausted",
  );
  const blocked =
    exhausted.length === 0 || max === null
      ? null
      : `Cannot finish yet. ${exhausted
          .map((item) => {
            const failures = memory.get(item.id)?.failures ?? 0;
            return `Check ${item.id} is exhausted. Failed attempts ${failures} of ${item.kind === "setup" ? 2 : max}. Hint: ${item.hint}.`;
          })
          .join(" ")}`;
  return {
    required,
    pending,
    blocked,
    bypassed: false,
    ...(prepared.rules.length > 0 ? { rules: prepared.rules } : {}),
    ...(prepared.policyChanged ? { policy_schema: POLICY_SCHEMA_SUMMARY } : {}),
  };
}

async function runProbes(
  workspace: string,
  prepared: Extract<Prepared, { kind: "ready" }>,
  options: CloseoutSessionOptions,
): Promise<void> {
  if (prepared.rules.length === 0) return;
  const base = await comparisonBase(workspace);
  const current = await git(workspace, ["rev-parse", "HEAD"], commandEnv());
  if (base === undefined || !current.ok) return;
  const head = current.stdout.toString("utf8").trim();
  const env = commandEnv({ runtimeBinPaths: options.runtimeBinPaths, basePath: options.basePath });
  for (const listed of prepared.rules) {
    const rule = prepared.policy.rules.find((entry) => entry.id === listed.id);
    const bytes = rule && prepared.policy.probeFiles.get(rule.probe);
    if (rule === undefined || bytes === undefined || options.signal?.aborted) continue;
    const draft = await options.pullRequest?.();
    const ran = await executeProbe({
      rule,
      bytes,
      base,
      head,
      checkout: workspace,
      timeoutSeconds: PROBE_TIMEOUT_SECONDS,
      env,
      signal: options.signal,
      ...(draft ? { pullRequest: draft } : {}),
    });
    if (options.signal?.aborted) break;
    listed.result = {
      argv: ran.argv,
      head,
      probeSha256: ran.probeSha256,
      exitCode: ran.exitCode,
      timedOut: ran.timedOut,
      dirty: ran.dirty,
      headMoved: ran.headMoved,
      durationMs: ran.durationMs,
      timeoutSeconds: PROBE_TIMEOUT_SECONDS,
      stdout: ran.stdout.slice(-24_000),
      stderr: ran.stderr.slice(-24_000),
      truncated: ran.truncated || ran.stdout.length > 24_000 || ran.stderr.length > 24_000,
    };
  }
}

async function runDetachedProbe(
  workspace: string,
  { rule, bytes }: NonNullable<Listed["probe"]>,
  base: string,
  head: string,
  options: CloseoutSessionOptions,
  draft: PullRequestDraft | undefined,
): Promise<CommandOutcome> {
  const env = commandEnv({ runtimeBinPaths: options.runtimeBinPaths, basePath: options.basePath });
  const checkout = mkdtempSync(join(tmpdir(), "paws-probe-checkout-"));
  try {
    const added = await git(
      workspace,
      ["worktree", "add", "--no-checkout", "--detach", checkout, head],
      env,
    );
    if (!added.ok) throw new Error(added.stderr);
    await checkoutPatterns(checkout, [], env);
    const ran = await executeProbe({
      rule,
      bytes,
      base,
      head,
      checkout,
      timeoutSeconds: PROBE_TIMEOUT_SECONDS,
      env,
      signal: options.signal,
      pullRequest: draft,
    });
    const output = ran.stderr || ran.stdout;
    const problem = ran.headMoved
      ? "Probe moved HEAD."
      : ran.dirty
        ? "Probe left the checkout dirty."
        : "";
    return {
      ...ran,
      code: ran.exitCode === 0 && problem ? 1 : (ran.exitCode ?? 1),
      cancelled: options.signal?.aborted === true,
      output: problem || output.slice(-6000),
      full: [ran.stdout, ran.stderr, problem].filter(Boolean).join("\n"),
    };
  } catch (error) {
    journalCaught(error, "session.runDetachedProbe", rule.id);
    const message = error instanceof Error ? error.message : String(error);
    const output = scrubText(message, credentialSecrets());
    return {
      ...NOT_STARTED,
      cancelled: options.signal?.aborted === true,
      output,
      full: output,
      stderr: output,
    };
  } finally {
    await git(workspace, ["worktree", "remove", "--force", checkout], env);
    rmSync(checkout, { recursive: true, force: true });
  }
}

async function listedRulecheck(
  workspace: string,
  policy: TreePolicy,
  mode: "shadow" | "enforce",
): Promise<Listed | undefined> {
  if ([...policy.setup, ...policy.items].some((item) => item.id === RULECHECK_CHECK_ID))
    return undefined;
  const env = commandEnv();
  const base = await resolveCommit(workspace, "refs/remotes/origin/main", env);
  const digest = base === null ? undefined : await localRulecheckDigest(workspace, base, env);
  if (base === null || digest === undefined) return undefined;
  return {
    id: RULECHECK_CHECK_ID,
    kind: "rule",
    hint: "Rulecheck with main's rules on the committed head.",
    differentModel: false,
    matched: [],
    timeoutSeconds: 600,
    rulecheck: { base, digest, mode },
  };
}

async function runRulecheckCheck(
  workspace: string,
  { base, mode }: NonNullable<Listed["rulecheck"]>,
  head: string,
  options: CloseoutSessionOptions,
): Promise<CommandOutcome> {
  const env = commandEnv({ runtimeBinPaths: options.runtimeBinPaths, basePath: options.basePath });
  const result = await runRulecheck({
    repo: workspace,
    base,
    head,
    env: withRulecheckFallback(env, options.rulecheckFallbackPath),
    mode,
    signal: options.signal,
  });
  if (result === undefined) {
    const reason =
      head === base ? "Head is the base; nothing to check" : "Main has no Rulecheck rules.";
    const output = options.signal?.aborted ? "" : reason;
    return { ...NOT_STARTED, cancelled: options.signal?.aborted === true, output, full: output };
  }
  const output = [
    result.outcome === "unjudged"
      ? `Rulecheck couldn't judge this head (${result.reason}).`
      : undefined,
    ...result.findings.map(
      (finding) =>
        `${finding.path}:${finding.line}:${finding.column} ${finding.ruleId}: ${finding.remediation}`,
    ),
    result.findingsOmitted ? `${result.findingsOmitted} more findings.` : undefined,
  ]
    .filter(Boolean)
    .join("\n");
  return {
    code: rulecheckPasses(result, mode) ? 0 : 1,
    timedOut: false,
    cancelled: false,
    output,
    full: [output, result.stderrTail].filter(Boolean).join("\n"),
    stdout: JSON.stringify(result),
    stderr: result.stderrTail,
    truncated: false,
  };
}

function ruleBroke(result: SessionRuleResult): boolean {
  return !result.timedOut && result.exitCode !== null && result.exitCode !== 0;
}

const MATCHED_PATHS_KEPT = [20, 5, 0];
const FAILED_TESTS_KEPT = 20;
const REPORT_BYTES = 60_000;

type ReportEntry = {
  matched_paths?: string[];
  matched_paths_omitted?: number;
  result?: SessionCommandResult | SessionRuleResult;
};

function boundedReport(listing: Record<string, unknown>): string {
  let text = JSON.stringify(listing);
  if (Buffer.byteLength(text) <= REPORT_BYTES) return text;
  const report = JSON.parse(text) as Record<string, unknown>;
  const entries = [
    ...((report.required ?? []) as ReportEntry[]),
    ...((report.rules ?? []) as ReportEntry[]),
  ];
  const fits = () => Buffer.byteLength((text = JSON.stringify(report))) <= REPORT_BYTES;
  const keepPaths = (kept: number) => {
    for (const entry of entries) {
      const paths = entry.matched_paths;
      if (!paths || paths.length <= kept) continue;
      entry.matched_paths_omitted = (entry.matched_paths_omitted ?? 0) + paths.length - kept;
      entry.matched_paths = paths.slice(0, kept);
    }
  };
  keepPaths(MATCHED_PATHS_KEPT[0]!);
  while (!fits()) {
    const streams = entries.flatMap(({ result }) =>
      result ? (["stdout", "stderr"] as const).map((key) => ({ result, key })) : [],
    );
    streams.sort((a, b) => b.result[b.key].length - a.result[a.key].length);
    const largest = streams[0];
    if (!largest || largest.result[largest.key].length === 0) break;
    largest.result[largest.key] = largest.result[largest.key].slice(
      Math.ceil(largest.result[largest.key].length / 2),
    );
    largest.result.truncated = true;
  }
  const cuts = [
    () => {
      for (const { result } of (report.required ?? []) as { result?: SessionCommandResult }[])
        delete result?.testSelection?.targets;
    },
    ...MATCHED_PATHS_KEPT.slice(1).map((kept) => () => keepPaths(kept)),
    () => {
      for (const { result } of (report.required ?? []) as { result?: SessionCommandResult }[])
        if (result?.failedTests)
          result.failedTests = result.failedTests.slice(0, FAILED_TESTS_KEPT);
    },
  ];
  for (const cut of cuts) {
    if (fits()) return text;
    cut();
  }
  if (fits()) return text;
  throw new Error(
    `Closeout report too large (${Buffer.byteLength(text)} bytes; largest: ${largestFields(report).join(", ")})`,
  );
}

function largestFields(report: Record<string, unknown>): string[] {
  const sizes = new Map<string, number>();
  const visit = (value: unknown, path: string) => {
    if (Array.isArray(value) && value.some((item) => item && typeof item === "object")) {
      for (const item of value) visit(item, path);
      return;
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const [key, child] of Object.entries(value)) visit(child, path ? `${path}.${key}` : key);
      return;
    }
    sizes.set(path, (sizes.get(path) ?? 0) + Buffer.byteLength(JSON.stringify(value) ?? ""));
  };
  visit(report, "");
  return [...sizes]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([path]) => path);
}

function statusOf(state: ItemMemory | undefined, max: number | null): string {
  const failures = state?.failures ?? 0;
  if (max !== null && failures >= max) return "exhausted";
  if (state?.passed) return "passed";
  if (state?.stale) return "stale";
  if (failures > 0) return "failed";
  return "missing";
}

/* Why: `pending` means the files are published and a visual review in Paws comes after this turn,
 * so the check does not hold the agent back. The session has no approvals; Paws Closeout judges
 * them.
 */
function evidenceStatus(item: ResolvedEvidence, published: readonly PublishedEvidence[]): string {
  if (countEvidence(item, published) < item.minimum) return "missing";
  return item.approval === "human" ? "pending" : "passed";
}

function runnable(state: ItemMemory | undefined, max: number | null): boolean {
  const status = statusOf(state, max);
  return status !== "passed" && status !== "exhausted";
}

type Outcome = { ok: boolean; text: string; failed?: boolean };

type Once = (id: string, work: () => Promise<Outcome>) => Promise<Outcome>;

type FailedOn = Map<string, { fingerprint: string; text: string }>;

type Halt = {
  controller: AbortController;
  finished: number;
  last: Map<string, { at: number; result: { ok: boolean; text: string } }>;
};

function commandsPassed(
  prepared: Extract<Prepared, { kind: "ready" }>,
  memory: Map<string, ItemMemory>,
): boolean {
  return prepared.required
    .filter((item) => item.kind === "setup" || item.kind === "command")
    .every(
      (item) =>
        prepared.skipped.has(item.id) ||
        memory.get(item.id)?.passed === true ||
        isDeferred(prepared, memory, item) ||
        laterChecks(prepared, item).length > 0,
    );
}

function holdsTurn(prepared: Extract<Prepared, { kind: "ready" }>, item: Listed): boolean {
  if (item.kind === "verify") return false;
  if (item.kind === "command" && laterChecks(prepared, item).length > 0) return false;
  if (prepared.policy.review_first === undefined) return true;
  return (
    item.kind === "setup" ||
    (item.kind === "command" && earlyCommands(prepared.policy.items).has(item.id))
  );
}

function checksBefore(prepared: Extract<Prepared, { kind: "ready" }>, item: Listed): Listed[] {
  const before = prerequisites(prepared.policy.items).get(item.id);
  if (before === undefined || before.size === 0) return [];
  const listed = prepared.required.filter(
    (entry) => before.has(entry.id) && !prepared.skipped.has(entry.id),
  );
  return afterOrder(prepared.policy.items, (entry) => entry).flatMap(
    (entry) => listed.find(({ id }) => id === entry.id) ?? [],
  );
}

/* Why: Only Closeout runs plugin checks, reviews and visual reviews, so a command after one can't pass during the turn. */
function laterChecks(prepared: Extract<Prepared, { kind: "ready" }>, item: Listed): string[] {
  if (item.kind !== "command") return [];
  return checksBefore(prepared, item)
    .filter((entry) => entry.kind !== "command")
    .map((entry) => entry.id);
}

function commandPhases(
  prepared: Extract<Prepared, { kind: "ready" }>,
  memory: Map<string, ItemMemory>,
): Listed[][] {
  const max = maxAttempts(prepared.policy);
  const commands = prepared.required.filter(
    (item) =>
      item.kind === "command" &&
      item.exec &&
      holdsTurn(prepared, item) &&
      !prepared.skipped.has(item.id) &&
      !isDeferred(prepared, memory, item),
  );
  const timeout = (item: Listed) => item.timeoutSeconds ?? 30;
  const longest = Math.max(...commands.map(timeout));
  const failed = commands.filter((item) => {
    const status = statusOf(memory.get(item.id), max);
    return (
      status === "failed" ||
      status === "exhausted" ||
      (prepared.deferred?.failed.has(item.id) === true && status !== "passed")
    );
  });
  const rest = commands.filter((item) => !failed.includes(item));
  const slow = commands.some((item) => timeout(item) < longest)
    ? rest.filter((item) => timeout(item) === longest)
    : [];
  const phases = [failed, rest.filter((item) => !slow.includes(item)), slow];
  const layers = new Map<string, number>();
  for (const { item, phase } of afterOrder(
    phases.flatMap((entries, index) => entries.map((entry) => ({ item: entry, phase: index }))),
    (entry) => ({
      id: entry.item.id,
      after: checksBefore(prepared, entry.item).map(({ id }) => id),
    }),
  )) {
    const earlier = checksBefore(prepared, item).map(({ id }) => layers.get(id) ?? -1);
    layers.set(item.id, Math.max(phase * (commands.length + 1), ...earlier.map((at) => at + 1)));
  }
  return [...new Set(layers.values())]
    .sort((left, right) => left - right)
    .map((layer) => phases.flat().filter((item) => layers.get(item.id) === layer));
}

function runOrder(
  prepared: Extract<Prepared, { kind: "ready" }>,
  memory: Map<string, ItemMemory>,
): string[] {
  return [
    ...prepared.required.filter((item) => item.kind === "rule" || item.kind === "setup"),
    ...commandPhases(prepared, memory).flat(),
  ].map((item) => item.id);
}

function rank(order: readonly string[], id: string): number {
  const index = order.indexOf(id);
  return index === -1 ? order.length : index;
}

function failingCheck(
  prepared: Extract<Prepared, { kind: "ready" }>,
  memory: Map<string, ItemMemory>,
): string | undefined {
  const max = maxAttempts(prepared.policy);
  return runOrder(prepared, memory).find((id) => {
    const item = prepared.required.find((entry) => entry.id === id);
    if (item?.kind === "rule") return false;
    const status = statusOf(memory.get(id), item?.kind === "setup" ? 2 : max);
    return status === "failed" || status === "exhausted";
  });
}

function isDeferred(
  prepared: Extract<Prepared, { kind: "ready" }>,
  memory: Map<string, ItemMemory>,
  item: Listed,
): boolean {
  if (!prepared.deferred?.ids.has(item.id)) return false;
  const now = statusOf(memory.get(item.id), maxAttempts(prepared.policy));
  return now === "missing" || now === "stale";
}

async function runId(
  workspace: string,
  prepared: Extract<Prepared, { kind: "ready" }>,
  memory: Map<string, ItemMemory>,
  id: string,
  options: CloseoutSessionOptions,
  once: Once,
  {
    halt,
    since,
    keepGoing,
    failedOn,
    fingerprint,
    busy,
  }: {
    halt: Halt;
    since: number;
    keepGoing: boolean;
    failedOn: FailedOn;
    fingerprint: string;
    busy: (id: string) => boolean;
  },
): Promise<string> {
  const { policy, required } = prepared;
  const item = required.find((entry) => entry.id === id);
  if (!item && policy.rules.some((rule) => rule.id === id)) {
    return options.probeChecks
      ? `Run this probe with id ${probeCheckId(id)}.`
      : `Rule ${id} is not a check this session runs. Paws runs its probe from the Closeout policy after this turn.`;
  }
  const known =
    [...policy.setup, ...policy.items].some((entry) => entry.id === id) ||
    (options.probeChecks && policy.rules.some((rule) => probeCheckId(rule.id) === id)) ||
    item !== undefined;
  if (!known) return `No closeout check ${id}. Call list_checks.`;
  if (item === undefined) return `Check ${id} is not required for the current changes.`;
  if (item.kind === "review") {
    return `Review ${id} requires a different model. An independent reviewer runs it after this turn.`;
  }
  if (item.kind === "verify") return item.hint;
  if (item.kind === "preview") return `${id} runs nothing. ${item.hint}`;
  if (item.evidence) {
    const found = countEvidence(item.evidence, prepared.published);
    if (found >= item.evidence.minimum && item.evidence.approval === "human") {
      return `${id} has ${found} published. ${VISUAL_REVIEW_HINT}`;
    }
    if (found >= item.evidence.minimum) return `${id} passed. ${found} published.`;
    return `${id} runs nothing. It needs ${item.evidence.minimum - found} more of: ${item.evidence.media.join(", ")}. ${evidenceRequest(item.evidence)}`;
  }
  const max = policy.retry?.maxFailedAttemptsPerItem ?? 3;
  if (statusOf(memory.get(item.id), item.kind === "setup" ? 2 : max) === "exhausted") {
    return `Check ${id} is exhausted. Stop retrying and report the blocker.`;
  }
  const digest = policy.digest;
  const tracked = (step: Listed, limit: number | null, stop?: Halt) =>
    once(step.id, async () => {
      const result = await execute(workspace, step, memory, options, limit, digest, stop);
      if (result.ok) failedOn.delete(step.id);
      else if (result.failed) failedOn.set(step.id, { fingerprint, text: result.text });
      return result;
    });
  const blocker = (step: Listed) => {
    const failure = failedOn.get(step.id);
    return failure?.fingerprint === fingerprint && !busy(step.id) ? failure.text : undefined;
  };
  if (item.probe || item.rulecheck) return (await tracked(item, max)).text;
  if (item.kind === "command" || item.kind === "setup") {
    const before = item.kind === "setup" ? required.indexOf(item) : required.length;
    for (const step of required.slice(0, before)) {
      if (step.kind !== "setup" || prepared.skipped.has(step.id)) continue;
      if (memory.get(step.id)?.passed) continue;
      if (statusOf(memory.get(step.id), 2) === "exhausted") {
        return `Check ${step.id} is exhausted. Stop retrying and report the blocker.`;
      }
      const earlier = blocker(step);
      if (earlier !== undefined) return `${id} not run: fix ${step.id} first.\n${earlier}`;
      const setup = await tracked(step, 2);
      if (!setup.ok) return setup.text;
    }
  }
  const command = async (step: Listed, prerequisite = false) => {
    const failure = prerequisite ? blocker(step) : undefined;
    if (failure !== undefined) return { ok: false, text: failure };
    const recent = halt.last.get(step.id);
    if (recent !== undefined && recent.at > since) return recent.result;
    const result = await tracked(step, max, keepGoing ? undefined : halt);
    halt.last.set(step.id, { at: ++halt.finished, result });
    return result;
  };
  if (item.kind === "command") {
    const ordered = !keepGoing && holdsTurn(prepared, item);
    for (const phase of ordered ? commandPhases(prepared, memory) : []) {
      if (phase.includes(item)) break;
      const stuck = phase.find((step) => statusOf(memory.get(step.id), max) === "exhausted");
      if (stuck)
        return `${id} not run: fix ${stuck.id} first. Check ${stuck.id} is exhausted. Stop retrying and report the blocker.`;
      const results = await Promise.all(
        phase
          .filter((step) => runnable(memory.get(step.id), max))
          .map(async (step) => ({ step, result: await command(step, true) })),
      );
      const failed =
        results.find(
          ({ step, result }) =>
            !result.ok && ["failed", "exhausted"].includes(statusOf(memory.get(step.id), max)),
        ) ?? results.find(({ result }) => !result.ok);
      if (failed) return `${id} not run: fix ${failed.step.id} first.\n${failed.result.text}`;
    }
    const later = laterChecks(prepared, item);
    // Why: Closeout's own run gets a command only once the plugin checks and reviews before it passed.
    if (later.length > 0 && !keepGoing)
      return `${id} not run: ${waitingMessage(later)}. Closeout runs it after this turn.`;
    for (const step of checksBefore(prepared, item)) {
      if (step.kind !== "command") continue;
      if (isDeferred(prepared, memory, step) || memory.get(step.id)?.passed) continue;
      if (statusOf(memory.get(step.id), max) === "exhausted")
        return `${id} not run: fix ${step.id} first. Check ${step.id} is exhausted. Stop retrying and report the blocker.`;
      const result = await command(step, true);
      if (!result.ok) return `${id} not run: fix ${step.id} first.\n${result.text}`;
    }
    return (await command(item)).text;
  }
  return (await tracked(item, 2)).text;
}

async function execute(
  workspace: string,
  item: Listed,
  memory: Map<string, ItemMemory>,
  options: CloseoutSessionOptions,
  max: number | null,
  policyDigest: string,
  halt?: Halt,
): Promise<Outcome> {
  const stop = halt?.controller.signal;
  const gitEnv = commandEnv();
  const head = await readHead(workspace, gitEnv);
  const base = await comparisonBase(workspace);
  const probe = item.probe;
  const checked = item.rulecheck;
  const argv = probe && base && head ? probeArgv(probe.rule, base, head) : (item.exec ?? []);
  if (probe && (!base || !head))
    return { ok: false, text: "The probe base or head is unavailable." };
  if (checked && !head) return { ok: false, text: "The Rulecheck head is unavailable." };
  if (checked && head === checked.base) {
    const skipped = await runRulecheckCheck(workspace, checked, head, options);
    return { ok: true, text: skipped.output };
  }
  try {
    if (!checked) options.allowCommand?.(argv);
  } catch (error) {
    journalCaught(error, "session.execute.allowCommand", item?.id);
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, text: message };
  }
  const cleanBefore = await clean(workspace);
  const covered = await coveredOf(workspace, item, policyDigest);
  const progress = {
    head: head ?? "",
    id: item.id,
    kind: item.kind,
    command: checked?.digest ?? probe?.rule.probeSha256 ?? argv.join(" "),
    attempt: (memory.get(item.id)?.failures ?? 0) + 1,
    maxAttempts: max,
  };
  const signals = [options.signal, stop].filter((signal) => signal !== undefined);
  const signal = AbortSignal.any(signals);
  const run = (onProgress: CloseoutSessionOptions["onProgress"]) =>
    executePrepared({
      workspace,
      item,
      memory,
      options: { ...options, onProgress },
      policyDigest,
      halt,
      signal,
      stop,
      gitEnv,
      head,
      base,
      probe,
      checked,
      argv,
      cleanBefore,
      covered,
      progress,
    });
  if (item.resources && options.withTestPermit)
    return options.withTestPermit(progress, item.resources, signal, run);
  return run(options.onProgress);
}

async function executePrepared({
  workspace,
  item,
  memory,
  options,
  policyDigest,
  halt,
  signal,
  stop,
  gitEnv,
  head,
  base,
  probe,
  checked,
  argv,
  cleanBefore,
  covered,
  progress,
}: {
  workspace: string;
  item: Listed;
  memory: Map<string, ItemMemory>;
  options: CloseoutSessionOptions;
  policyDigest: string;
  halt: Halt | undefined;
  signal: AbortSignal;
  stop: AbortSignal | undefined;
  gitEnv: ReturnType<typeof commandEnv>;
  head: string | null;
  base: string | undefined;
  probe: Listed["probe"];
  checked: Listed["rulecheck"];
  argv: string[];
  cleanBefore: boolean;
  covered: ItemMemory["covered"];
  progress: CloseoutAttempt;
}): Promise<Outcome> {
  const { maxAttempts: max } = progress;
  notify(options, { type: "started", ...progress });
  const started = Date.now();
  const liveOutput =
    item.kind === "command" && options.onProgress
      ? trackCommandOutput((output) => notify(options, { type: "output", ...progress, ...output }))
      : undefined;
  const timeoutSeconds = item.timeoutSeconds ?? 30;
  const draft = await options.pullRequest?.();
  const spawnIn = (cwd: string, args: readonly string[], seconds: number) =>
    withPullRequestDraft({ ...options.checkEnv }, draft, (env) =>
      runCommand(cwd, args, seconds, signal, {
        runtimeBinPaths: options.runtimeBinPaths,
        basePath: options.basePath,
        bail: item.kind === "command",
        env,
        liveOutput,
      }),
    );
  const testBase =
    (options.focus?.since !== undefined && options.focus.policyDigest === policyDigest
      ? options.focus.head
      : base) ?? "";
  const testRetryKey = createHash("sha256")
    .update(JSON.stringify([head, testBase, policyDigest, pullRequestDraftKey(draft)]))
    .digest("hex");
  const resumed = memory.has(item.id) ? undefined : options.testRetries;
  const prior = memory.get(item.id);
  const files = failedTestFiles(prior?.result?.failedTests ?? []);
  const retry = !cleanBefore
    ? undefined
    : prior?.result?.testRetryKey === testRetryKey && files
      ? { attempt: progress.attempt - 1, files }
      : resumed?.find((entry) => entry.id === item.id && entry.key === testRetryKey);
  const missing = missingDir(workspace, item.dir, progress.head);
  const ranProbe =
    probe && base && head
      ? await runDetachedProbe(workspace, probe, base, head, options, draft)
      : undefined;
  const ranRulecheck =
    checked && head ? await runRulecheckCheck(workspace, checked, head, options) : undefined;
  const tests =
    item.select !== undefined && head !== null && missing === undefined
      ? await runTestCheck({
          item: {
            ...item,
            kind: "command",
            gate: "beforePR",
            exec: argv,
            timeoutSeconds,
            select: item.select,
          },
          cwd: workspace,
          head,
          base: testBase,
          retry,
          env: commandEnv({ runtimeBinPaths: options.runtimeBinPaths, basePath: options.basePath }),
          execute: (invocation, seconds) => spawnIn(invocation.cwd, invocation.argv, seconds),
        })
      : undefined;
  const result =
    ranProbe ??
    ranRulecheck ??
    tests?.results.at(-1) ??
    (tests !== undefined
      ? { ...NOT_STARTED, timedOut: tests.problem === undefined }
      : missing !== undefined
        ? { ...NOT_STARTED, output: missing, full: missing }
        : await spawnIn(
            item.dir === undefined ? workspace : join(workspace, item.dir),
            argv,
            timeoutSeconds,
          ));
  const code = tests && !tests.ok && result.code === 0 ? 1 : result.code;
  const failedTests = scrubFailures(tests?.failures ?? [], (text) =>
    scrubText(text, credentialSecrets()),
  );
  const refused = tests?.problem ?? missing;
  const reported: FailedTest[] = refused
    ? [{ message: refused, kind: "error" }, ...failedTests]
    : failedTests;
  const after = await readHead(workspace, gitEnv);
  const cleanAfter = await clean(workspace);
  if (result.cancelled) {
    notify(options, {
      type: "finished",
      ...progress,
      state: "cancelled",
      exitCode: null,
      timedOut: false,
      durationMs: Math.max(1, Date.now() - started),
      stdout: "",
      stderr: "",
      truncated: false,
    });
    if (stop?.aborted && !options.signal?.aborted)
      return { ok: false, text: `${item.id} not run: fix ${String(stop.reason)} first.` };
    return { ok: false, text: `${item.id} was cancelled.` };
  }
  const state = memory.get(item.id) ?? {
    failures: 0,
    passed: false,
    stale: false,
    kind: item.kind,
  };
  state.result = {
    argv: [...argv],
    head: head === after ? (head ?? "") : "",
    exitCode: code,
    timedOut: result.timedOut,
    durationMs: Math.max(1, Date.now() - started),
    timeoutSeconds,
    stdout: scrubText(result.stdout, credentialSecrets()),
    stderr: scrubText(result.stderr, credentialSecrets()),
    truncated: result.truncated,
    ...(reported.length > 0 ? { failedTests: reported } : {}),
    ...(tests
      ? {
          testSelection: storedTestSelection(tests.selection, testBase, progress.head),
        }
      : {}),
  };
  if (tests && result.code === 1 && !result.timedOut && cleanBefore && cleanAfter && head === after)
    state.result.testRetryKey = testRetryKey;
  state.kind = item.kind;
  const finished = (outcome: "passed" | "failed" | "exhausted") => {
    const stdout = lastChars(state.result!.stdout);
    const stderr = lastChars(state.result!.stderr);
    const event = {
      type: "finished" as const,
      ...progress,
      state: outcome,
      exitCode: code,
      timedOut: result.timedOut,
      durationMs: state.result!.durationMs,
      stdout: stdout.text,
      stderr: stderr.text,
      truncated: result.truncated || stdout.cut || stderr.cut,
      base: checked?.base ?? base ?? "",
      policyDigest,
      clean: cleanBefore && cleanAfter && state.result!.head !== "",
    };
    const progressEvent = tests
      ? {
          ...event,
          ...fittedTests(
            storedFailedTests(reported),
            state.result!.testSelection!,
            FINISHED_EVENT_BYTES - Buffer.byteLength(JSON.stringify(event)),
          ),
        }
      : event;
    if (outcome === "passed" && (item.kind === "setup" || item.kind === "command"))
      state.pass = progressEvent;
    else delete state.pass;
    notify(options, progressEvent);
  };
  if (code === 0 && !result.timedOut) {
    state.passed = true;
    state.stale = false;
    if (covered === undefined) delete state.covered;
    else state.covered = covered;
    memory.set(item.id, state);
    finished("passed");
    const text = [`${item.id} passed.`, tests?.note].filter(Boolean).join(" ");
    return { ok: true, text: [text, ranRulecheck?.output].filter(Boolean).join("\n") };
  }
  state.failures += 1;
  delete state.covered;
  state.passed = false;
  state.stale = false;
  memory.set(item.id, state);
  if (halt) {
    const running = halt.controller;
    halt.controller = new AbortController();
    running.abort(item.id);
  }
  finished(max !== null && state.failures >= max ? "exhausted" : "failed");
  const why = result.timedOut
    ? "timed out"
    : result.code === 0
      ? (tests?.problem ?? "the test report lists failures")
      : `exit ${result.code}`;
  const log = writeLog(workspace, item.id, scrubText(result.full, credentialSecrets()));
  const failed = `${item.id} failed (${why}).${log ? ` Full output: ${log}` : ""}`;
  const problem = result.code !== 0 ? (tests?.problem ?? "") : "";
  const parts = [failed, tests?.note, problem, failedTestsText(failedTests), result.output.trim()];
  return { ok: false, failed: true, text: parts.filter(Boolean).join("\n") };
}

async function deferredOf(
  workspace: string,
  policy: TreePolicy,
  required: readonly Listed[],
  focus: CloseoutFocus | undefined,
): Promise<Deferred> {
  if (focus === undefined || focus.policyDigest !== policy.digest) return undefined;
  let since: string[] = [];
  if (focus.scope === "changed") {
    const listed = await listChanges(workspace, focus.head);
    if (listed === undefined) return undefined;
    since = listed.paths;
  }
  const ids = required
    .filter(
      (item) =>
        (item.kind === "command" || item.kind === "setup") &&
        item.evidence === undefined &&
        focus.passed.includes(item.id) &&
        matchedPaths(item, since).length === 0,
    )
    .map((item) => item.id);
  const failed = required
    .filter((item) => item.kind === "command" && !focus.passed.includes(item.id))
    .map((item) => item.id);
  return { head: focus.head, ids: new Set(ids), failed: new Set(failed) };
}

function select(policy: TreePolicy, paths: readonly string[], probeChecks = false): Listed[] {
  const probes = probeChecks
    ? policy.rules
        .filter((rule) => matches(rule, paths))
        .flatMap((rule): Listed[] => {
          const bytes = policy.probeFiles.get(rule.probe);
          return bytes
            ? [
                {
                  id: probeCheckId(rule.id),
                  kind: "rule",
                  hint: rule.summary,
                  differentModel: false,
                  matched: matchedPaths(rule, paths),
                  timeoutSeconds: PROBE_TIMEOUT_SECONDS,
                  probe: { rule, bytes },
                },
              ]
            : [];
        })
    : [];
  if (paths.length === 0) return probes;
  const items = policy.items.filter(
    (item) =>
      item.gate === "beforePR" &&
      (item.skipped !== undefined || skipReason(item) === undefined) &&
      matches(item, paths) &&
      !("supported" in item),
  );
  const setup = policy.setup.filter((step) => step.gate === "beforePR" && matches(step, paths));
  if (items.length === 0 && setup.length === 0) return probes;
  return [
    ...probes,
    ...[...setup, ...items].map((item) => ({
      ...describeItem(item, paths),
      ...("after" in item && item.after !== undefined ? { after: item.after } : {}),
    })),
  ];
}

function selectRules(rules: readonly ResolvedRule[], paths: readonly string[]): ListedRule[] {
  if (paths.length === 0) return [];
  return rules
    .filter((rule) => matches(rule, paths))
    .map((rule) => ({
      id: rule.id,
      summary: rule.summary,
      matched_paths: matchedPaths(rule, paths),
    }));
}

function matches(item: { paths?: string[]; except?: string[] }, paths: readonly string[]): boolean {
  if (item.paths === undefined || item.paths.length === 0) return true;
  return anyPathMatches(item.paths, paths, item.except);
}

function describeItem(item: ResolvedSetup | ResolvedRequirement, paths: readonly string[]): Listed {
  const matched = matchedPaths(item, paths);
  if ("supported" in item) {
    return {
      id: item.id,
      kind: item.kind,
      hint: item.id,
      differentModel: false,
      ...(item.paths !== undefined ? { paths: item.paths } : {}),
      ...(item.except !== undefined ? { except: item.except } : {}),
      matched,
    };
  }
  if (item.kind === "evidence") {
    return {
      id: item.id,
      kind: item.kind,
      hint: evidenceRequest(item),
      differentModel: false,
      ...(item.paths !== undefined ? { paths: item.paths } : {}),
      matched,
      evidence: item,
    };
  }
  if (item.kind === "verify") {
    return {
      id: item.id,
      kind: item.kind,
      hint: `Closeout runs ${item.stageId} after this turn.`,
      differentModel: false,
      matched,
      ...(item.paths !== undefined ? { paths: item.paths } : {}),
      ...(item.except !== undefined ? { except: item.except } : {}),
    };
  }
  if (item.kind === "preview") {
    return {
      id: item.id,
      kind: item.kind,
      hint: previewRequest(item),
      differentModel: false,
      ...(item.paths !== undefined ? { paths: item.paths } : {}),
      matched,
    };
  }
  if (item.kind === "review") {
    return {
      id: item.id,
      kind: item.kind,
      hint: `Review using ${item.skill}`,
      differentModel: item.independence.differentModel,
      ...(item.paths !== undefined ? { paths: item.paths } : {}),
      matched,
    };
  }
  return {
    id: item.id,
    kind: item.kind,
    hint: `Run ${item.exec.join(" ")}`,
    exec: item.exec,
    timeoutSeconds: item.timeoutSeconds,
    ...("resources" in item && item.resources !== undefined ? { resources: item.resources } : {}),
    ...("select" in item && item.select !== undefined ? { select: item.select } : {}),
    ...("dir" in item && item.dir !== undefined ? { dir: item.dir } : {}),
    ...(item.kind === "command" ? { fast: item.fast === true } : {}),
    differentModel: false,
    ...(item.paths !== undefined ? { paths: item.paths } : {}),
    ...(item.except !== undefined ? { except: item.except } : {}),
    matched,
  };
}

function matchedPaths(
  item: Pick<ResolvedItem, "paths" | "except">,
  paths: readonly string[],
): string[] {
  const patterns = item.paths;
  const matched =
    patterns === undefined || patterns.length === 0
      ? paths
      : paths.filter((path) => patterns.some((pattern) => pathsMatch(pattern, path)));
  return [...matched]
    .filter((path) => !item.except?.some((pattern) => pathsMatch(pattern, path)))
    .sort();
}

async function changedPaths(
  workspace: string,
  needed: boolean,
): Promise<{ ok: true; paths: string[]; base: string } | { ok: false }> {
  const base = await comparisonBase(workspace);
  if (base === undefined) return { ok: false };
  const listed = await listChanges(workspace, base);
  if (listed === undefined) return needed ? { ok: false } : { ok: true, paths: ["."], base };
  return { ...listed, base };
}

async function profiled(workspace: string, route: CloseoutRoute | undefined, policy: TreePolicy) {
  const unknown = { paths: undefined, lines: undefined, baseHighRiskGlobs: undefined };
  if (!route || !(await clean(workspace))) return applyProfile(policy, route, unknown);
  const base = await comparisonBase(workspace);
  if (base === undefined) return applyProfile(policy, route, unknown);
  const env = commandEnv();
  const listed = await listChanges(workspace, base);
  return applyProfile(policy, route, {
    paths: listed?.paths,
    lines: await changedLines(workspace, base, "HEAD", env),
    baseHighRiskGlobs: await highRiskGlobsAt(workspace, base, env),
  });
}

async function comparisonBase(workspace: string): Promise<string | undefined> {
  const merged = await git(workspace, ["merge-base", "HEAD", "origin/main"], commandEnv());
  if (!merged.ok) return undefined;
  const sha = merged.stdout.toString("utf8").trim();
  return sha.length > 0 ? sha : undefined;
}

async function listChanges(
  workspace: string,
  base: string,
): Promise<{ ok: true; paths: string[] } | undefined> {
  const env = commandEnv();
  const diff = await git(workspace, ["diff", "--name-only", "--no-renames", "-z", base, "--"], env);
  if (!diff.ok) return undefined;
  const untracked = await git(workspace, ["ls-files", "--others", "--exclude-standard", "-z"], env);
  if (!untracked.ok) return undefined;
  const paths = new Set<string>();
  for (const path of names(diff.stdout)) paths.add(path);
  for (const path of names(untracked.stdout)) paths.add(path);
  return { ok: true, paths: [...paths].sort() };
}

async function clean(workspace: string): Promise<boolean> {
  const status = await git(
    workspace,
    ["status", "--porcelain", "--untracked-files=normal"],
    commandEnv(),
  );
  return status.ok && status.stdout.length === 0;
}

function names(stdout: Buffer): string[] {
  return stdout
    .toString("utf8")
    .split("\0")
    .filter((path) => path.length > 0 && !path.split("/").includes(".."));
}

function fingerprintOf(workspace: string, paths: readonly string[]): string {
  const hash = createHash("sha256");
  for (const path of [...paths].sort()) {
    hash.update(path);
    hash.update("\0");
    hash.update(fileMark(workspace, path));
    hash.update("\0");
  }
  return hash.digest("hex");
}

function fileMark(workspace: string, path: string): Buffer | string {
  const absolute = join(workspace, ...path.split("/"));
  const root = join(workspace);
  if (absolute !== root && !absolute.startsWith(`${root}/`)) return "outside";
  try {
    const info = lstatSync(absolute);
    if (info.isSymbolicLink()) return "link";
    if (!info.isFile()) return "other";
    return readFileSync(absolute);
  } catch (caughtError2) {
    if ((caughtError2 as NodeJS.ErrnoException).code !== "ENOENT")
      journalCaught(
        caughtError2,
        "session.fileMark.lstatSync",
        null,
        "optional file may be absent",
      );
    return "missing";
  }
}

function writeLog(workspace: string, id: string, output: string): string | undefined {
  const name = `${id.replace(/[^\w.-]/g, "_")}.log`;
  try {
    mkdirSync(join(workspace, LOG_DIR), { recursive: true });
    writeFileSync(join(workspace, LOG_DIR, ".gitignore"), "*\n");
    writeFileSync(join(workspace, LOG_DIR, name), output);
    return `${LOG_DIR}/${name}`;
  } catch (caughtError3) {
    journalCaught(caughtError3, "session.writeLog.mkdirSync", null);
    return undefined;
  }
}

function killCommand(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (caughtError4) {
    journalCaught(caughtError4, "session.killCommand.kill", null, "process may have exited");
    try {
      process.kill(pid, "SIGKILL");
    } catch (caughtError5) {
      journalCaught(caughtError5, "session.killCommand.kill", null, "process may have exited");
      return;
    }
  }
}

type CheckPath = {
  runtimeBinPaths?: readonly string[];
  basePath?: string;
  bail?: boolean;
  env?: Record<string, string>;
  liveOutput?: ReturnType<typeof trackCommandOutput>;
};

function withRulecheckFallback(
  env: Record<string, string>,
  fallback: string | undefined,
): Record<string, string> {
  if (!fallback) return env;
  return { ...env, PATH: [env.PATH, fallback].filter(Boolean).join(delimiter) };
}

function commandEnv({ runtimeBinPaths = [], basePath, bail, env: extra }: CheckPath = {}): Record<
  string,
  string
> {
  const env: Record<string, string> = {
    ...scrubCommandEnv(),
    GIT_CONFIG_COUNT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    ...extra,
  };
  if (basePath !== undefined) env.PATH = basePath;
  if (runtimeBinPaths.length)
    env.PATH = [...runtimeBinPaths, ...(env.PATH ? [env.PATH] : [])].join(delimiter);
  if (bail) env.PAWS_TEST_BAIL = "1";
  else delete env.PAWS_TEST_BAIL;
  return env;
}

const OUTPUT_DRAIN_MS = 1_000;

type CommandOutcome = Awaited<ReturnType<typeof spawnCommand>>;

const NOT_STARTED: CommandOutcome = {
  code: 1,
  timedOut: false,
  cancelled: false,
  output: "",
  full: "",
  stdout: "",
  stderr: "",
  truncated: false,
};

async function runCommand(
  workspace: string,
  argv: readonly string[],
  timeoutSeconds: number,
  signal?: AbortSignal,
  path?: CheckPath,
): Promise<CommandOutcome> {
  return withPrivateTemp({}, (temp) =>
    spawnCommand(workspace, argv, timeoutSeconds, signal, {
      ...path,
      env: { ...path?.env, ...temp },
    }),
  );
}

function spawnCommand(
  workspace: string,
  argv: readonly string[],
  timeoutSeconds: number,
  signal?: AbortSignal,
  path?: CheckPath,
): Promise<{
  code: number;
  timedOut: boolean;
  cancelled: boolean;
  output: string;
  full: string;
  stdout: string;
  stderr: string;
  truncated: boolean;
}> {
  if (signal?.aborted) {
    return Promise.resolve({
      code: 1,
      timedOut: false,
      cancelled: true,
      output: "",
      full: "",
      stdout: "",
      stderr: "",
      truncated: false,
    });
  }
  const command = argv[0];
  if (command === undefined || argv.some((part) => part.length === 0)) {
    return Promise.resolve({
      code: 127,
      timedOut: false,
      cancelled: false,
      output: "",
      full: "",
      stdout: "",
      stderr: "",
      truncated: false,
    });
  }
  return new Promise((resolve) => {
    const child = spawn(command, argv.slice(1), {
      cwd: workspace,
      env: commandEnv(path),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let full = "";
    let stdout = "";
    let stderr = "";
    let truncated = false;
    const take = (stream: "stdout" | "stderr", chunk: Buffer) => {
      const text = (stream === "stdout" ? stdout : stderr) + chunk.toString("utf8");
      if (text.length > 24_000) truncated = true;
      if (stream === "stdout") stdout = text.slice(-24_000);
      else stderr = text.slice(-24_000);
      output += chunk.toString("utf8");
      if (full.length < MAX_LOG_CHARS) full += chunk.toString("utf8");
      if (output.length > 12_000) output = output.slice(-6_000);
    };
    const liveStdout = path?.liveOutput?.stream();
    const liveStderr = path?.liveOutput?.stream();
    const stopOutput = path?.liveOutput?.watch();
    child.stdout.on("data", (chunk: Buffer) => {
      take("stdout", chunk);
      liveStdout?.(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      take("stderr", chunk);
      liveStderr?.(chunk);
    });
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let drain: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      cancelled = true;
      killCommand(child.pid);
    };
    const finish = (result: {
      code: number;
      timedOut: boolean;
      cancelled: boolean;
      output: string;
    }) => {
      if (settled) return;
      settled = true;
      stopOutput?.();
      clearTimeout(timer);
      clearTimeout(drain);
      signal?.removeEventListener("abort", onAbort);
      resolve({ ...result, full, stdout, stderr, truncated });
    };
    signal?.addEventListener("abort", onAbort);
    timer = setTimeout(() => {
      timedOut = true;
      killCommand(child.pid);
    }, timeoutSeconds * 1000);
    child.on("error", () =>
      finish({ code: 127, timedOut, cancelled, output: output.slice(-6_000) }),
    );
    child.on("close", (code) =>
      finish({ code: code ?? 128, timedOut, cancelled, output: output.slice(-6_000) }),
    );
    child.on("exit", (code) => {
      stopOutput?.();
      drain = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish({ code: code ?? 128, timedOut, cancelled, output: output.slice(-6_000) });
      }, OUTPUT_DRAIN_MS);
    });
    if (signal?.aborted) onAbort();
  });
}
