import { seed } from "./pglite-fixtures";
import { saveAndStartWork } from "../src/work-start";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { runAgent } from "../src/acp";
import { attachOrchestrator, type OrchestratorOptions } from "../src/loop";

// Invariant: Reuse the scripted test responses, cancellation markers and prompt traces in end-to-end fixtures as the model double. Never use this outside those fixtures.
export function attachWithScriptedIntake(options: OrchestratorOptions) {
  const orchestrator = attachOrchestrator({
    ...options,
    ...(process.env.OLD_START ? {} : { tracker: null }),
    intakeHelper: async ({ signal, prompt, sessionId, purpose, schema }) => {
      const itemId = crypto.randomUUID();
      const worktree = join(options.pawsRoot, "tasks", itemId, purpose);
      mkdirSync(worktree, { recursive: true });
      const profile = { agent: "claude" as const, model: null };
      const remote = sessionId
        ? options.remoteExecution?.agentForSession?.(sessionId, purpose)
        : undefined;
      const launch = remote
        ? {}
        : options.launch?.({ purpose, profile, role: "implementer", itemId, worktree, prompt });
      if (!remote && !launch) return null;
      let text = "";
      const result = await (remote ?? runAgent)({
        ...launch,
        profile,
        role: "implementer",
        itemId,
        runId: itemId,
        worktreePath: worktree,
        pawsRoot: options.pawsRoot,
        home: options.home,
        readOnly: true,
        checkpoint: false,
        prompt,
        signal,
        onEvent(event) {
          if (
            event.type === "session_update" &&
            event.update.sessionUpdate === "agent_message_chunk" &&
            event.update.content.type === "text"
          )
            text += event.update.content.text;
        },
      });
      if (result.errorMessage) throw new Error(result.errorMessage);
      try {
        return schema.safeParse(JSON.parse(text)).data ?? null;
      } catch {
        return null;
      }
    },
  });
  return startingNew(options, orchestrator);
}

function startingNew(options: OrchestratorOptions, orchestrator: any) {
  if (process.env.OLD_START) return orchestrator;
  const old = orchestrator.onLinearEvent.bind(orchestrator);
  orchestrator.onLinearEvent = async (event: any, opts: any) => {
    if (event.action !== "created" || !event.issueId) return old(event, opts);
    const tracker = options.tracker as any;
    const issue = tracker?.epics?.get(event.issueId) ?? {
      id: event.issueId,
      identifier: "ENG-1",
      title: "Change",
      description: "Change",
    };
    await startTestWork(options.store, options.repositories ?? [], issue);
    orchestrator.requestExecution();
  };
  return orchestrator;
}

export function attachPlain(options: OrchestratorOptions) {
  return startingNew(
    options,
    attachOrchestrator({ ...options, ...(process.env.OLD_START ? {} : { tracker: null }) }),
  );
}

export async function startTestWork(store: any, repositories: readonly any[], issue: any) {
  await seed(
    store,
    (q: any) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "ws", linearOrganizationId: null, name: "Acme", createdAt: Date.now() })
        .onConflictDoNothing(),
    (q: any) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({
          id: "starter",
          linearUserId: null,
          githubId: 1,
          name: "Ada",
          email: "ada@example.invalid",
        })
        .onConflictDoNothing(),
    (q: any) =>
      q.orm
        .insert(q.t.workspaceMember)
        .values({
          workspaceId: "ws",
          userId: "starter",
          role: "admin",
          source: "invite",
          active: 1,
          checkedAt: Date.now(),
        })
        .onConflictDoNothing(),
    ...repositories.map(
      (r) => (q: any) =>
        q.orm
          .insert(q.t.repositoryCatalog)
          .values({
            repository: `${r.owner}/${r.repo}`,
            owner: r.owner,
            repo: r.repo,
            remoteUrl: r.remoteUrl,
            defaultBranch: "main",
            refreshedAt: Date.now(),
          })
          .onConflictDoNothing(),
    ),
  );
  const first = repositories[0];
  const result = await saveAndStartWork(store, {
    actor: { workspaceId: "ws", userId: "starter" },
    title: issue.title,
    brief: issue.description || issue.title,
    repository: repositories.length === 1 ? `${first.owner}/${first.repo}` : null,
    mode: "code",
    source: {
      provider: "tracker",
      externalId: issue.linearIssueId ?? issue.id,
      key: issue.identifier,
      url: null,
    },
    sourceInstance: "tracker",
    idempotencyKey: crypto.randomUUID(),
  } as any);
  if (!result.ok) throw new Error(JSON.stringify(result));
}
