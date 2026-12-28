import { checkRoutedWorkspace, routedBaseEnv } from "./routed-turn";
import { AccountRedaction, accountChunks } from "./account-redaction";
import { journal, journalCaught } from "../journal";
import { appendFile, lstat, mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { Readable, Writable } from "node:stream";
import {
  PROTOCOL_VERSION,
  RequestError,
  client,
  methods,
  ndJsonStream,
  type ClientContext,
  type InitializeResponse,
  type NewSessionResponse,
  type ContentBlock,
  type PermissionOption,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type StopReason,
  type SessionNotification,
  type AnyMessage,
  type Stream,
} from "@agentclientprotocol/sdk";
import { loadSettings, type AgentProfile } from "../config";
import { loadImplementationSkills } from "./skills";
import { buildAgentPrompt, snapshotAgentInputs } from "./input-files";
import { commitCheckpoint } from "./checkpoint";
import { validateCandidateAttribution } from "./commit-policy";
import { commitIdentityEnv, policyCoauthors, commitPolicyMessage } from "../core";
import { git } from "./git";
import { assertSafeSegment, runDir } from "./paths";
import { sandboxedLaunch, writeSandboxed } from "./sandbox";
import { resolveAdapter, type AgentRole } from "./adapters";
import { startAskTeamBridge, type AskTeamBridge, type AskTeamHook } from "./ask-team";
import { installCloseoutStopHook, installCodexRunHome } from "./closeout-hook";
import { watchHookFailures } from "./workspace-hooks";
import { AUTH_REQUIRED_MESSAGE, isAuthRequired, summarizeAuth } from "./auth";
import {
  openCodeModel,
  sessionModel,
  selectSessionProfile,
  providerFor,
  standardWindowNotice,
} from "./model";
import { accountSecretValues, accountAgentEnv, minimalAgentEnv, openCodeRouteEnv } from "./env";
import { TerminalRegistry, readGuarded, writeGuarded } from "./host-tools";
import { decidePermission, decideReadOnlyPermission, type GuardContext } from "./permissions";
import { captureStderr, killTree, spawnAgent, stopChild, waitForExit } from "./process";
import {
  DEFAULT_CANCEL_GRACE_MS,
  DEFAULT_RUN_TIMEOUT_MS,
  FOLLOW_UP_INTERRUPTION,
  type AcpEventListener,
  type RunAgentOptions,
  type RunAgentResult,
} from "./types";
import type { OwnedProcess } from "./process";

const OPENCODE_REPLY_DRAIN_MS = 250;

const CLIENT_INFO = { name: "paws", version: "0.0.0" };

export async function runAgent(options: RunAgentOptions): Promise<RunAgentResult> {
  if (options.signal?.aborted) {
    return {
      role: options.role,
      stopReason: "cancelled",
      cancelled: true,
      interrupted: options.signal.reason === FOLLOW_UP_INTERRUPTION,
      timedOut: false,
      authRequired: false,
      agentExited: true,
    };
  }
  const startedAt = Date.now();
  assertSafeSegment(options.itemId, "item id");
  assertSafeSegment(options.runId, "run id");
  if (!isAbsolute(options.worktreePath)) throw new Error("worktreePath must be absolute");
  const suppliedInputs = snapshotAgentInputs(options.worktreePath, options.inputFiles);
  const info = await lstat(options.worktreePath);
  if (!info.isDirectory()) throw new Error("worktreePath is not a directory");
  const preparedInput = options.prepareInputFiles
    ? await options.prepareInputFiles({
        workspace: options.worktreePath,
        prompt: options.prompt,
        signal: options.signal ?? new AbortController().signal,
      })
    : { prompt: options.prompt, inputFiles: [] };
  options.signal?.throwIfAborted();
  const inputFiles = snapshotAgentInputs(options.worktreePath, [
    ...suppliedInputs,
    ...preparedInput.inputFiles,
  ]);

  const home = options.home ?? homedir();
  const guard: GuardContext = {
    hostAccess: options.hostAccess,
    worktree: options.worktreePath,
    home,
    pawsRoot: options.pawsRoot,
    ...(options.hostTools?.definitions.length || options.addRepository
      ? {
          definedTools: [
            ...(options.hostTools?.definitions.map((tool) => tool.name) ?? []),
            ...(options.addRepository ? ["add_repository"] : []),
          ],
        }
      : {}),
  };
  const config = loadSettings(options.pawsRoot);
  if (options.role === "implementer" && !options.prepareOnly) {
    const skills = await loadImplementationSkills({
      config,
      pawsRoot: options.pawsRoot,
      worktree: options.worktreePath,
      repository: options.repository,
      root: options.skillsRoot,
      signal: options.signal,
    });
    guard.skillRoots = skills.roots;
    if (skills.prompt) preparedInput.prompt += `\n\n${skills.prompt}`;
  }
  const profile: AgentProfile = options.profile ?? {
    agent: options.role === "reviewer" ? "codex" : "claude",
    model: null,
  };
  const { route } = options;
  const sourceEnv = options.env ?? process.env;
  if (route) {
    if (
      profile.effort ||
      !sourceEnv.HOME ||
      route.agent !== profile.agent ||
      route.model !== profile.model ||
      options.requireProviderSession ||
      (route.agent !== "opencode" &&
        (options.resume || options.workspaceHooks?.length || options.role === "reviewer"))
    )
      throw new Error("This turn can't use a provider key.");
    if (route.agent !== "opencode") checkRoutedWorkspace(route.agent, options.worktreePath);
  }
  const commitPolicy = !options.readOnly && !options.prepareOnly ? options.commitPolicy : undefined;
  const commitBase = commitPolicy
    ? (
        await git(["-C", options.worktreePath, "rev-parse", "HEAD"], {
          env: options.checkpointEnv ?? sourceEnv,
          signal: options.signal,
        })
      ).trim()
    : undefined;
  if (commitPolicy) policyCoauthors(commitPolicy);
  const attributionEnv = commitPolicy ? commitIdentityEnv(commitPolicy.bot) : {};
  if (commitPolicy) {
    const trailers = commitPolicyMessage("", commitPolicy).trim();
    preparedInput.prompt += `\n\nUse the configured App bot author and committer for every new commit. ${trailers ? `Include these exact human attribution trailers in every new commit message:\n${trailers}` : "Do not add human Co-authored-by trailers."}`;
  }
  const adapter = options.command
    ? { command: options.command, args: options.args ?? [] }
    : resolveAdapter(
        options.role,
        route || options.requireProviderSession ? {} : sourceEnv,
        undefined,
        undefined,
        profile.agent,
      );
  const graceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
  const directory = runDir(options.pawsRoot, options.runId);
  const transcript = `${directory}/acp.jsonl`;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const socketPath = `${directory}/ask-team.sock`;
  const codexNetworkAccess = options.hostAccess === true && options.readOnly !== true;
  const stopHook =
    (options.askTeam ||
      options.updatePlan ||
      options.pullRequest ||
      options.postUpdate ||
      options.reply ||
      options.publishArtifact) &&
    options.readOnly !== true
      ? await installCloseoutStopHook({
          agent: profile.agent,
          runDirectory: directory,
          ...(options.codexTurnHome ? { codexTurnHome: options.codexTurnHome } : {}),
          socketPath,
          sourceEnv,
          codexNetworkAccess,
          route,
          closeoutStopLimits: options.closeoutStopLimits,
          ...(options.workspaceHooks ? { workspaceHooks: options.workspaceHooks } : {}),
          ...(options.agentSkills && (profile.agent === "claude" || profile.agent === "codex")
            ? { skillRoot: options.agentSkills[profile.agent] }
            : {}),
          ...(options.agentSkills ? { codexSkills: options.agentSkills.codex } : {}),
        })
      : undefined;
  const codexRunHome =
    !stopHook && profile.agent === "codex"
      ? await installCodexRunHome({
          runDirectory: directory,
          ...(options.codexTurnHome ? { codexTurnHome: options.codexTurnHome } : {}),
          sourceEnv,
          codexSkills: options.agentSkills?.codex,
          codexNetworkAccess,
          route,
        })
      : undefined;
  const sessionMeta =
    profile.agent === "claude"
      ? claudeSessionMeta(stopHook?.sessionMeta, options.agentSkills?.claude, !!route)
      : stopHook?.sessionMeta;
  const baseEnv = route ? routedBaseEnv(sourceEnv) : minimalAgentEnv(sourceEnv);
  if (route?.agent === "claude") {
    baseEnv.CLAUDE_CONFIG_DIR = join(directory, "claude-home");
    await mkdir(baseEnv.CLAUDE_CONFIG_DIR, { mode: 0o700 });
  }
  const accountEnv = sourceEnv.HOME ? accountAgentEnv(profile.agent, sourceEnv.HOME, route) : {};
  const redaction = options.accountRedaction ?? new AccountRedaction();
  redaction.remember(accountSecretValues(accountEnv));
  redaction.remember(Object.values(options.agentSecretEnv ?? {}));
  const openCodeRoute =
    route?.agent === "opencode"
      ? await openCodeRouteEnv(route, accountEnv, {
          parent: options.openCodeHome ?? join(sourceEnv.HOME!, ".paws"),
          worktree: options.worktreePath,
        })
      : undefined;
  const agentEnv = {
    ...baseEnv,
    ...options.agentSecretEnv,
    ...(profile.agent === "opencode" ? openCodeRoute?.env : accountEnv),
    ...(options.openCodeHome && profile.agent === "opencode"
      ? { OPENCODE_DB: join(options.openCodeHome, ".local/share/opencode/opencode.db") }
      : {}),
    ...(options.ghConfigDir ? { GH_CONFIG_DIR: options.ghConfigDir } : {}),
    ...attributionEnv,
    ...stopHook?.env,
    ...codexRunHome,
    ...(profile.agent === "codex" ? { INITIAL_AGENT_MODE: "workspace-write" } : {}),
  };
  const dropRouteKey = async () => {
    if (!openCodeRoute) return;
    try {
      await rm(join(openCodeRoute.folder, "key"), { force: true });
      await rm(openCodeRoute.folder, { recursive: true, force: true });
    } catch (error) {
      // Why: The runner removes what is left of this folder, and the turn's result must not get lost.
      journalCaught(error, "acp.run.dropRouteKey", null);
    }
  };
  const launch = () => {
    const sandboxed = options.sandbox
      ? sandboxedLaunch({
          agent: profile.agent,
          ...(options.openCodeHome ? { openCodeHome: options.openCodeHome } : {}),
          ...(options.codexTurnHome ? { codexTurnHome: options.codexTurnHome } : {}),
          command: adapter.command,
          args: adapter.args,
          env: agentEnv,
          cwd: options.worktreePath,
          scratch: directory,
          home,
          ...(options.sandbox.writable ? { writable: options.sandbox.writable } : {}),
        })
      : undefined;
    const child = sandboxed
      ? spawnAgent(sandboxed.command, sandboxed.args, sandboxed.env)
      : spawnAgent(adapter.command, adapter.args, agentEnv, {});
    return { sandboxed, child };
  };
  let launched: ReturnType<typeof launch>;
  try {
    launched = launch();
  } catch (error) {
    await dropRouteKey();
    throw error;
  }
  const { sandboxed, child } = launched;
  if (options.onAgentProcessState) {
    options.onAgentProcessState("running");
    child.once("exit", () => options.onAgentProcessState?.("exited"));
  }
  const stderr = captureStderr(child);

  const state = {
    cancelling: false,
    kind: undefined as PromptState["kind"],
  };
  const clock = {
    pause() {},
    resume() {},
  };
  const runAbort = new AbortController();
  const closeoutAbort = new AbortController();
  let activeCtx: ClientContext | undefined;
  let activeSessionId: string | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const beginStop = (kind: Exclude<PromptState["kind"], undefined>) => {
    if (state.cancelling) return;
    state.cancelling = true;
    state.kind = kind;
    if (kind === FOLLOW_UP_INTERRUPTION)
      journal(
        `item ${options.itemId} run ${options.runId} interrupt source=acp_signal followUp=external`,
      );
    closeoutAbort.abort();
    runAbort.abort();
    if (activeCtx && activeSessionId) {
      void activeCtx
        .notify(methods.agent.session.cancel, { sessionId: activeSessionId })
        .catch((caughtError1) => {
          journalCaught(redaction.caught(caughtError1), "run.runAgent.notify", options.itemId);
          return undefined;
        });
    }
    killTimer = setTimeout(() => killTree(child, "SIGKILL"), graceMs);
  };
  const onAbort = () =>
    beginStop(
      options.signal?.reason === FOLLOW_UP_INTERRUPTION ? FOLLOW_UP_INTERRUPTION : "cancel",
    );
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (options.signal?.aborted) onAbort();
  const phaseSignal = AbortSignal.any([
    runAbort.signal,
    ...(options.signal ? [options.signal] : []),
  ]);
  let bridge: AskTeamBridge | undefined;
  let emitQueue: Promise<void> = Promise.resolve();
  const emit = accountChunks(redaction, (raw) => {
    const event = { ...redaction.record(raw, true), type: raw.type } as typeof raw;
    const emitted = emitQueue.then(async () => {
      const record = { t: new Date().toISOString(), event };
      await appendFile(
        transcript,
        `${options.serializeTranscript?.(record) ?? JSON.stringify(record)}\n`,
      );
      if (!state.cancelling || event.type === "cancelled") await options.onEvent?.(event);
    });
    emitQueue = emitted.catch((caughtError4) => {
      journalCaught(redaction.caught(caughtError4), "run.runAgent", options.itemId);
    });
    return emitted;
  });
  const reported = (sent: void | Promise<void>) =>
    Promise.resolve(sent).catch((caughtError) => {
      journalCaught(redaction.caught(caughtError), "run.runAgent.reported", options.itemId);
    });
  const stopWatchingHooks = stopHook
    ? watchHookFailures(directory, (failure) => {
        void Promise.resolve(
          emit({
            type: "hook_failed",
            hookId: failure.id,
            hookEvent: failure.event,
            command: failure.command,
            reason: failure.reason,
          }),
        ).catch((caughtError2) => {
          journalCaught(redaction.caught(caughtError2), "run.runAgent.resolve", options.itemId);
          return undefined;
        });
      })
    : undefined;

  const terminals = new TerminalRegistry(guard, options.env ?? process.env, {
    ...options.agentSecretEnv,
    ...attributionEnv,
  });
  runAbort.signal.addEventListener("abort", () => void terminals.close(graceMs), { once: true });
  const assertRunning = () => {
    if (state.cancelling) throw RequestError.invalidParams({}, "run cancelled");
  };

  let observedModel: string | null = null;
  let changedModel = false;
  let loading = false;
  const app = client({ name: "paws" })
    .onRequest(methods.client.session.requestPermission, (ctx) =>
      answerPermission(ctx.params, guard, options.readOnly === true, () => state.cancelling, emit),
    )
    .onNotification(methods.client.session.update, (ctx) => {
      if (loading) return;
      const update = ctx.params.update;
      if (update.sessionUpdate === "config_option_update") {
        const model = sessionModel({ configOptions: update.configOptions }).model;
        if (
          (observedModel || (route && !openCodeRoute)) &&
          update.configOptions.some(
            (option) => option.category === "model" || option.id === "model",
          ) &&
          model !== observedModel
        )
          changedModel = true;
      }
      return emit({ type: "session_update", sessionId: ctx.params.sessionId, update });
    })
    .onRequest(methods.client.fs.readTextFile, (ctx) => {
      assertRunning();
      return readGuarded(ctx.params, guard);
    })
    .onRequest(methods.client.fs.writeTextFile, (ctx) => {
      assertRunning();
      if (options.readOnly) throw new Error("This agent session is read-only");
      if (options.sandbox)
        return writeSandboxed(ctx.params, options.worktreePath, options.sandbox.writable);
      return writeGuarded(ctx.params, guard);
    })
    .onRequest(methods.client.terminal.create, (ctx) => {
      assertRunning();
      if (options.readOnly || options.sandbox)
        throw new Error("This agent session has no terminals");
      const { command, args, cwd, env } = ctx.params;
      const inputs = [
        command,
        cwd ?? "",
        ...(args ?? []),
        ...(env ?? []).flatMap(({ name, value }) => [name, value]),
      ];
      if (inputs.some((value) => redaction.contains(value)))
        throw new Error("A terminal cannot receive the agent sign-in");
      return terminals.create(ctx.params);
    })
    .onRequest(methods.client.terminal.output, (ctx) => terminals.output(ctx.params))
    .onRequest(methods.client.terminal.waitForExit, (ctx) => terminals.wait(ctx.params))
    .onRequest(methods.client.terminal.kill, (ctx) => terminals.kill(ctx.params))
    .onRequest(methods.client.terminal.release, (ctx) => terminals.release(ctx.params));

  let cancelNotified = false;
  const notifyCancelled = (reason: Exclude<PromptState["kind"], undefined>) => {
    if (cancelNotified) return;
    cancelNotified = true;
    return emit({ type: "cancelled", reason });
  };

  let result: RunAgentResult = {
    role: options.role,
    stopReason: "error",
    timedOut: false,
    cancelled: false,
    authRequired: false,
    pid: child.pid,
    agentExited: false,
  };

  try {
    if (
      options.askTeam ||
      options.updatePlan ||
      options.pullRequest ||
      options.postUpdate ||
      options.reply ||
      options.startWork ||
      options.publishArtifact ||
      (options.remember && options.readOnly !== true) ||
      (options.recall && options.readOnly !== true) ||
      options.hostTools ||
      options.addRepository
    ) {
      bridge = await startAskTeamBridge({
        socketPath,
        hook: options.askTeam,
        updatePlan: options.updatePlan,
        pullRequest: options.pullRequest,
        postUpdate: options.postUpdate,
        reply: options.reply,
        ...(options.startWork ? { startWork: options.startWork } : {}),
        publishArtifact: options.publishArtifact,
        ...(options.withTestPermit ? { withTestPermit: options.withTestPermit } : {}),
        ...(options.closeoutProgress ? { closeoutProgress: options.closeoutProgress } : {}),
        artifactLimits: options.artifactLimits,
        context: {
          itemId: options.itemId,
          runId: options.runId,
          role: options.role,
          worktreePath: options.worktreePath,
        },
        commandGuard: guard,
        ...(options.closeoutPolicy ? { closeoutPolicy: options.closeoutPolicy } : {}),
        ...(options.ciRerun && options.readOnly !== true ? { ciRerun: options.ciRerun } : {}),
        ...(options.remember && options.readOnly !== true ? { remember: options.remember } : {}),
        ...(options.recall && options.readOnly !== true ? { recall: options.recall } : {}),
        ...(options.hostTools ? { hostTools: options.hostTools } : {}),
        ...(options.addRepository ? { addRepository: options.addRepository } : {}),
        ...(options.runtimeBinPaths?.length ? { runtimeBinPaths: options.runtimeBinPaths } : {}),
        ...(options.closeoutBasePath !== undefined
          ? { closeoutBasePath: options.closeoutBasePath }
          : {}),
        allowCloseoutRun: options.readOnly !== true,
        closeoutStopLimits: options.closeoutStopLimits,
        ...(options.closeoutCheckResults
          ? { closeoutCheckResults: options.closeoutCheckResults }
          : {}),
        ...(options.closeoutCarry ? { closeoutCarry: options.closeoutCarry } : {}),
        ...(options.closeoutRulesFirst ? { closeoutRulesFirst: true } : {}),
        fromCi: options.fromCi,
        carried: options.carried,
        ...(options.closeoutFocus && options.readOnly !== true
          ? { closeoutFocus: options.closeoutFocus }
          : {}),
        ...(options.closeoutRoute && options.readOnly !== true
          ? { closeoutRoute: options.closeoutRoute }
          : {}),
        ...(options.pullRequestDraft ? { pullRequestDraft: options.pullRequestDraft } : {}),
        ...(options.suggestedFindings?.length
          ? { suggestedFindings: options.suggestedFindings }
          : {}),
        ...(options.reviewFindings?.length ? { reviewFindings: options.reviewFindings } : {}),
        signal: runAbort.signal,
        closeoutSignal: closeoutAbort.signal,
        onAsk: (question) => emit({ type: "ask_team", question, phase: "asked" }),
        onAnswer: (question, answer) =>
          emit({ type: "ask_team", question, phase: "answered", answer }),
        onHookStart: () => clock.pause(),
        onHookEnd: () => clock.resume(),
      });
    }
    assertRunning();
    if (!child.stdin || !child.stdout) throw new Error("agent stdio pipes were not created");
    const drainReply = profile.agent === "opencode" && options.captureReply === true;
    let drainingReply = false;
    const stream = endTurnAtPromptResponse(
      ndJsonStream(
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
      ),
      drainReply,
      redaction,
    );
    const exit = new Promise<never>((_, reject) => {
      child.once("exit", (code, signal) => {
        if (!drainingReply)
          reject(new Error(`Agent exited (${signal ?? code}) before completing the session`));
      });
      child.once("error", reject);
    });
    result = await Promise.race([
      exit,
      app.connectWith(stream, async (ctx) => {
        activeCtx = ctx;
        const initialized = await withTimeout(
          ctx.request(methods.agent.initialize, {
            protocolVersion: PROTOCOL_VERSION,
            clientInfo: CLIENT_INFO,
            clientCapabilities: clientCapabilities(!options.sandbox),
          }),
          30_000,
          "initialize",
          phaseSignal,
        );
        if (options.requireProviderSession) {
          const hello = initialized as InitializeResponse;
          if (hello.protocolVersion !== PROTOCOL_VERSION)
            throw new Error("Provider ACP protocol version mismatch.");
          if (
            options.resume &&
            (!options.resume.sessionId || !hello.agentCapabilities?.loadSession)
          )
            throw new Error("Provider cannot resume this ACP session.");
        }
        const auth = summarizeAuth(initialized as InitializeResponse);
        await emit({ type: "auth_checked", role: options.role, auth });
        assertRunning();
        let sessionId: string;
        let model: Awaited<ReturnType<typeof selectSessionProfile>>;
        let prompt = preparedInput.prompt;
        try {
          assertRunning();
          const session = {
            cwd: options.worktreePath,
            mcpServers: bridge ? [bridge.mcpServer] : [],
            ...(sessionMeta ? { _meta: sessionMeta } : {}),
          };
          let created: NewSessionResponse | undefined;
          if (
            options.resume?.sessionId &&
            (initialized as InitializeResponse).agentCapabilities?.loadSession
          ) {
            loading = true;
            try {
              const loaded = await withTimeout(
                ctx.request(methods.agent.session.load, {
                  ...session,
                  sessionId: options.resume.sessionId,
                }),
                60_000,
                "session/load",
                phaseSignal,
              );
              created = { ...loaded, sessionId: options.resume.sessionId };
              options.onSessionLoaded?.();
            } catch (error) {
              phaseSignal.throwIfAborted();
              if (options.requireProviderSession || isAuthRequired(error)) throw error;
              journalCaught(redaction.caught(error), "run.runAgent.withTimeout", options.itemId);
            } finally {
              loading = false;
            }
          }
          if (!created && options.resume) prompt = options.resume.replayPrompt;
          const opened: NewSessionResponse =
            created ??
            (await withTimeout(
              ctx.request(methods.agent.session.new, session),
              30_000,
              "session/new",
              phaseSignal,
            ));
          sessionId = opened.sessionId;
          activeSessionId = sessionId;
          assertRunning();
          model = await withTimeout(
            selectSessionProfile(ctx, opened, profile, route),
            30_000,
            "the session model",
            phaseSignal,
          );
          observedModel =
            route?.agent === "opencode"
              ? openCodeModel(route)
              : route
                ? sessionModel(opened).model
                : model.model;
        } catch (error) {
          if (isAuthRequired(error)) {
            await emit({ type: "error", message: AUTH_REQUIRED_MESSAGE });

            journalCaught(redaction.caught(error), "run.runAgent.assertRunning", options.itemId);
            return baseResult(options.role, child, {
              stopReason: "error",
              auth,
              authRequired: true,
              errorMessage: AUTH_REQUIRED_MESSAGE,
            });
          }
          throw error;
        }
        const identity = model.model
          ? {
              session: sessionId,
              model: model.model,
              provider: route?.provider ?? providerFor(profile.agent),
            }
          : undefined;
        await emit({
          type: "session_started",
          ...(identity ? { identity } : {}),
          role: options.role,
          sessionId,
          cwd: options.worktreePath,
        });
        if (model.standardWindow)
          await emit({ type: "progress", text: standardWindowNotice(model.standardWindow.name) });

        assertRunning();
        if (options.prepareOnly)
          return baseResult(options.role, child, {
            stopReason: "end_turn",
            sessionId,
            identity,
            models: model.models,
            effort: model.effort,
            efforts: model.efforts,
            fast: model.fast,
            auth,
          });
        const outcome = await runPrompt({
          redaction,
          ctx,
          child,
          sessionId,
          prompt: buildAgentPrompt(
            prompt,
            options.worktreePath,
            inputFiles,
            (initialized as InitializeResponse).agentCapabilities?.promptCapabilities,
          ),
          state,
          timeoutMs: options.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS,
          graceMs,
          beginStop,
          clock,
        });

        if (drainReply && outcome.stopReason === "end_turn" && !state.cancelling) {
          drainingReply = true;
          await waitForExit(child, OPENCODE_REPLY_DRAIN_MS);
        }

        if (
          outcome.errorMessage &&
          !outcome.cancelled &&
          !outcome.timedOut &&
          !outcome.authRequired
        ) {
          await emit({ type: "error", message: outcome.errorMessage });
        }
        if (outcome.acpStopReason && !outcome.cancelled && !outcome.timedOut) {
          await emit({ type: "prompt_complete", stopReason: outcome.acpStopReason });
        }
        if (outcome.cancelled || outcome.timedOut) {
          await notifyCancelled(state.kind ?? "cancel");
        }

        if (changedModel)
          throw new Error(
            "Agent changed model during the session; candidate identity is not stable",
          );
        return baseResult(options.role, child, {
          ...outcome,
          sessionId,
          identity,
          models: model.models,
          effort: model.effort,
          efforts: model.efforts,
          fast: model.fast,
          auth,
        });
      }),
    ]);
  } catch (error) {
    journalCaught(redaction.caught(error), "run.runAgent.startAskTeamBridge", options.itemId);
    const message = error instanceof Error ? error.message : String(error);
    const detail =
      redaction.active && stderr.truncated() ? "" : redaction.text(stderr.text()).trim();
    const intentional = state.cancelling;
    result = baseResult(options.role, child, {
      stopReason: state.kind === "timeout" ? "timeout" : state.cancelling ? "cancelled" : "error",
      timedOut: state.kind === "timeout",
      cancelled: state.cancelling,
      interrupted: state.kind === FOLLOW_UP_INTERRUPTION,
      ...(intentional ? {} : { errorMessage: detail ? `${message}\n${detail}` : message }),
    });
    if (intentional) {
      await reported(notifyCancelled(state.kind ?? "cancel"));
    } else {
      await reported(emit({ type: "error", message: result.errorMessage ?? message }));
    }
  } finally {
    runAbort.abort();
    if (result.stopReason === "error" && !state.cancelling)
      await waitForExit(child, Math.min(graceMs, 1_000));
    const exitCode = child.exitCode;
    const exitSignal = child.signalCode;
    result.agentExited = await stopChild(child, graceMs);
    if (sandboxed) result.agentExited = await sandboxed.cleanup(undefined, result.agentExited);
    await dropRouteKey();
    stopWatchingHooks?.();
    result.pid = child.pid;
    result.transcriptPath = transcript;
    result.agentExited = (await terminals.close(graceMs)) && result.agentExited;
    if (!result.agentExited) {
      result.errorMessage = "ACP process cleanup could not be verified";
      if (!result.cancelled) result.stopReason = "error";
    }
    if (
      options.checkpoint !== false &&
      result.agentExited &&
      !result.cancelled &&
      !options.signal?.aborted
    ) {
      const reason = result.stopReason === "error" ? "error" : "prompt_complete";
      try {
        const checkpoint = await commitCheckpoint(
          options.worktreePath,
          commitPolicy
            ? commitPolicyMessage(leftoverMessage(reason), commitPolicy)
            : leftoverMessage(reason),
          options.signal,
          () => options.signal?.removeEventListener("abort", onAbort),
          options.checkpointEnv,
          options.checkpointExcludePaths,
          commitPolicy ? commitPolicy.bot : options.checkpointIdentity,
        );
        if (checkpoint.committed || (!state.cancelling && !options.signal?.aborted)) {
          result.checkpoint = checkpoint;
          options.signal?.removeEventListener("abort", onAbort);
          await emit({ type: "checkpoint", reason, checkpoint });
        }
      } catch (error) {
        journalCaught(redaction.caught(error), "run.runAgent.commitCheckpoint", options.itemId);
        const message = error instanceof Error ? error.message : String(error);
        result.errorMessage = result.errorMessage ?? message;
        await reported(emit({ type: "error", message }));
      }
    }
    const collectCloseout =
      result.stopReason === "end_turn" &&
      !result.errorMessage &&
      !result.authRequired &&
      !result.cancelled &&
      !result.timedOut &&
      !state.cancelling &&
      !options.signal?.aborted;
    if (!collectCloseout) closeoutAbort.abort();
    if (bridge && options.readOnly !== true && collectCloseout) {
      options.onAgentProcessState?.("closeout");
      try {
        const report = await bridge.closeoutReport();
        if (report !== undefined && Buffer.byteLength(report) <= 65_536)
          result.closeoutReport = report;
        const checkResults = bridge.checkResults(report);
        if (checkResults !== undefined) result.checkResults = checkResults;
      } catch (caughtError3) {
        journalCaught(
          redaction.caught(caughtError3),
          "run.runAgent.closeoutReport",
          options.itemId,
        );
        result.closeoutReport = undefined;
      } finally {
        options.onAgentProcessState?.("exited");
      }
    }
    await bridge?.close();
    await emitQueue;
    options.signal?.removeEventListener("abort", onAbort);
    if (killTimer) clearTimeout(killTimer);
    if (state.cancelling) {
      result.cancelled = true;
      result.interrupted = state.kind === FOLLOW_UP_INTERRUPTION;
      result.stopReason = state.kind === "timeout" ? "timeout" : "cancelled";
      result.authRequired = false;
    }
    if (exitSignal) result.exitSignal = exitSignal;
    else if (exitCode != null) result.exitCode = exitCode;
    result.durationMs = Date.now() - startedAt;
    if (state.kind === "timeout") result.timeLimitMs = options.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
  }
  if (commitPolicy && result.agentExited && !result.cancelled && !options.signal?.aborted) {
    try {
      const head = (
        await git(["-C", options.worktreePath, "rev-parse", "HEAD"], {
          env: options.checkpointEnv ?? sourceEnv,
        })
      ).trim();
      await validateCandidateAttribution(
        options.worktreePath,
        options.mainSha ? [commitBase!, options.mainSha] : commitBase!,
        head,
        commitPolicy,
        options.checkpointEnv ?? sourceEnv,
        options.signal,
        [],
        options.commitIdentityAtPublish,
      );
    } catch (error) {
      journalCaught(redaction.caught(error), "run.runAgent.trim", options.itemId);
      result.stopReason = "error";
      result.errorMessage = error instanceof Error ? error.message : String(error);
    }
  }
  return redaction.turn(result);
}

function endTurnAtPromptResponse(
  stream: Stream,
  drainReply: boolean,
  redaction: AccountRedaction,
): Stream {
  // Security: The SDK logs invalid notifications and unknown response IDs before invoking our listeners.
  const pending = new Set<unknown>();
  const safeMessage = (message: AnyMessage) => {
    if (!message || typeof message !== "object") return message;
    if (!("id" in message)) return redaction.record(message);
    redaction.refresh?.();
    if ("method" in message || pending.delete(message.id)) return message;
    return { ...message, id: null };
  };
  const prompts = new Map<unknown, string | undefined>();
  let ended = false;
  let lateReplySession: string | undefined;
  const writer = stream.writable.getWriter();
  return {
    writable: new WritableStream<AnyMessage>({
      write(message) {
        if ("id" in message && "method" in message) pending.add(message.id);
        if (
          "id" in message &&
          "method" in message &&
          message.method === methods.agent.session.prompt
        )
          prompts.set(message.id, (message.params as { sessionId?: string })?.sessionId);
        return writer.write(message);
      },
      close: () => writer.close(),
      abort: (reason) => writer.abort(reason),
    }),
    readable: stream.readable.pipeThrough(
      new TransformStream<AnyMessage, AnyMessage>({
        transform(message, controller) {
          if ("method" in message) {
            if (ended && message.method === methods.client.session.update && !("id" in message)) {
              if (!lateReplySession) return;
              const update = message.params as SessionNotification | undefined;
              if (
                update?.sessionId !== lateReplySession ||
                update.update?.sessionUpdate !== "agent_message_chunk" ||
                update.update.content?.type !== "text"
              )
                return;
            }
          } else if (prompts.has(message.id)) {
            ended = true;
            if (
              drainReply &&
              "result" in message &&
              (message.result as { stopReason?: string })?.stopReason === "end_turn"
            )
              lateReplySession = prompts.get(message.id);
          }
          if (Array.isArray(message))
            controller.enqueue(message.map(safeMessage) as unknown as AnyMessage);
          else controller.enqueue(safeMessage(message));
        },
      }),
    ),
  };
}

interface PromptState {
  cancelling: boolean;
  kind: "timeout" | "cancel" | typeof FOLLOW_UP_INTERRUPTION | undefined;
}

const usageFields = [
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "thoughtTokens",
  "cachedReadTokens",
  "cachedWriteTokens",
] as const;

async function runPrompt(options: {
  redaction: AccountRedaction;
  ctx: ClientContext;
  child: OwnedProcess;
  sessionId: string;
  prompt: ContentBlock[];
  state: PromptState;
  timeoutMs: number;
  graceMs: number;
  beginStop(kind: Exclude<PromptState["kind"], undefined>): void;
  clock: { pause(): void; resume(): void };
}): Promise<Omit<RunAgentResult, "role" | "pid" | "agentExited">> {
  const { ctx, child, sessionId, state } = options;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let remaining = options.timeoutMs;
  let started = Date.now();
  let paused = false;

  const arm = (ms: number) => {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    timeoutTimer = setTimeout(() => options.beginStop("timeout"), ms);
  };
  arm(remaining);

  options.clock.pause = () => {
    if (state.cancelling || paused) return;
    paused = true;
    remaining = Math.max(0, remaining - (Date.now() - started));
    if (timeoutTimer) clearTimeout(timeoutTimer);
    timeoutTimer = undefined;
  };
  options.clock.resume = () => {
    if (!paused || state.cancelling) return;
    paused = false;
    started = Date.now();
    arm(remaining);
  };

  let acpStopReason: StopReason | undefined;
  const usage: NonNullable<RunAgentResult["usage"]> = {};
  let errorMessage: string | undefined;
  let authRequired = false;
  try {
    const response = await ctx.request(methods.agent.session.prompt, {
      sessionId,
      prompt: options.prompt,
    });
    acpStopReason = response.stopReason;
    for (const field of usageFields) {
      const count = response.usage?.[field];
      if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0)
        usage[field] = count;
    }
  } catch (error) {
    journalCaught(options.redaction.caught(error), "run.runPrompt.request", null);
    if (isAuthRequired(error)) {
      authRequired = true;
      errorMessage = AUTH_REQUIRED_MESSAGE;
    } else if (!state.cancelling) {
      errorMessage = [
        error instanceof Error ? error.message : String(error),
        agentErrorData(error, options.redaction),
      ]
        .filter(Boolean)
        .join(": ");
    }
    if (state.cancelling) {
      await waitForExit(child, options.graceMs);
      killTree(child, "SIGKILL");
      await waitForExit(child, 500);
    }
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    options.clock.pause = () => undefined;
    options.clock.resume = () => undefined;
  }

  const timedOut = state.kind === "timeout";
  const cancelled = state.cancelling || acpStopReason === "cancelled";
  let stopReason: RunAgentResult["stopReason"] = "error";
  if (timedOut) stopReason = "timeout";
  else if (cancelled) stopReason = "cancelled";
  else if (acpStopReason) stopReason = acpStopReason;
  else if (!errorMessage) stopReason = "error";

  return {
    stopReason,
    ...(acpStopReason ? { acpStopReason } : {}),
    ...(Object.keys(usage).length ? { usage } : {}),
    timedOut,
    cancelled,
    interrupted: state.kind === FOLLOW_UP_INTERRUPTION,
    authRequired,
    ...(errorMessage ? { errorMessage } : {}),
  };
}

function answerPermission(
  params: RequestPermissionRequest,
  guard: GuardContext,
  readOnly: boolean,
  cancelling: () => boolean,
  emit: AcpEventListener,
): Promise<RequestPermissionResponse> | RequestPermissionResponse {
  const tool = params.toolCall;
  if (cancelling()) {
    void emit({
      type: "permission",
      toolCallId: tool.toolCallId,
      decision: "cancelled",
      reason: "run cancelled",
      title: tool.title,
      kind: tool.kind,
      name: tool.name,
    });
    return { outcome: { outcome: "cancelled" } };
  }
  const decision = (readOnly ? decideReadOnlyPermission : decidePermission)(
    {
      kind: tool.kind,
      name: tool.name,
      title: tool.title,
      locations: tool.locations,
      rawInput: tool.rawInput,
    },
    guard,
  );
  const selected = selectOption(params.options, decision.allow);
  const reason =
    decision.allow && !selected ? "the agent offered no allow option" : decision.reason;
  void emit({
    type: "permission",
    toolCallId: tool.toolCallId,
    decision: decision.allow && selected ? "allow" : "deny",
    reason,
    ...(selected ? { optionId: selected.optionId } : {}),
    title: tool.title,
    kind: tool.kind,
    name: tool.name,
  });
  if (selected) return { outcome: { outcome: "selected", optionId: selected.optionId } };
  /* Why: A "cancelled" outcome cancels the whole prompt turn in ACP. Without a matching option,
   * fail only this tool call so the agent continues without it.
   */
  throw RequestError.internalError(
    { toolCallId: tool.toolCallId },
    `Paws refused this tool call: ${reason}`,
  );
}

function selectOption(options: PermissionOption[], allow: boolean): PermissionOption | undefined {
  const kinds: PermissionOption["kind"][] = allow
    ? ["allow_once", "allow_always"]
    : ["reject_once", "reject_always"];
  for (const kind of kinds) {
    const found = options.find((option) => option.kind === kind);
    if (found) return found;
  }
  return undefined;
}

function clientCapabilities(terminal = true) {
  return {
    fs: { readTextFile: true, writeTextFile: true },
    terminal,
  };
}

export function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  step: string,
  signal?: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${step}`)), ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("cancelled"));
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    });
  });
}

function baseResult(
  role: AgentRole,
  child: OwnedProcess,
  fields: Partial<Omit<RunAgentResult, "role" | "pid" | "agentExited">> &
    Pick<RunAgentResult, "stopReason">,
): RunAgentResult {
  return {
    role,
    pid: child.pid,
    agentExited: child.exitCode != null || child.signalCode != null,
    timedOut: false,
    cancelled: false,
    authRequired: false,
    ...fields,
  };
}

export type { AskTeamHook };

function leftoverMessage(reason: "error" | "prompt_complete"): string {
  const why = {
    error: "the run ended with an error",
    prompt_complete: "the agent finished",
  }[reason];
  return `Save changes the agent left uncommitted (${why})`;
}

function claudeSessionMeta(
  meta: Record<string, unknown> | undefined,
  directory: string | undefined,
  routed: boolean,
): Record<string, unknown> {
  const claudeCode = (meta?.claudeCode ?? {}) as { options?: Record<string, unknown> };
  const settings = (claudeCode.options?.settings ?? {}) as Record<string, unknown>;
  return {
    ...meta,
    claudeCode: {
      ...claudeCode,
      options: {
        ...claudeCode.options,
        ...(routed ? { settingSources: [] } : {}),
        settings: { ...settings, attribution: { commit: "", pr: "" } },
        ...(directory ? { additionalDirectories: [directory] } : {}),
      },
    },
  };
}

function agentErrorData(error: unknown, redaction: AccountRedaction): string {
  const data = (error as { data?: unknown } | null)?.data;
  if (typeof data !== "object" || data === null) return "";
  const { message, codexErrorInfo } = data as { message?: unknown; codexErrorInfo?: unknown };
  return [
    typeof message === "string" ? redaction.text(message).trim().slice(0, 2000) : "",
    codexErrorInfo === "usageLimitExceeded" ? "usage limit exceeded" : "",
  ]
    .filter(Boolean)
    .join(" ");
}
