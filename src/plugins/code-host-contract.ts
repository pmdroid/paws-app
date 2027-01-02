import type {
  ChangeRef,
  CodeHost,
  CodeHostContext,
  CodeHostPlugin,
  HostAnswer,
  HostCheck,
  HostConnection,
  IssueWebhookRequest,
  Known,
  OpenChange,
  ReadyToMerge,
  RepositoryId,
} from "./api";
import { contractChecks, type IssueProviderContractCheck } from "./issue-provider-contract";

/* Invariant: The branch that the shared test opens a change from. The fixture's repository has it, with at least one commit that its default branch lacks. */
export const CONTRACT_BRANCH = "paws/contract";

export type CodeHostFixture = Readonly<{
  plugin: CodeHostPlugin;
  context: CodeHostContext;
  connection: HostConnection;
  repository: RepositoryId;
  /* Invariant: A host's own signed, completed suite, for the fixture connection. */
  completedSuite?: Readonly<{ request: IssueWebhookRequest; deliveryId: string; commit: string }>;
  /* Invariant: Puts a failed report from Paws itself on the head and the base of every change. `request` is the host's signed webhook about it. */
  ownReport?: Readonly<{ put(): void | Promise<void>; request: IssueWebhookRequest }>;
  /* Why: Moves the head behind Paws' back, to prove that nothing old is merged. */
  pushSomethingElse(change: ChangeRef): Promise<void>;
}>;
export type RunCodeHostContract = (
  fixture: CodeHostFixture,
) => Promise<IssueProviderContractCheck[]>;

const CHECK_STATES: ReadonlySet<HostCheck["state"]> = new Set([
  "passed",
  "failed",
  "queued",
  "running",
  "skipped",
  "unknown",
]);

const OPTIONAL_PARTS = {
  checkLogs: [],
  checkRuns: ["runs", "jobs", "rerunFailed", "cancel"],
  mergeQueue: ["read", "enter", "leave"],
  updateBranch: [],
  threads: ["list", "reply", "resolve"],
  setLabels: [],
  requestReviewers: [],
  codeOwners: [],
  memberAccess: [],
  mergedSince: [],
  attach: [],
  agentRead: [],
  health: [],
} as const satisfies Partial<Record<keyof CodeHost, readonly string[]>>;

function ready<T>(answer: HostAnswer<T>): T {
  if (answer.state !== "ready") throw new Error(`it is ${answer.state}: ${answer.message}`);
  return answer.value;
}

function checksProblem(list: Known<readonly HostCheck[]>): string | null {
  if (!list.known) return list.reason ? null : "an unknown list has no reason";
  for (const { name, state } of list.value) {
    if (typeof name !== "string" || name.trim() === "") return "a check has no name";
    if (!CHECK_STATES.has(state)) return `${name} has the state ${JSON.stringify(state)}`;
  }
  return null;
}

function partProblem(host: CodeHost, part: keyof typeof OPTIONAL_PARTS): string | null {
  const value: unknown = host[part];
  if (value === undefined) return null;
  const methods = OPTIONAL_PARTS[part];
  if (!methods.length) return typeof value === "function" ? null : `${part} is not a function`;
  const missing = methods.find(
    (name) => typeof (value as Record<string, unknown> | null)?.[name] !== "function",
  );
  return missing ? `${part} lacks ${missing}()` : null;
}

/* Invariant: Run the code host contract: files, changes, checks, state and merging. When Paws may merge belongs to Paws and is tested there. */
export const runCodeHostContract: RunCodeHostContract = async (fixture) => {
  const { plugin, context, connection, repository } = fixture;
  const { checks, check } = contractChecks();
  const host = plugin.host(context, connection);

  const branchHead = async (branch: string | null) =>
    ready(await host.files.resolve(repository, branch)).commit;
  const defaultBranch = async () => {
    const found = ready(await host.repositories()).find(({ id }) => id === repository);
    if (!found) throw new Error(`repositories() has no ${repository}`);
    return found.defaultBranch;
  };
  const opening = async (): Promise<OpenChange> => ({
    repository,
    branch: CONTRACT_BRANCH,
    expectedHead: await branchHead(CONTRACT_BRANCH),
    base: await defaultBranch(),
    draft: true,
    title: "Contract change",
    body: "Opened by the shared test.",
  });
  const openChange = async () => {
    const result = await host.changes.open(await opening());
    if (result.outcome !== "opened" && result.outcome !== "found")
      throw new Error(`opening gave ${result.outcome}`);
    return result;
  };
  const stateOf = async (change: ChangeRef, head: string) => {
    const result = await host.state(change, head);
    if (result.outcome !== "ready") throw new Error(`the state is ${result.outcome}`);
    return result.state;
  };
  const mergeAt = (change: ChangeRef, head: string, base: string) =>
    host.merge({
      ready: { way: "merge", change, head, base } as ReadyToMerge<"merge">,
      title: "Contract change",
      message: "",
    });

  await check("it is a code host with a label", async () => {
    if (plugin.definition.kind !== "code-host") return `kind is ${plugin.definition.kind}`;
    return plugin.label.trim() ? null : "label is empty";
  });

  await check("each optional part is complete or left out", async () => {
    for (const part of Object.keys(OPTIONAL_PARTS) as (keyof typeof OPTIONAL_PARTS)[]) {
      const problem = partProblem(host, part);
      if (problem) return problem;
    }
    return null;
  });

  await check("it gives access to the repository and a bot", async () => {
    for (const mode of ["read", "write"] as const) {
      const { url } = ready(await host.gitAccess(repository, mode));
      if (new URL(url).password) return `the ${mode} address holds a password`;
    }
    const bot = ready(await host.bot(repository));
    return bot.login && bot.name && bot.email ? null : "the bot has an empty field";
  });

  await check("it reads files at one commit", async () => {
    const commit = await branchHead(null);
    if (commit !== (await branchHead(await defaultBranch())))
      return "without a name it doesn't resolve the default branch";
    const [file] = ready(await host.files.list(repository, commit));
    if (!file) return "the default branch has no file";
    const bytes = ready(await host.files.read(repository, commit, file));
    if (bytes.byteLength !== file.size) return `${file.path} has another size`;
    const missing = await host.files.resolve(repository, `${CONTRACT_BRANCH}-missing`);
    return missing.state === "ready" ? "a missing branch has a commit" : null;
  });

  await check("it refuses an old head when a change is opened", async () => {
    const input = { ...(await opening()), expectedHead: await branchHead(null) };
    const { outcome } = await host.changes.open(input);
    return outcome === "head_moved" ? null : `opening gave ${outcome}`;
  });

  await check("opening twice finds the first change", async () => {
    const first = await openChange();
    const second = await openChange();
    if (first.outcome !== "opened") return `the first gave ${first.outcome}`;
    if (second.outcome !== "found") return `the second gave ${second.outcome}`;
    if (second.change.ref.number !== first.change.ref.number) return "the second is another change";
    if (first.change.draft) {
      if (!second.change.draft) return "opening twice changed the draft";
      if (ready(await host.changes.markReady(first.change.ref)) !== "ready")
        return "draft not ready";
      if (ready(await host.changes.read(first.change.ref))?.draft) return "still a draft";
    }
    if (ready(await host.changes.markReady(first.change.ref)) !== "ready")
      return "marking ready twice failed";
    const found = ready(await host.changes.find(repository, CONTRACT_BRANCH));
    return found.some(({ ref }) => ref.number === first.change.ref.number)
      ? null
      : "find() doesn't list it";
  });

  await check("it edits a change and its comments", async () => {
    const { change } = await openChange();
    const edited = ready(await host.changes.edit(change.ref, { title: "Contract change, edited" }));
    if (edited.title !== "Contract change, edited") return "the title didn't change";
    if (edited.body !== change.body) return "the description changed too";
    const comment = ready(await host.changes.comment(change.ref, "First"));
    ready(await host.changes.editComment(change.ref, comment.id, "Second"));
    const listed = ready(await host.changes.comments(change.ref));
    return listed.find(({ id }) => id === comment.id)?.body === "Second"
      ? null
      : "comments() doesn't list the edited comment";
  });

  await check("it reads the state of one commit", async () => {
    const { change } = await openChange();
    const state = await stateOf(change.ref, change.head.commit);
    if (state.change.head.commit !== change.head.commit) return "the state is of another commit";
    const problem =
      checksProblem(state.checks) ??
      checksProblem(state.baseChecks) ??
      checksProblem(await host.checks(repository, change.head.commit));
    if (problem) return problem;
    const old = await host.state(change.ref, await branchHead(null));
    return old.outcome === "head_moved" && old.head === change.head.commit
      ? null
      : `an old head gave ${old.outcome}`;
  });

  if (fixture.ownReport) {
    const { put, request } = fixture.ownReport;
    await check("it never shows Paws' own report among the checks", async () => {
      const { change } = await openChange();
      const read = async () => {
        const { commit } = change.head;
        const state = await stateOf(change.ref, commit);
        const listed = await host.checks(repository, commit);
        if (!state.checks.known || !state.baseChecks.known || !listed.known)
          throw new Error("the checks are unknown");
        return JSON.stringify([state.checks.value, state.baseChecks.value, listed.value]);
      };
      const before = await read();
      await put();
      const after = await read();
      return after === before ? null : `${before} became ${after}`;
    });
    await check("a webhook about Paws' own report wakes nothing", async () => {
      const result = await plugin.webhook?.(context, request);
      if (!result?.verified) return "the webhook was refused";
      return result.ignored && result.events.length === 0 ? null : "it gave an event";
    });
  }

  await check("a closed change isn't opened again at the same head", async () => {
    const { change } = await openChange();
    if (ready(await host.changes.close(change.ref)).state !== "closed") return "it isn't closed";
    const again = await host.changes.open(await opening());
    return again.outcome === "taken" && again.why === "closed" ? null : `it gave ${again.outcome}`;
  });

  await check("it never merges an old head or an old base", async () => {
    const closed = ready(await host.changes.find(repository, CONTRACT_BRANCH))[0];
    if (!closed) return "find() lists no change";
    await fixture.pushSomethingElse(closed.ref);
    const { change } = await openChange();
    const { head, base } = change;
    await fixture.pushSomethingElse(change.ref);
    const oldHead = await mergeAt(change.ref, head.commit, base.commit);
    if (oldHead.outcome !== "head_moved") return `an old head gave ${oldHead.outcome}`;
    const oldBase = await mergeAt(change.ref, oldHead.head, head.commit);
    if (oldBase.outcome !== "base_moved") return `an old base gave ${oldBase.outcome}`;
    return ready(await host.changes.read(change.ref))?.state === "open" ? null : "it isn't open";
  });

  await check("it merges the exact head", async () => {
    const { change } = await openChange();
    const result = await mergeAt(change.ref, change.head.commit, change.base.commit);
    if (result.outcome === "refused") return result.message ? null : "a refusal has no message";
    if (result.outcome !== "merged") return `merging gave ${result.outcome}`;
    const merged = ready(await host.changes.read(change.ref));
    if (merged?.state !== "merged") return "the change doesn't read as merged";
    return merged.mergeCommit === result.commit ? null : "the merge commit is another one";
  });

  await check("it refuses a webhook without a signature", async () => {
    if (!plugin.webhook) return null;
    const { verified } = await plugin.webhook(context, {
      headers: {},
      body: new TextEncoder().encode("{}"),
      receivedAtMs: context.now(),
    });
    return verified ? "an unsigned webhook was accepted" : null;
  });

  if (fixture.completedSuite) {
    const { request, deliveryId, commit } = fixture.completedSuite;
    await check("a signed suite names the exact commit and connection", async () => {
      const result = await plugin.webhook?.(context, request);
      if (!result?.verified || result.ignored) return "a verified suite was refused";
      const { detail } = result.delivery;
      if (
        result.deliveryId !== deliveryId ||
        result.connection !== connection.id ||
        result.delivery.repository !== repository
      )
        return "delivery identity changed";
      if (
        detail.kind !== "checks" ||
        detail.source !== "suite" ||
        !detail.completed ||
        detail.commit !== commit
      )
        return "the completed suite lost its commit";
      return result.events.some(
        (event) =>
          event.kind === "checks" && event.repository === repository && event.commit === commit,
      )
        ? null
        : "missing checks event";
    });
  }
  return checks;
};
