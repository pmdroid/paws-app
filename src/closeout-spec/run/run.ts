import { allowsParallel, runCommandBatches } from "./batches";
import { journal, journalCaught } from "../../journal";
import { createHash } from "node:crypto";
import { checkoutPatterns, exclusionPatterns } from "../../worktree-checkout";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  CandidateIdentity,
  CiResult,
  CiSource,
  CommandExec,
  CommandRecord,
  CommandRunResult,
  EvidenceRecord,
  EvidenceStore,
  Gate,
  ResolvedCommand,
  ResolvedPolicy,
  ResolvedPolicyPresent,
  ResolvedReview,
  ResolvedRule,
  ResolvedSetup,
  ReviewRecord,
  TestSelect,
  TurnPass,
  CarriedPass,
} from "../types";
import {
  BEHIND_SETUP,
  carriedMessage,
  ciMessage,
  turnMessage,
  evaluate,
  retryBlock,
  ruleRequirement,
  type RuleRequirement,
  type EvaluateRequest,
} from "../evaluate/evaluate";
import { probeCheckId } from "../rule-result";
import { afterOrder, prerequisites, waitingMessage } from "../policy/after";
import { recheckDigest } from "../policy/canonical";
import { SPEC_VERSION } from "../types";
import {
  changedPaths,
  CommandWithheldError,
  createCommandRunner,
  git,
  isSha,
  pawsHome,
  resolveCommit,
  type PawsCommandRunner,
} from "./exec";
import { credentialSecrets, scrubCommandEnv, type PullRequestDraft } from "./env";
import { withRetryLock } from "./lock";
import { evidenceAttemptKey } from "../retry";
import { skipReason } from "../evaluate/profile";
import { matchPaths } from "./paths";
import {
  createProbeRunner,
  PROBE_TIMEOUT_SECONDS,
  probeArgv,
  probeArtifactPath,
  probeSha256,
  type ProbeRunner,
} from "./probe";
import type {
  CloseoutOutputStream,
  CloseoutProgress,
  CloseoutProgressIdentity,
  CloseoutProgressStep,
  CloseoutRoundStep,
} from "./progress";
import type { CloseoutCheckCode, CloseoutStepState } from "../../core";
import { scrubText } from "./scrub";
import {
  failedTestFiles,
  failedTestsText,
  missingDir,
  runTestCheck,
  scrubFailures,
  storedFailedTests,
  storedTestSelection,
  type TestRetry,
} from "../tests";

export const PAWS_CLOSEOUT_PRODUCER = {
  name: "paws-closeout",
  version: "0.1.0",
} as const;

export type CloseoutCommandPort = Pick<PawsCommandRunner, "runLogged"> & Partial<ProbeRunner>;

export type CommandDisposition = {
  id: string;
  kind: string;
  state: "ran" | "skipped" | "exhausted";
  message: string;
  code?: CloseoutCheckCode;
};

export type CloseoutRunResult = {
  blocked?: string;
  dispositions: CommandDisposition[];
};

const REUSE_REJECTION = {
  head: "In-turn reuse rejected because the in-turn result was for another head.",
  base: "In-turn reuse rejected because the in-turn result was for another base.",
  policy: "In-turn reuse rejected because the in-turn result was for another policy.",
  command: "In-turn reuse rejected because the in-turn command differed.",
  dirty: "In-turn reuse rejected because the in-turn worktree was dirty.",
  setup_missing: "In-turn reuse rejected because matching in-turn setup evidence was missing.",
  commands_remain: "In-turn reuse rejected because a check that still runs needs this setup.",
  other: "In-turn reuse rejected because the in-turn result was ineligible.",
} as const;

export type CloseoutRunInput = {
  checkoutExclusions?: readonly string[];
  signal?: AbortSignal;
  // Security: Agent checkout. Policy commands are never started with this as `cwd`.
  repo: string;
  policy: ResolvedPolicy;
  base: string;
  head: string;
  resolved?: { base: string; head: string };
  candidate: CandidateIdentity;
  evidence: EvidenceStore;
  evidenceDir: string;
  home?: string;
  gate?: Gate;
  env?: NodeJS.ProcessEnv;
  progress?: CloseoutProgress;
  commandRunner?: CloseoutCommandPort;
  changedLineRanges?: EvaluateRequest["changedLineRanges"];
  retryBaseline?: readonly string[];
  fromCi?: readonly CiSource[];
  fromTurn?: readonly TurnPass[];
  onReuseRejected?: (check: string, reason: keyof typeof REUSE_REJECTION, detail: string) => void;
  onTurnReused?: (ids: readonly string[]) => void;
  carried?: readonly CarriedPass[];
  pullRequest?: PullRequestDraft;
  only?: readonly string[];
  deferredDetail?: string;
  deferSetup?: boolean;
  rulesDone?: boolean;
  // Why: The runner holds a command back behind a failure that Closeout may have bypassed.
  onWithheld?: (id: string) => void;
  // Why: Runs the plugin checks that come before this command, and answers which of its `after` checks have not passed.
  before?: (id: string) => Promise<readonly string[]>;
};

type Runnable = ResolvedSetup | ResolvedCommand;

let worktreeSequence = 0;

export async function runCloseoutCommands(raw: CloseoutRunInput): Promise<CloseoutRunResult> {
  const input: CloseoutRunInput = {
    ...raw,
    progress: scrubProgress(raw.progress, raw.env),
  };
  input.signal?.throwIfAborted();
  if (input.policy.source === "none") return { dispositions: [] };
  const taskError = taskRetryError(input.policy, input.candidate);
  if (taskError !== null) return { blocked: taskError, dispositions: [] };

  const env = scrubCommandEnv(input.env);
  const gate = input.gate ?? "beforePR";
  const base = input.resolved?.base ?? (await resolveRev(input.repo, input.base, env));
  const head = input.resolved?.head ?? (await resolveRev(input.repo, input.head, env));
  if (base === null || head === null) {
    return { blocked: "base or head does not resolve to a commit", dispositions: [] };
  }

  return withRetryLock(input.evidenceDir, true, async () => {
    const snapshot = await input.evidence.load();
    if (snapshot.invalid !== undefined) {
      return { blocked: snapshot.invalid.message, dispositions: [] };
    }
    const records = [...snapshot.records];
    const needed = needsChangedPaths(input.policy, gate);
    let changed: string[] | null = null;
    if (needed) {
      const diff = await changedPaths(input.repo, base, head, env);
      if (!diff.ok) return { blocked: diff.message, dispositions: [] };
      changed = diff.paths;
    }

    const evaluated = evaluate(input.policy, records, {
      base,
      head,
      gate,
      candidate: input.candidate,
      changedPaths: changed,
      changedLineRanges: input.changedLineRanges,
      ...(input.retryBaseline !== undefined ? { retryBaseline: input.retryBaseline } : {}),
    });
    if (evaluated.items.some((item) => item.kind === "review" && item.state === "exhausted")) {
      return { dispositions: [] };
    }

    const steps = input.policy.setup.filter((step) => step.gate === gate);
    const commands = input.policy.items.filter(isCommand).filter((item) => item.gate === gate);
    const reviews = input.policy.items.filter(isReview).filter((item) => item.gate === gate);
    const actions = [
      // Why: Rules first, so the probes see the pristine checkout and not files a setup step left.
      ...(input.rulesDone ? [] : classifyRules(gate, changed, input, base, head, records)),
      ...deferExcluded(
        classifyAll(steps, commands, changed, input, base, head, records),
        input,
        (id) => evaluated.items.some((item) => item.id === id && item.state === "passed"),
      ),
    ];
    input.onTurnReused?.(
      actions.flatMap((action) =>
        action.kind === "turn" && !action.rule && action.item.kind === "command"
          ? [action.item.id]
          : [],
      ),
    );
    const identity = progressIdentity(input, base, head);
    const previous = input.commandRunner
      ? undefined
      : await input.progress?.previousFailedTests?.(identity);
    const round = (await input.progress?.round?.(identity)) ?? new Map<string, CloseoutRoundStep>();
    const recorded = new Map<string, CommandRecord>();
    for (const action of actions) {
      const record = recordedInRound(input, action, round.get(action.item.id), records, identity);
      if (record) recorded.set(action.item.id, record);
    }
    const goesOn = (id: string, kind: Action["kind"] | "review") =>
      recorded.has(id) ||
      ((kind === "review" || ((kind === "run" || kind === "later") && !!input.commandRunner)) &&
        ROUND_STATES.includes(round.get(id)?.state ?? "pending"));
    await publishPlan(input.progress, identity, actions, reviews, input.deferredDetail, goesOn);
    for (const review of reviews) {
      const state = evaluated.items.find((item) => item.id === review.id)?.state;
      const pass = input.carried?.find((entry) => entry.id === review.id);
      if (pass && state !== "skipped" && state !== "passed")
        await carryReview(input, review, pass, base, head, records);
    }
    const taken: CommandDisposition[] = [];
    for (const action of actions) {
      const known = recorded.get(action.item.id);
      if (known) {
        taken.push(keptDisposition(action, known));
        continue;
      }
      if (action.kind === "turn") {
        await recordFromTurn(
          input,
          action.item,
          action.pass,
          base,
          head,
          records,
          identity,
          ordinalOf(actions, action.item.id),
          action.rule,
        );
        taken.push({
          id: action.item.id,
          kind: action.rule ? "rule" : action.item.kind,
          state: "ran",
          message: turnMessage(action.pass.at),
        });
        continue;
      }
      if (action.kind === "carried") {
        await recordCarried(
          input,
          action.item,
          action.pass,
          base,
          head,
          records,
          identity,
          ordinalOf(actions, action.item.id),
        );
        taken.push({
          id: action.item.id,
          kind: action.item.kind,
          state: "ran",
          message: carriedMessage(action.pass.head),
        });
        continue;
      }
      if (action.kind !== "ci") continue;
      await recordFromCi(
        input,
        action.item,
        action.ci,
        base,
        head,
        records,
        identity,
        ordinalOf(actions, action.item.id),
      );
      taken.push({
        id: action.item.id,
        kind: action.item.kind,
        state: "ran",
        message: ciMessage(action.ci),
      });
    }
    if (
      actions.every(
        (action) =>
          recorded.has(action.item.id) ||
          action.kind === "skip" ||
          action.kind === "ci" ||
          action.kind === "turn" ||
          action.kind === "carried" ||
          action.kind === "deferred",
      )
    ) {
      return { dispositions: [...skips(actions), ...taken] };
    }

    const tree = allocateWorktree(pawsHome(input.home));
    const added = await git(
      input.repo,
      ["worktree", "add", "--no-checkout", "--detach", tree, head],
      env,
    );
    if (!added.ok) {
      rmSync(tree, { recursive: true, force: true });
      await blockPending(
        input.progress,
        identity,
        actions,
        "could not create a worktree at the candidate commit",
      );
      return { blocked: "could not create a worktree at the candidate commit", dispositions: [] };
    }
    const runner = input.commandRunner ?? createCommandRunner({ env: input.env });
    const probes: ProbeRunner = input.commandRunner?.runProbe
      ? { runProbe: input.commandRunner.runProbe.bind(input.commandRunner) }
      : createProbeRunner({ env: input.env });
    const dispositions: CommandDisposition[] = [...taken];
    const unjudged: string[] = [];
    const broken = actions.filter(({ kind, item }) => {
      const known = kind === "run" || kind === "later" ? recorded.get(item.id) : undefined;
      return known !== undefined && executionFailed(known.exec, item.kind === "setup");
    });
    let stop = broken.some(({ item }) => item.kind === "setup");
    let failed = broken.length > 0;
    try {
      try {
        await checkoutPatterns(tree, exclusionPatterns(input.checkoutExclusions ?? []), env);
      } catch (caughtError1) {
        journalCaught(caughtError1, "run.runCloseoutCommands.checkoutPatterns", null);
        const blocked = "could not populate a worktree at the candidate commit";
        await blockPending(input.progress, identity, actions, blocked);
        return { blocked, dispositions: [] };
      }
      const earlier = prerequisites(input.policy.items);
      const ordered = afterOrder(
        [
          ...actions.filter((entry) => entry.kind !== "later"),
          ...actions.filter((entry) => entry.kind === "later"),
        ],
        ({ item }) => ({ id: item.id, after: [...(earlier.get(item.id) ?? [])] }),
      );
      const started = new Map<string, Promise<unknown>>();
      const withhold = async (
        item: Runnable,
        message: string,
        code?: CloseoutCheckCode,
      ): Promise<CommandDisposition> => {
        const skipped = {
          ...{ id: item.id, kind: item.kind, state: "skipped" as const, message },
          ...(code ? { code } : {}),
        };
        await input.progress?.step(identity, {
          ...stepUpdate(item, skipped, ordinalOf(actions, item.id), null),
          cause: "result",
        });
        return skipped;
      };
      const execute = async (action: Action): Promise<CommandDisposition | undefined> => {
        input.signal?.throwIfAborted();
        if (["ci", "turn", "carried", "deferred"].includes(action.kind)) return;
        if (action.kind === "skip") return action.disposition;
        if (recorded.has(action.item.id)) return;
        if (action.kind === "rule") {
          const ran = await runRule(
            probes,
            input,
            action.rule,
            tree,
            base,
            head,
            records,
            identity,
            ordinalOf(actions, action.item.id),
          );
          if (typeof ran === "string") unjudged.push(`rule ${action.rule.id}: ${ran}`);
          return {
            id: action.rule.id,
            kind: "rule",
            state: "ran",
            message: typeof ran === "string" ? ran : execMessage(ran, false),
          };
        }
        if (stop) return withhold(action.item, BEHIND_SETUP.message, BEHIND_SETUP.code);
        if (action.kind === "later" && failed) return withhold(action.item, "another check failed");
        if (input.before && action.item.kind === "command") {
          await Promise.allSettled(
            [...(earlier.get(action.item.id) ?? [])].map((id) => started.get(id)),
          );
          const open = await input.before(action.item.id);
          if (open.length > 0) return withhold(action.item, waitingMessage(open));
        }
        const ci = action.kind === "later" ? await action.later() : null;
        if (ci) {
          const ordinal = ordinalOf(actions, action.item.id);
          await recordFromCi(input, action.item, ci, base, head, records, identity, ordinal);
          const { id, kind } = action.item;
          return { id, kind, state: "ran", message: ciMessage(ci) };
        }
        const ran = await runOne(
          runner,
          input,
          action.item,
          tree,
          base,
          head,
          records,
          identity,
          ordinalOf(actions, action.item.id),
          previous?.get(action.item.id),
          round.get(action.item.id),
        ).catch((error: unknown) => {
          if (error instanceof CommandWithheldError) return error;
          throw error;
        });
        if (ran instanceof CommandWithheldError) {
          input.onWithheld?.(action.item.id);
          return withhold(action.item, ran.message);
        }
        let exec = ran;
        if (
          action.item.kind === "setup" &&
          executionFailed(exec, true) &&
          !retryBlock(
            action.item,
            input.policy.source === "none" ? undefined : input.policy.retry,
            input.policy.digest ?? "",
            records,
            { base, head, gate, candidate: input.candidate, retryBaseline: input.retryBaseline },
            undefined,
          )
        ) {
          exec = await runOne(
            runner,
            input,
            action.item,
            tree,
            base,
            head,
            records,
            identity,
            ordinalOf(actions, action.item.id),
          );
        }
        if (action.item.kind === "setup" && executionFailed(exec, true)) stop = true;
        if (executionFailed(exec, action.item.kind === "setup")) failed = true;
        return {
          id: action.item.id,
          kind: action.item.kind,
          state: "ran",
          message: execMessage(exec, action.item.kind === "setup"),
        };
      };
      for (const result of await runCommandBatches(
        ordered,
        (action) => action.kind === "run" && allowsParallel(action.item),
        (action) => {
          const running = execute(action);
          started.set(action.item.id, running);
          return running;
        },
      )) {
        if (result !== undefined) dispositions.push(result);
      }
    } finally {
      await git(input.repo, ["worktree", "remove", "--force", tree], env);
      rmSync(tree, { recursive: true, force: true });
    }
    // Why: A rule without a result would only read as missing, so the reason blocks instead.
    if (unjudged.length > 0) return { blocked: unjudged.join("; "), dispositions };
    return { dispositions };
  });
}

type Action =
  | { kind: "run"; item: Runnable }
  | { kind: "ci"; item: Runnable; ci: CiResult }
  | { kind: "later"; item: Runnable; later: () => Promise<CiResult | null> }
  | {
      kind: "turn";
      item: Runnable;
      pass: TurnPass;
      rule?: ResolvedRule;
    }
  | { kind: "carried"; item: Runnable; pass: CarriedPass }
  | { kind: "rule"; item: Runnable; rule: ResolvedRule }
  | { kind: "skip"; item: Runnable; disposition: CommandDisposition }
  | { kind: "deferred"; item: Runnable };

/* Why: Setup only prepares the worktree for commands. A run without one needs no setup that already
   passed at this commit, or that a later run does anyway. */
function deferExcluded(
  actions: Action[],
  input: CloseoutRunInput,
  passedSetup: (id: string) => boolean,
): Action[] {
  const only = input.only;
  if (only === undefined) return actions;
  const kept = actions.map((action): Action =>
    action.item.kind === "command" && !only.includes(action.item.id)
      ? { kind: "deferred", item: action.item }
      : action,
  );
  const commandsRun = kept.some(
    (action) =>
      action.item.kind === "command" && (action.kind === "run" || action.kind === "later"),
  );
  if (commandsRun || !kept.some((action) => action.kind === "deferred")) return kept;
  return kept.map((action) =>
    action.kind === "run" && (input.deferSetup || passedSetup(action.item.id))
      ? { kind: "deferred", item: action.item }
      : action,
  );
}

function classifyRules(
  gate: Gate,
  changed: readonly string[] | null,
  input: CloseoutRunInput,
  base: string,
  head: string,
  records: EvidenceRecord[],
): Action[] {
  if (gate !== "beforePR" || input.policy.source === "none") return [];
  const { digest, probeFiles } = input.policy;
  return (input.policy.rules ?? []).map((rule) => {
    const item = ruleStep(rule, base, head);
    const decision = classify(ruleRequirement(rule), changed, false, input, base, head, records);
    if (decision.kind === "skip")
      return { kind: "skip", item, disposition: { ...decision.disposition, kind: "rule" } };
    const id = probeCheckId(rule.id);
    const candidates = input.fromTurn?.filter((pass) => pass.id === id) ?? [];
    const bytes = probeFiles?.get(rule.probe);
    const matches = (pass: TurnPass) => reuseRejection(pass, base, head, digest, rule.probeSha256);
    if (!input.checkoutExclusions?.length && bytes && probeSha256(bytes) === rule.probeSha256) {
      const pass = candidates.find((candidate) => matches(candidate) === undefined);
      if (pass) return { kind: "turn", item, pass, rule };
    }
    const candidate = candidates[0];
    if (candidate) rejectReuse(input, id, matches(candidate) ?? "other");
    return { kind: "rule", item, rule };
  });
}

function ruleStep(rule: ResolvedRule, base: string, head: string): ResolvedCommand {
  return {
    id: rule.id,
    kind: "command",
    gate: "beforePR",
    exec: probeArgv(rule, base, head),
    timeoutSeconds: PROBE_TIMEOUT_SECONDS,
  };
}

function classifyAll(
  steps: readonly ResolvedSetup[],
  commands: readonly ResolvedCommand[],
  changed: readonly string[] | null,
  input: CloseoutRunInput,
  base: string,
  head: string,
  records: EvidenceRecord[],
): Action[] {
  const actions: Action[] = [];
  let stop = false;
  for (const item of [...steps, ...commands]) {
    const decision = classify(item, changed, stop, input, base, head, records);
    const ci =
      item.kind === "command" && item.ci !== undefined
        ? input.fromCi?.find((entry) => entry.id === item.id)
        : undefined;
    if (decision.kind === "run" && ci !== undefined && "run" in ci)
      actions.push({ kind: "ci", item, ci });
    else if (decision.kind === "run") actions.push({ kind: "run", item });
    else actions.push({ kind: "skip", item, disposition: decision.disposition });
    if (decision.stop) stop = true;
  }
  return fromCarried(fromTurn(actions, input, base, head), input).map((action): Action => {
    const ci = input.fromCi?.find((entry) => entry.id === action.item.id);
    return action.kind === "run" && action.item.kind === "command" && ci && "later" in ci
      ? { kind: "later", item: action.item, later: ci.later }
      : action;
  });
}

function fromCarried(actions: Action[], input: CloseoutRunInput): Action[] {
  if (!input.carried?.length) return actions;
  return actions.map((action): Action => {
    if (action.kind !== "run" || action.item.kind !== "command") return action;
    const pass = input.carried!.find((entry) => entry.id === action.item.id);
    return pass ? { kind: "carried", item: action.item, pass } : action;
  });
}

function fromTurn(
  actions: Action[],
  input: CloseoutRunInput,
  base: string,
  head: string,
): Action[] {
  if (!input.fromTurn?.length || input.policy.source === "none") return actions;
  const digest = input.policy.digest ?? "";
  const reasonOf = (item: Runnable, pass: TurnPass) =>
    reuseRejection(pass, base, head, digest, item.exec.join(" "));
  const passOf = (item: Runnable) =>
    input.fromTurn!.find((pass) => pass.id === item.id && reasonOf(item, pass) === undefined);
  const setups = actions.filter((action) => action.item.kind === "setup" && action.kind === "run");
  const setupMissing = setups.some((action) => passOf(action.item) === undefined);
  const reused = actions.map((action): Action => {
    const pass =
      !setupMissing && action.kind === "run" && action.item.kind !== "setup" && passOf(action.item);
    return pass ? { kind: "turn", item: action.item, pass } : action;
  });
  const commandsRemain = reused.some(
    (action) => action.kind === "run" && action.item.kind !== "setup",
  );
  const setupReason = (action: Action) => {
    if (action.kind !== "run") return "other";
    if (setupMissing) return "setup_missing";
    return commandsRemain && action.item.kind === "setup" ? "commands_remain" : "other";
  };
  return reused.map((action): Action => {
    if (action.kind === "turn" || action.kind === "skip") return action;
    const { item } = action;
    const match = passOf(item);
    if (match && action.kind === "run" && !setupMissing && !commandsRemain)
      return { kind: "turn", item, pass: match };
    const pass = match ?? input.fromTurn!.find((entry) => entry.id === item.id);
    if (!pass) return action;
    const reason = reasonOf(item, pass) ?? setupReason(action);
    rejectReuse(input, item.id, reason);
    return action;
  });
}

function reuseRejection(
  pass: TurnPass,
  base: string,
  head: string,
  digest: string,
  command: string,
): keyof typeof REUSE_REJECTION | undefined {
  if (pass.rejected) return pass.rejected;
  if (pass.head !== head) return "head";
  if (pass.base !== base) return "base";
  if (pass.policyDigest !== digest) return "policy";
  if (pass.command !== command) return "command";
}

function rejectReuse(
  input: CloseoutRunInput,
  id: string,
  reason: keyof typeof REUSE_REJECTION,
): void {
  journal(`closeout reuse rejected ${id} ${reason}`);
  input.onReuseRejected?.(id, reason, REUSE_REJECTION[reason]);
}

export function reusableProbeChecks(
  policy: Pick<ResolvedPolicyPresent, "rules" | "digest">,
  passes: readonly TurnPass[],
  base: string,
  head: string,
): string[] {
  return (policy.rules ?? [])
    .map((rule) => {
      const id = probeCheckId(rule.id);
      return passes.some(
        (pass) =>
          pass.id === id && !reuseRejection(pass, base, head, policy.digest, rule.probeSha256),
      )
        ? id
        : undefined;
    })
    .filter((id) => id !== undefined);
}

function skips(actions: readonly Action[]): CommandDisposition[] {
  const dispositions: CommandDisposition[] = [];
  for (const action of actions) {
    if (action.kind === "skip") dispositions.push(action.disposition);
  }
  return dispositions;
}

type Classified =
  | { kind: "run"; stop: false }
  | { kind: "skip"; stop: boolean; disposition: CommandDisposition };

function classify(
  item: Runnable | RuleRequirement,
  changed: readonly string[] | null,
  setupStopped: boolean,
  input: CloseoutRunInput,
  base: string,
  head: string,
  records: EvidenceRecord[],
): Classified {
  const skipped = item.kind === "command" ? skipReason(item) : undefined;
  if (skipped !== undefined || !inScope(item, changed)) {
    return {
      kind: "skip",
      stop: false,
      disposition: {
        id: item.id,
        kind: item.kind,
        state: "skipped",
        ...(skipped === undefined
          ? { message: "no changed path matches", code: "no_path_matches" }
          : { message: skipped }),
      },
    };
  }
  if (setupStopped) {
    return {
      kind: "skip",
      stop: false,
      disposition: { id: item.id, kind: item.kind, ...BEHIND_SETUP },
    };
  }
  const blocked = retryBlock(
    item,
    input.policy.source === "none" ? undefined : input.policy.retry,
    input.policy.digest ?? "",
    records,
    {
      base,
      head,
      gate: input.gate ?? "beforePR",
      candidate: input.candidate,
      ...(input.retryBaseline !== undefined ? { retryBaseline: input.retryBaseline } : {}),
    },
    undefined,
  );
  if (blocked !== undefined) {
    return {
      kind: "skip",
      stop: item.kind === "setup",
      disposition: {
        id: item.id,
        kind: item.kind,
        state: blocked.state === "exhausted" ? "exhausted" : "skipped",
        message: blocked.message,
      },
    };
  }
  return { kind: "run", stop: false };
}

async function runOne(
  runner: Pick<PawsCommandRunner, "runLogged">,
  input: CloseoutRunInput,
  item: Runnable,
  cwd: string,
  base: string,
  head: string,
  records: EvidenceRecord[],
  identity: CloseoutProgressIdentity,
  ordinal: number,
  previous?: { attempt: number; failures: ReturnType<typeof storedFailedTests> },
  reported?: CloseoutRoundStep,
): Promise<CommandExec> {
  const digest = input.policy.digest ?? "";
  const attempt = nextAttempt(records, item.id, head, digest);
  const files = failedTestFiles(previous?.failures.shown ?? []);
  const retry =
    files &&
    previous?.attempt === attempt - 1 &&
    previous.failures.shown.length === previous.failures.total &&
    records.some(
      (record) =>
        record.recordType === "command" &&
        record.itemId === item.id &&
        record.task === (identity.taskId || undefined) &&
        record.base === base &&
        record.head === head &&
        record.policyDigest === digest &&
        record.attempt === previous.attempt &&
        record.exec.exitCode === 1 &&
        !record.exec.timedOut &&
        !record.exec.headMoved &&
        !record.exec.dirty,
    )
      ? { attempt: previous.attempt, files }
      : undefined;
  const relative = artifactRelative(digest, head, item.id, attempt);
  const began = Date.now();
  const running = async (startedAt: number | null) =>
    input.progress?.step(identity, {
      ...blankStep(item, ordinal),
      cause: input.commandRunner ? "retry" : "progress",
      state: "running",
      attempt,
      startedAt,
      logPath: relative,
      evidencePath: evidenceRelative(digest, head, item.id, attempt),
    });
  if (!input.commandRunner) await running(began);
  input.signal?.throwIfAborted();
  /* Why: A runner says itself when it starts a command, and its output comes with the result. The step runs again only
   * to take that output, so a Closeout that stopped halfway through leaves none of it twice.
   */
  const outputs = outputWriter(
    input.progress,
    identity,
    item.id,
    input.commandRunner ? () => running(reported?.startedAt ?? null) : undefined,
  );
  let exec: Awaited<ReturnType<typeof runner.runLogged>>;
  const dir = item.kind === "command" ? item.dir : undefined;
  const missing = input.commandRunner ? undefined : missingDir(cwd, dir, head);
  const only = input.only;
  const deferred = only
    ? input.policy.items.filter((entry) => isCommand(entry) && !only.includes(entry.id))
    : [];
  const run = (argv: string[], timeoutSeconds: number) =>
    runner.runLogged({
      signal: input.signal,
      cwd: dir === undefined ? cwd : join(cwd, dir),
      itemId: item.id,
      argv,
      timeoutSeconds,
      logFile: join(input.evidenceDir, ...relative.split("/")),
      artifactPath: relative,
      expectedHead: head,
      onOutput: outputs.write,
      ...(input.pullRequest ? { pullRequest: input.pullRequest } : {}),
      ...(deferred.length > 0 ? { deferred: deferred.map((entry) => entry.id) } : {}),
    });
  try {
    exec = missing
      ? { ...NOT_RUN, timedOut: false, failedTests: [{ message: missing, kind: "error" }] }
      : item.kind === "command" && item.select && !input.commandRunner
        ? await runSelected({ ...item, select: item.select }, cwd, base, head, input, run, retry)
        : await run(item.exec, item.timeoutSeconds);
  } finally {
    await outputs.drained();
  }
  input.signal?.throwIfAborted();
  const task = input.candidate.task;
  const record: CommandRecord = {
    specVersion: SPEC_VERSION,
    recordType: "command",
    ...(task !== undefined && task.length > 0 ? { task } : {}),
    itemId: item.id,
    base,
    head,
    policyDigest: digest,
    attempt,
    evaluator: { name: PAWS_CLOSEOUT_PRODUCER.name, version: PAWS_CLOSEOUT_PRODUCER.version },
    producer: { name: PAWS_CLOSEOUT_PRODUCER.name, version: PAWS_CLOSEOUT_PRODUCER.version },
    exec: {
      argv: item.exec,
      exitCode: exec.exitCode,
      timedOut: exec.timedOut,
      dirty: exec.dirty,
      headMoved: exec.headMoved,
      durationMs: exec.durationMs,
      truncated: exec.truncated,
    },
    artifacts: exec.artifacts,
  };
  await input.evidence.add(record);
  records.push(record);
  const failed = executionFailed(record.exec, item.kind === "setup");
  const { startedAt, finishedAt } = input.commandRunner
    ? remoteTimes(reported, exec.durationMs)
    : { startedAt: began, finishedAt: began + exec.durationMs };
  await input.progress?.step(identity, {
    ...blankStep(item, ordinal),
    cause: "result",
    state: failed ? "failed" : "passed",
    detail: [
      execMessage(record.exec, item.kind === "setup"),
      exec.testNote ?? "",
      failedTestsText(exec.failedTests ?? []),
    ]
      .filter((part) => part.length > 0)
      .join("\n"),
    code: execCode(record.exec),
    attempt,
    startedAt,
    finishedAt,
    exitCode: record.exec.exitCode,
    timedOut: record.exec.timedOut,
    timeoutReason: record.exec.timedOut ? "command timed out" : null,
    truncated: record.exec.truncated,
    logPath: relative,
    evidencePath: evidenceRelative(digest, head, item.id, attempt),
    failedTests: exec.failedTests ? storedFailedTests(exec.failedTests) : null,
    testSelection: exec.testSelection ?? null,
  });
  return record.exec;
}

const ROUND_STATES: readonly CloseoutStepState[] = ["running", "passed", "failed"];

/* Invariant: Only a result of the round that goes on. A new round, and a check that a person asked for again, records
 * its own.
 */
function recordedInRound(
  input: CloseoutRunInput,
  action: Action,
  step: CloseoutRoundStep | undefined,
  records: readonly EvidenceRecord[],
  identity: CloseoutProgressIdentity,
): CommandRecord | undefined {
  const { item } = action;
  const { base, head, policyDigest } = identity;
  if (step?.state !== "passed" && step?.state !== "failed") return undefined;
  if (step.evidencePath !== evidenceRelative(policyDigest, head, item.id, step.attempt))
    return undefined;
  const record = records.findLast(
    (entry): entry is CommandRecord =>
      entry.recordType === "command" &&
      entry.itemId === item.id &&
      (entry.task ?? "") === identity.taskId &&
      entry.base === base &&
      entry.head === head &&
      entry.policyDigest === policyDigest,
  );
  if (!record || record.attempt !== step.attempt) return undefined;
  if (executionFailed(record.exec, item.kind === "setup") !== (step.state === "failed"))
    return undefined;
  if (input.retryBaseline?.includes(evidenceAttemptKey(record))) return undefined;
  const { turn, carried, ci } = record;
  if (action.kind === "turn") return turn?.at === action.pass.at ? record : undefined;
  if (action.kind === "carried") return carried?.head === action.pass.head ? record : undefined;
  if (action.kind === "ci")
    return ci?.run === action.ci.run && Bun.deepEquals(ci.checks, action.ci.checks)
      ? record
      : undefined;
  if (turn || carried || ci) return undefined;
  if (action.kind === "rule") return record;
  return (action.kind === "run" || action.kind === "later") && input.commandRunner
    ? record
    : undefined;
}

function keptDisposition(action: Action, { exec, ...record }: CommandRecord): CommandDisposition {
  const { item } = action;
  const rule = action.kind === "rule" || (action.kind === "turn" && action.rule !== undefined);
  return {
    id: item.id,
    kind: rule ? "rule" : item.kind,
    state: "ran",
    message: record.turn
      ? turnMessage(record.turn.at)
      : record.carried
        ? carriedMessage(record.carried.head)
        : record.ci
          ? ciMessage(record.ci)
          : execMessage(exec, item.kind === "setup"),
  };
}

/* Why: The result comes back after the command ended, so its own start and end are in what the runner reported. */
function remoteTimes(reported: CloseoutRoundStep | undefined, durationMs: number) {
  const now = Date.now();
  const began = reported?.startedAt ?? null;
  const ended = reported?.finishedAt ?? null;
  if (ended !== null) return { startedAt: began ?? ended - durationMs, finishedAt: ended };
  if (began !== null) return { startedAt: began, finishedAt: Math.min(now, began + durationMs) };
  return { startedAt: now - durationMs, finishedAt: now };
}

const NOT_RUN: CommandRunResult = {
  argv: [],
  exitCode: null,
  timedOut: true,
  dirty: false,
  headMoved: false,
  durationMs: 0,
  truncated: false,
  artifacts: [],
};

async function runSelected(
  item: ResolvedCommand & { select: TestSelect },
  cwd: string,
  base: string,
  head: string,
  input: CloseoutRunInput,
  run: (argv: string[], timeoutSeconds: number) => Promise<CommandRunResult>,
  retry: TestRetry | undefined,
): Promise<CommandRunResult> {
  const tests = await runTestCheck({
    item,
    cwd,
    base,
    head,
    env: scrubCommandEnv(input.env),
    retry,
    execute: async (invocation, seconds) => {
      const ran = await run(invocation.argv, Math.max(1, Math.floor(seconds)));
      return { ...ran, code: ran.exitCode ?? 127 };
    },
  });
  const last = tests.results.at(-1) ?? {
    ...NOT_RUN,
    exitCode: 1,
    timedOut: tests.problem === undefined,
  };
  const failed = scrubFailures(tests.failures, (text) =>
    scrubText(text, credentialSecrets(input.env)),
  );
  return {
    ...last,
    argv: item.exec,
    exitCode: tests.ok ? 0 : last.exitCode === 0 ? 1 : last.exitCode,
    failedTests: tests.problem ? [{ message: tests.problem, kind: "error" }, ...failed] : failed,
    ...(tests.note ? { testNote: tests.note } : {}),
    testSelection: storedTestSelection(tests.selection, base, head),
  };
}

async function recordFromCi(
  input: CloseoutRunInput,
  item: Runnable,
  ci: CiResult,
  base: string,
  head: string,
  records: EvidenceRecord[],
  identity: CloseoutProgressIdentity,
  ordinal: number,
): Promise<void> {
  const digest = input.policy.digest ?? "";
  const attempt = nextAttempt(records, item.id, head, digest);
  const task = input.candidate.task;
  const exitCode = ci.checks.every((check) => check.conclusion === "success") ? 0 : 1;
  const record: CommandRecord = {
    specVersion: SPEC_VERSION,
    recordType: "command",
    ...(task !== undefined && task.length > 0 ? { task } : {}),
    itemId: item.id,
    base,
    head,
    policyDigest: digest,
    attempt,
    evaluator: { name: PAWS_CLOSEOUT_PRODUCER.name, version: PAWS_CLOSEOUT_PRODUCER.version },
    producer: { name: PAWS_CLOSEOUT_PRODUCER.name, version: PAWS_CLOSEOUT_PRODUCER.version },
    exec: {
      argv: item.exec,
      exitCode,
      timedOut: false,
      dirty: false,
      headMoved: false,
      durationMs: 0,
      truncated: false,
    },
    artifacts: [],
    ci: {
      ...(ci.log ? { log: ci.log } : {}),
      run: ci.run,
      checks: ci.checks.map((check) => ({ ...check })),
    },
  };
  await input.evidence.add(record);
  records.push(record);
  const now = Date.now();
  await input.progress?.step(identity, {
    ...blankStep(item, ordinal),
    cause: "result",
    state: exitCode === 0 ? "passed" : "failed",
    detail: ciMessage(ci),
    attempt,
    startedAt: now,
    finishedAt: now,
    exitCode,
    evidencePath: evidenceRelative(digest, head, item.id, attempt),
  });
}

async function recordCarried(
  input: CloseoutRunInput,
  item: Runnable,
  pass: CarriedPass,
  base: string,
  head: string,
  records: EvidenceRecord[],
  identity: CloseoutProgressIdentity,
  ordinal: number,
): Promise<void> {
  const digest = input.policy.digest ?? "";
  const attempt = nextAttempt(records, item.id, head, digest);
  const task = input.candidate.task;
  const record: CommandRecord = {
    specVersion: SPEC_VERSION,
    recordType: "command",
    ...(task !== undefined && task.length > 0 ? { task } : {}),
    itemId: item.id,
    base,
    head,
    policyDigest: digest,
    attempt,
    evaluator: { name: PAWS_CLOSEOUT_PRODUCER.name, version: PAWS_CLOSEOUT_PRODUCER.version },
    producer: { name: PAWS_CLOSEOUT_PRODUCER.name, version: PAWS_CLOSEOUT_PRODUCER.version },
    exec: {
      argv: item.exec,
      exitCode: 0,
      timedOut: false,
      dirty: false,
      headMoved: false,
      durationMs: 0,
      truncated: false,
    },
    artifacts: [],
    carried: { head: pass.head },
  };
  await input.evidence.add(record);
  records.push(record);
  const now = Date.now();
  await input.progress?.step(identity, {
    ...blankStep(item, ordinal),
    cause: "result",
    state: "passed",
    detail: carriedMessage(pass.head),
    code: "carried",
    attempt,
    startedAt: now,
    finishedAt: now,
    exitCode: 0,
    evidencePath: evidenceRelative(digest, head, item.id, attempt),
  });
}

async function carryReview(
  input: CloseoutRunInput,
  review: ResolvedReview,
  pass: CarriedPass,
  base: string,
  head: string,
  records: EvidenceRecord[],
): Promise<void> {
  const digest = input.policy.digest ?? "";
  const source = records
    .filter(
      (record): record is ReviewRecord =>
        record.recordType === "review" &&
        record.itemId === review.id &&
        record.head === pass.head &&
        record.policyDigest === digest,
    )
    .reduce<ReviewRecord | undefined>(
      (latest, record) => (latest && latest.attempt > record.attempt ? latest : record),
      undefined,
    );
  if (!source) return;
  const record: ReviewRecord = {
    ...source,
    base,
    head,
    attempt: nextAttempt(records, review.id, head, digest),
    artifacts: [],
    carried: { head: pass.head },
  };
  await input.evidence.add(record);
  records.push(record);
}

async function recordFromTurn(
  input: CloseoutRunInput,
  item: Runnable,
  pass: TurnPass,
  base: string,
  head: string,
  records: EvidenceRecord[],
  identity: CloseoutProgressIdentity,
  ordinal: number,
  rule?: ResolvedRule,
): Promise<void> {
  const digest = input.policy.digest ?? "";
  const attempt = nextAttempt(records, item.id, head, digest);
  const relative = artifactRelative(digest, head, item.id, attempt);
  const secrets = credentialSecrets();
  const bytes = Buffer.from(
    `STDOUT\n${scrubText(pass.stdout, secrets)}\nSTDERR\n${scrubText(pass.stderr, secrets)}`,
    "utf8",
  );
  const logFile = join(input.evidenceDir, ...relative.split("/"));
  mkdirSync(dirname(logFile), { recursive: true, mode: 0o700 });
  writeFileSync(logFile, bytes, { mode: 0o600 });
  const probeArtifact = rule && storeProbe(input, rule, rule.probeSha256);
  const task = input.candidate.task;
  const record: CommandRecord = {
    specVersion: SPEC_VERSION,
    recordType: "command",
    ...(task !== undefined && task.length > 0 ? { task } : {}),
    itemId: item.id,
    base,
    head,
    policyDigest: digest,
    attempt,
    evaluator: { name: PAWS_CLOSEOUT_PRODUCER.name, version: PAWS_CLOSEOUT_PRODUCER.version },
    producer: { name: PAWS_CLOSEOUT_PRODUCER.name, version: PAWS_CLOSEOUT_PRODUCER.version },
    exec: {
      argv: item.exec,
      exitCode: 0,
      timedOut: false,
      dirty: false,
      headMoved: false,
      durationMs: Math.max(0, Math.round(pass.durationMs)),
      truncated: pass.truncated,
    },
    artifacts: [
      { path: relative, sha256: createHash("sha256").update(bytes).digest("hex") },
      ...(probeArtifact ? [probeArtifact] : []),
    ],
    turn: { at: pass.at },
  };
  await input.evidence.add(record);
  records.push(record);
  await input.progress?.step(identity, {
    ...blankStep(item, ordinal),
    cause: "result",
    state: "passed",
    detail: turnMessage(pass.at),
    code: "from_turn",
    attempt,
    startedAt: pass.at - record.exec.durationMs,
    finishedAt: pass.at,
    exitCode: 0,
    truncated: pass.truncated,
    logPath: relative,
    evidencePath: evidenceRelative(digest, head, item.id, attempt),
  });
}

async function runRule(
  probes: ProbeRunner,
  input: CloseoutRunInput,
  rule: ResolvedRule,
  checkout: string,
  base: string,
  head: string,
  records: EvidenceRecord[],
  identity: CloseoutProgressIdentity,
  ordinal: number,
): Promise<CommandExec | string> {
  const digest = input.policy.digest ?? "";
  const step = ruleStep(rule, base, head);
  const attempt = nextAttempt(records, rule.id, head, digest);
  const relative = artifactRelative(digest, head, rule.id, attempt);
  const startedAt = Date.now();
  await input.progress?.step(identity, {
    ...blankStep(step, ordinal),
    cause: "progress",
    state: "running",
    attempt,
    startedAt,
    logPath: relative,
    evidencePath: evidenceRelative(digest, head, rule.id, attempt),
  });
  const bytes =
    input.policy.source === "none" ? undefined : input.policy.probeFiles?.get(rule.probe);
  const outputs = outputWriter(input.progress, identity, rule.id);
  let ran: Awaited<ReturnType<ProbeRunner["runProbe"]>>;
  let reason =
    bytes === undefined
      ? "the policy carries no bytes for it"
      : "the probe runner returned nothing";
  try {
    ran = await probes.runProbe({
      rule,
      bytes,
      base,
      head,
      checkout,
      argv: step.exec,
      timeoutSeconds: PROBE_TIMEOUT_SECONDS,
      logFile: join(input.evidenceDir, ...relative.split("/")),
      artifactPath: relative,
      onOutput: outputs.write,
      ...(input.pullRequest ? { pullRequest: input.pullRequest } : {}),
    });
  } catch (caughtError) {
    journalCaught(caughtError, "run.runRule.runProbe", { check: rule.id });
    ran = undefined;
    reason = caughtError instanceof Error ? caughtError.message : String(caughtError);
  }
  await outputs.drained();
  if (ran === undefined) {
    const detail = scrubText(
      `probe ${rule.probe} could not run: ${reason}`,
      credentialSecrets(input.env),
    );
    await input.progress?.step(identity, {
      ...blankStep(step, ordinal),
      cause: "result",
      state: "blocked",
      detail,
      finishedAt: Date.now(),
    });
    return detail;
  }
  const probe = storeProbe(input, rule, ran.probeSha256);
  const task = input.candidate.task;
  const record: CommandRecord = {
    specVersion: SPEC_VERSION,
    recordType: "command",
    ...(task !== undefined && task.length > 0 ? { task } : {}),
    itemId: rule.id,
    base,
    head,
    policyDigest: digest,
    attempt,
    evaluator: { name: PAWS_CLOSEOUT_PRODUCER.name, version: PAWS_CLOSEOUT_PRODUCER.version },
    producer: { name: PAWS_CLOSEOUT_PRODUCER.name, version: PAWS_CLOSEOUT_PRODUCER.version },
    exec: {
      argv: ran.argv,
      exitCode: ran.exitCode,
      timedOut: ran.timedOut,
      dirty: ran.dirty,
      headMoved: ran.headMoved,
      durationMs: ran.durationMs,
      truncated: ran.truncated,
    },
    artifacts: [...ran.artifacts.slice(0, 15), probe],
  };
  await input.evidence.add(record);
  records.push(record);
  await input.progress?.step(identity, {
    ...blankStep(step, ordinal),
    cause: "result",
    state: executionFailed(record.exec, false) ? "failed" : "passed",
    detail: execMessage(record.exec, false),
    code: execCode(record.exec),
    attempt,
    startedAt,
    finishedAt: startedAt + ran.durationMs,
    exitCode: record.exec.exitCode,
    timedOut: record.exec.timedOut,
    timeoutReason: record.exec.timedOut ? "command timed out" : null,
    truncated: record.exec.truncated,
    logPath: relative,
    evidencePath: evidenceRelative(digest, head, rule.id, attempt),
  });
  return record.exec;
}

function needsChangedPaths(policy: ResolvedPolicy, gate: Gate): boolean {
  const setup = policy.setup.some((step) => step.gate === gate && hasPaths(step));
  const items = policy.items.some((item) => item.gate === gate && hasPaths(item));
  const rules =
    gate === "beforePR" && policy.source !== "none" && (policy.rules ?? []).some(hasPaths);
  return setup || items || rules;
}

function storeProbe(input: CloseoutRunInput, rule: ResolvedRule, sha256: string) {
  const path = probeArtifactPath(sha256, rule.probe);
  const bytes =
    input.policy.source === "none" ? undefined : input.policy.probeFiles?.get(rule.probe);
  if (bytes && probeSha256(bytes) === sha256) {
    const file = join(input.evidenceDir, ...path.split("/"));
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, bytes, { mode: 0o600 });
  }
  return { path, sha256 };
}

function inScope(
  item: { paths?: string[]; except?: string[] },
  changed: readonly string[] | null,
): boolean {
  if (!hasPaths(item)) return true;
  if (changed === null) return false;
  return matchPaths(item.paths ?? [], changed, item.except);
}

function hasPaths(item: { paths?: string[]; except?: string[] }): boolean {
  return item.paths !== undefined && item.paths.length > 0;
}

function isCommand(item: ResolvedPolicy["items"][number]): item is ResolvedCommand {
  return item.kind === "command" && !("supported" in item);
}

function isReview(item: ResolvedPolicy["items"][number]): item is ResolvedReview {
  return item.kind === "review" && !("supported" in item);
}

function scrubProgress(
  progress: CloseoutProgress | undefined,
  env: NodeJS.ProcessEnv | undefined,
): CloseoutProgress | undefined {
  if (progress === undefined) return undefined;
  const secrets = credentialSecrets(env);
  const text = (value: string): string => scrubText(value, secrets);
  const optional = (value: string | null): string | null => (value === null ? null : text(value));
  return {
    round: progress.round,
    previousFailedTests: progress.previousFailedTests,
    begin(identity) {
      return progress.begin(identity);
    },
    step(identity, step) {
      return progress.step(identity, {
        ...step,
        command: text(step.command),
        detail: optional(step.detail),
        timeoutReason: optional(step.timeoutReason),
        findings: optional(step.findings),
      });
    },
    output(identity, stepId, stream, chunk, truncated) {
      return progress.output(identity, stepId, stream, text(chunk), truncated);
    },
    finish(identity, decision) {
      return progress.finish(identity, decision);
    },
  };
}

function outputWriter(
  progress: CloseoutProgress | undefined,
  identity: CloseoutProgressIdentity,
  stepId: string,
  before?: () => Promise<unknown>,
) {
  let chain: Promise<unknown> = Promise.resolve();
  let first = before;
  let failure: { error: unknown } | null = null;
  return {
    write(stream: CloseoutOutputStream, text: string, truncated: boolean): void {
      if (progress === undefined) return;
      if (first) chain = chain.then(first);
      first = undefined;
      chain = chain
        .then(() => progress.output(identity, stepId, stream, text, truncated))
        .catch((error: unknown) => {
          failure ??= { error };
        });
    },
    async drained(): Promise<void> {
      await chain;
      if (failure !== null) throw failure.error;
    },
  };
}

function progressIdentity(
  input: CloseoutRunInput,
  base: string,
  head: string,
): CloseoutProgressIdentity {
  return {
    taskId: input.candidate.task ?? "",
    base,
    head,
    policyDigest: input.policy.digest ?? "",
    policyPath: input.policy.source === "none" ? null : input.policy.entryPath,
    recheckDigest: input.policy.source === "none" ? "" : recheckDigest(input.policy),
  };
}

async function publishPlan(
  progress: CloseoutProgress | undefined,
  identity: CloseoutProgressIdentity,
  actions: readonly Action[],
  reviews: readonly ResolvedReview[],
  deferredDetail: string | undefined,
  goesOn: (id: string, kind: Action["kind"] | "review") => boolean,
): Promise<void> {
  if (progress === undefined) return;
  await progress.begin(identity);
  for (const [ordinal, action] of actions.entries()) {
    if (action.kind === "deferred") {
      if (deferredDetail === undefined) continue;
      const disposition = { id: action.item.id, kind: action.item.kind, state: "skipped" as const };
      await progress.step(identity, {
        ...stepUpdate(action.item, { ...disposition, message: deferredDetail }, ordinal, null),
        cause: "round",
      });
      continue;
    }
    if (action.kind === "skip") {
      await progress.step(identity, {
        ...stepUpdate(action.item, action.disposition, ordinal, null),
        cause: "round",
      });
      continue;
    }
    if (goesOn(action.item.id, action.kind)) continue;
    await progress.step(identity, {
      ...blankStep(action.item, ordinal),
      cause: "round",
      state: "pending",
    });
  }
  for (const [index, item] of reviews.entries()) {
    if (goesOn(item.id, "review")) continue;
    await progress.step(identity, {
      ...blankStep(
        {
          id: item.id,
          kind: "review",
          exec: [],
          timeoutSeconds: 0,
        },
        actions.length + index,
      ),
      cause: "round",
      kind: "review",
      command: item.skill,
      timeoutSeconds: null,
      state: "pending",
    });
  }
}

async function blockPending(
  progress: CloseoutProgress | undefined,
  identity: CloseoutProgressIdentity,
  actions: readonly Action[],
  detail: string,
): Promise<void> {
  if (progress === undefined) return;
  for (const action of actions) {
    if (
      action.kind === "skip" ||
      action.kind === "ci" ||
      action.kind === "turn" ||
      action.kind === "carried" ||
      action.kind === "deferred"
    )
      continue;
    await progress.step(identity, {
      ...blankStep(action.item, ordinalOf(actions, action.item.id)),
      cause: "result",
      state: "blocked",
      detail,
      finishedAt: Date.now(),
    });
  }
}

function ordinalOf(actions: readonly Action[], id: string): number {
  const index = actions.findIndex((action) => action.item.id === id);
  return index < 0 ? 0 : index;
}

function stepUpdate(
  item: Runnable,
  disposition: CommandDisposition,
  ordinal: number,
  attempt: number | null,
): Omit<CloseoutProgressStep, "cause"> {
  const state = disposition.state === "exhausted" ? "exhausted" : "skipped";
  return {
    ...blankStep(item, ordinal),
    state,
    detail: disposition.message,
    code: disposition.code ?? null,
    attempt: attempt ?? 0,
    finishedAt: Date.now(),
  };
}

function blankStep(
  item: { id: string; kind: string; exec?: readonly string[]; timeoutSeconds?: number },
  ordinal: number,
): Omit<CloseoutProgressStep, "cause"> {
  const kind = item.kind === "setup" || item.kind === "review" ? item.kind : "command";
  return {
    id: item.id,
    kind,
    state: "pending",
    command: item.exec && item.exec.length > 0 ? item.exec.join(" ") : item.id,
    detail: null,
    attempt: 0,
    timeoutSeconds: item.timeoutSeconds && item.timeoutSeconds > 0 ? item.timeoutSeconds : null,
    startedAt: null,
    finishedAt: null,
    exitCode: null,
    timedOut: false,
    timeoutReason: null,
    truncated: false,
    logPath: null,
    evidencePath: null,
    findings: null,
    ordinal,
  };
}

function taskRetryError(policy: ResolvedPolicy, candidate: CandidateIdentity): string | null {
  if (policy.source === "none") return null;
  const task = candidate.task ?? "";
  if (
    policy.retry?.scope === "task" &&
    (task.trim().length === 0 || Buffer.byteLength(task) > 256)
  ) {
    return "task retry scope requires a stable task id";
  }
  if (task.length > 0 && (task.trim().length === 0 || Buffer.byteLength(task) > 256)) {
    return "task id must contain 1 to 256 bytes";
  }
  return null;
}

function executionFailed(exec: CommandExec, setup: boolean): boolean {
  if (exec.timedOut) return true;
  if (exec.exitCode === null || exec.exitCode !== 0) return true;
  if (exec.headMoved) return true;
  if (!setup && exec.dirty) return true;
  return false;
}

function execCode(exec: CommandExec): CloseoutCheckCode | null {
  if (exec.timedOut) return "timed_out";
  return exec.exitCode === null ? "not_started" : null;
}

function execMessage(exec: CommandExec, setup: boolean): string {
  if (exec.timedOut) return "command timed out";
  if (exec.exitCode === null) return "command could not start";
  if (exec.exitCode !== 0) return `command exited ${exec.exitCode}`;
  if (exec.headMoved) return "command moved HEAD";
  if (exec.dirty && !setup) return "command left the worktree dirty";
  return "exited 0";
}

function nextAttempt(
  records: readonly EvidenceRecord[],
  itemId: string,
  head: string,
  digest: string,
): number {
  let max = 0;
  for (const record of records) {
    if (record.itemId !== itemId || record.head !== head || record.policyDigest !== digest)
      continue;
    if (record.attempt > max) max = record.attempt;
  }
  return max + 1;
}

function artifactRelative(digest: string, head: string, itemId: string, attempt: number): string {
  const hex = digest.startsWith("sha256:") ? digest.slice("sha256:".length) : digest;
  return ["logs", hex, head, ...itemId.split("/"), `${attempt}.log`].join("/");
}

function evidenceRelative(digest: string, head: string, itemId: string, attempt: number): string {
  const hex = digest.startsWith("sha256:") ? digest.slice("sha256:".length) : digest;
  return ["evidence", hex, head, ...itemId.split("/"), `${attempt}.json`].join("/");
}

async function resolveRev(
  repo: string,
  rev: string,
  env: Record<string, string>,
): Promise<string | null> {
  const sha = await resolveCommit(repo, rev, env);
  if (sha === null || !isSha(sha)) return null;
  return sha;
}

function allocateWorktree(home: string): string {
  worktreeSequence += 1;
  const root = join(home, "closeout", "tmp");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return join(root, `wt-${process.pid}-${worktreeSequence}-${Date.now()}`);
}
