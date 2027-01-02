import {
  definePlugin,
  PLUGIN_API_VERSION,
  type Change,
  type ChangeComment,
  type ChangeRef,
  type CheckReport,
  type CodeHost,
  type CodeHostContext,
  type CodeHostPlugin,
  type CodeHostTexts,
  type HostAddresses,
  type HostAnswer,
  type HostCheck,
  type HostConnection,
  type HostRules,
  type JsonValue,
  type Known,
  type MergeChangeResult,
} from "./api";
import type { CodeHostFixture } from "./code-host-contract";

const NOW = Date.UTC(2026, 0, 2);
const STATES: ReadonlyMap<string, HostCheck["state"]> = new Map([
  ["success", "passed"],
  ["failure", "failed"],
  ["queued", "queued"],
  ["running", "running"],
  ["skipped", "skipped"],
]);

/* Invariant: A check as this host answers it, before anything checked the answer. */
export type FakeHostCheck = Readonly<{ name: string | null; state: string }> | null;

type FakeHostRepository = {
  noDrafts?: boolean;
  id: string;
  defaultBranch: string;
  branches: Map<string, string>;
  files: Map<string, string>;
  changes: Change[];
  comments: Map<number, ChangeComment[]>;
  checks: readonly FakeHostCheck[];
  reports: CheckReport[];
  rules: HostRules;
  /* Why: What goes wrong with the next answers. `page` leaves out the last page of the checks. */
  fault: "checks" | "page" | "rules" | "merge" | null;
  behind: boolean;
  conflict: boolean;
  mergeAllowed: boolean;
};

type FakeCodeHost = CodeHostFixture & { remote: FakeHostRepository };

const definition = definePlugin({
  kind: "code-host",
  name: "fake-host",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "1",
  needs: [],
  hosts: ["example-host.test"],
});

const ADDRESSES: HostAddresses = {
  repository: "https://example-host.test/{repository}",
  clone: "https://example-host.test/git/{repository}",
  commit: "https://example-host.test/{repository}/-/commits/{commit}",
  branch: "https://example-host.test/{repository}/-/branches/{branch}",
  change: "https://example-host.test/{repository}/-/changes/{number}",
  file: "https://example-host.test/{repository}/-/files/{commit}/{path}",
  account: "https://example-host.test/people/{login}",
  connection: "https://example-host.test/apps/{id}",
};

const TEXTS: CodeHostTexts = {
  health: {
    app: "Save the Example Host app on its page.",
    webhook: "Turn on the webhook on Example Host.",
    withoutWebhook: "no signed Example Host webhook has arrived",
  },
  connectionMissing: (connection) => ({
    title: `Example Host doesn't know the account ${connection} any more`,
    detail: "Connect Example Host again.",
  }),
  callsLow: ({ connection, resource, left, limit }) => ({
    title: `Example Host allows ${left} of ${limit} more ${resource} calls for ${connection}`,
    detail: "Work goes on more slowly.",
  }),
};

const answer = <T>(value: T): HostAnswer<T> => ({ state: "ready", value });
const known = <T>(value: T): Known<T> => ({ known: true, value });
const refused = (message: string) => ({ state: "refused", message }) as const;
const unknown = (reason: string) => ({ known: false, reason }) as const;

function readChecks(remote: FakeHostRepository): Known<readonly HostCheck[]> {
  if (remote.fault === "checks") return unknown("The host didn't answer.");
  if (remote.fault === "page") return unknown("The host left out a page of checks.");
  const checks: HostCheck[] = [];
  for (const entry of remote.checks) {
    if (!entry?.name) return unknown("The host sent a check without a name.");
    checks.push({
      name: entry.name,
      state: STATES.get(entry.state) ?? "unknown",
      app: "fake-ci",
      thirdParty: false,
      url: null,
      run: null,
      startedAt: null,
      completedAt: null,
    });
  }
  return known(checks);
}

function refusal(remote: FakeHostRepository): MergeChangeResult | null {
  const refuse = (
    why: Extract<MergeChangeResult, { outcome: "refused" }>["why"],
    message: string,
  ) => ({ outcome: "refused", why, message }) as const;
  if (remote.conflict) return { outcome: "conflict" };
  if (remote.fault === "merge") return refuse("other", "The host refused for another reason.");
  if (!remote.mergeAllowed) return refuse("not_allowed", "Paws may not merge here.");
  if (remote.rules.queue) return refuse("queue_required", "This branch needs the merge queue.");
  if (remote.rules.upToDate && remote.behind) return refuse("behind", "The branch is behind.");
  const checks = readChecks(remote);
  const passed = new Set(
    checks.known ? checks.value.filter(({ state }) => state === "passed").map((c) => c.name) : [],
  );
  const missing = remote.rules.requiredChecks.find((name) => !passed.has(name));
  if (!missing) return null;
  const found = checks.known ? checks.value.find(({ name }) => name === missing) : undefined;
  const checkPending = found?.state === "queued" || found?.state === "running";
  return {
    ...refuse("checks", `The check ${missing} hasn't passed.`),
    ...(checkPending ? { checkPending } : {}),
  };
}

/* Why: A code host in memory, without a merge queue, check logs or review threads. */
export function createFakeCodeHost(
  options: Partial<Pick<FakeHostRepository, "checks" | "rules">> = {},
): FakeCodeHost {
  let commits = 0;
  const commit = () => (++commits).toString(16).padStart(40, "0");
  const remote: FakeHostRepository = {
    id: "acme/widgets",
    defaultBranch: "main",
    branches: new Map([
      ["main", commit()],
      ["paws/contract", commit()],
    ]),
    files: new Map([["README.md", "# Widgets\n"]]),
    changes: [],
    comments: new Map(),
    checks: [],
    reports: [],
    rules: { upToDate: false, queue: false, requiredChecks: [] },
    fault: null,
    behind: false,
    conflict: false,
    mergeAllowed: true,
    ...options,
  };
  const bot = { login: "fake-host[bot]", bot: true };
  const indexOf = (ref: ChangeRef) => remote.changes.findIndex((c) => c.ref.number === ref.number);
  /* Invariant: An open change follows its branches. A closed or merged one keeps its commits. */
  const read = (ref: ChangeRef): Change | null => {
    const change = remote.changes[indexOf(ref)];
    if (change?.state !== "open") return change ?? null;
    const at = (branch: string, old: string) => remote.branches.get(branch) ?? old;
    return {
      ...change,
      head: { ...change.head, commit: at(change.head.branch, change.head.commit) },
      base: { ...change.base, commit: at(change.base.branch, change.base.commit) },
    };
  };
  const save = (ref: ChangeRef, update: Partial<Change>): HostAnswer<Change> => {
    const change = read(ref);
    if (!change) return refused("The change doesn't exist.");
    const saved = { ...change, ...update };
    remote.changes[indexOf(ref)] = saved;
    return answer(saved);
  };
  const rules = () =>
    remote.fault === "rules" ? unknown("The host refused to show its rules.") : known(remote.rules);

  const host: CodeHost = {
    async gitAccess(repository) {
      return answer({ url: `https://fake.example/${repository}.git`, signIn: null });
    },
    async bot() {
      return answer({ login: bot.login, name: "Fake host", email: "bot@fake.example" });
    },
    async repositories() {
      return answer([{ id: remote.id, defaultBranch: remote.defaultBranch, private: true }]);
    },
    files: {
      async resolve(_repository, ref) {
        const found = remote.branches.get(ref ?? remote.defaultBranch);
        return found ? answer({ commit: found }) : refused("The branch doesn't exist.");
      },
      async list() {
        return answer(
          [...remote.files].map(([path, text]) => ({
            path,
            object: path,
            size: new TextEncoder().encode(text).byteLength,
          })),
        );
      },
      async read(_repository, _commit, file) {
        const text = remote.files.get(file.object);
        return text === undefined
          ? refused("The file doesn't exist.")
          : answer(new TextEncoder().encode(text));
      },
    },
    changes: {
      async read(ref) {
        return answer(read(ref));
      },
      async find(_repository, branch) {
        const changes = remote.changes.map(({ ref }) => read(ref)!);
        return answer(changes.filter(({ head }) => head.branch === branch).reverse());
      },
      async open(input) {
        const head = remote.branches.get(input.branch) ?? null;
        const base = remote.branches.get(input.base);
        if (head !== input.expectedHead) return { outcome: "head_moved", head };
        if (!base) return { outcome: "refused", message: "The base branch doesn't exist." };
        if (head === base) return { outcome: "nothing_to_open" };
        for (const { ref } of remote.changes) {
          const change = read(ref)!;
          if (change.head.branch !== input.branch) continue;
          if (change.state === "open") return { outcome: "found", change };
          if (change.head.commit === head)
            return { outcome: "taken", why: change.state, change: ref };
        }
        const number = remote.changes.length + 1;
        const change: Change = {
          ref: { repository: input.repository, number },
          url: `https://fake.example/${input.repository}/changes/${number}`,
          draft: Boolean(input.draft && !remote.noDrafts),
          title: input.title,
          body: input.body,
          state: "open",
          author: input.member ? { login: input.member.login, bot: false } : bot,
          head: { branch: input.branch, commit: head },
          base: { branch: input.base, commit: base },
          mergeCommit: null,
          createdAt: NOW,
        };
        remote.changes.push(change);
        return { outcome: "opened", change };
      },
      async markReady(ref) {
        if (read(ref)?.state !== "open") return answer("closed" as const);
        save(ref, { draft: false });
        return answer("ready" as const);
      },
      async edit(ref, text) {
        return save(ref, text);
      },
      async close(ref) {
        return save(ref, { state: "closed" });
      },
      async comments(ref) {
        return answer(remote.comments.get(ref.number) ?? []);
      },
      async comment(ref, body) {
        const change = read(ref);
        if (!change) return refused("The change doesn't exist.");
        const list = remote.comments.get(ref.number) ?? [];
        const id = `${ref.number}-${list.length + 1}`;
        const comment: ChangeComment = {
          id,
          kind: "conversation",
          author: bot,
          body,
          url: `${change.url}#${id}`,
          createdAt: NOW,
        };
        remote.comments.set(ref.number, [...list, comment]);
        return answer(comment);
      },
      async editComment(ref, id, body) {
        const list = remote.comments.get(ref.number) ?? [];
        const comment = list.find((entry) => entry.id === id);
        if (!comment) return refused("The comment doesn't exist.");
        const edited = { ...comment, body };
        remote.comments.set(
          ref.number,
          list.map((entry) => (entry.id === id ? edited : entry)),
        );
        return answer(edited);
      },
    },
    async checks() {
      return readChecks(remote);
    },
    async state(ref, expectedHead) {
      const change = read(ref);
      if (!change) return { outcome: "unknown", message: "The change doesn't exist." };
      if (change.head.commit !== expectedHead)
        return { outcome: "head_moved", head: change.head.commit };
      return {
        outcome: "ready",
        state: {
          change,
          checks: readChecks(remote),
          missingRuns: known([]),
          baseChecks: known([]),
          headPushedAt: null,
          review: known("none"),
          merges: known(remote.conflict ? "conflict" : "clean"),
          behindBase: known(remote.behind),
          openThreads: known([]),
          rules: rules(),
        },
      };
    },
    async merge({ ready }) {
      const change = read(ready.change);
      if (change?.state !== "open")
        return { outcome: "refused", why: "other", message: "The change isn't open." };
      if (change.head.commit !== ready.head)
        return { outcome: "head_moved", head: change.head.commit };
      if (change.base.commit !== ready.base)
        return { outcome: "base_moved", base: change.base.commit };
      const problem = refusal(remote);
      if (problem) return problem;
      const mergeCommit = commit();
      save(ready.change, { state: "merged", mergeCommit });
      remote.branches.set(change.base.branch, mergeCommit);
      return { outcome: "merged", commit: mergeCommit };
    },
    async setLabels() {
      return answer(null);
    },
    async checkReport(repository, report) {
      if (![...remote.branches.values()].includes(report.commit))
        return refused("The commit doesn't exist.");
      const at = remote.reports.findIndex(
        ({ commit: on, key }) => on === report.commit && key === report.key,
      );
      const index = at === -1 ? remote.reports.length : at;
      remote.reports[index] = report;
      return answer({ url: `https://fake.example/${repository}/reports/${index + 1}` });
    },
  };

  const plugin: CodeHostPlugin = {
    definition,
    label: "Example Host",
    addresses: ADDRESSES,
    texts: TEXTS,
    async connect() {
      return null;
    },
    async disconnect(context, connection) {
      await context.connections.remove(connection.id);
    },
    host: () => host,
  };
  const connection: HostConnection = {
    id: "fake-connection",
    workspaceId: "workspace",
    account: "acme",
    repositories: [remote.id],
    generation: 1,
    details: null,
  };
  return {
    plugin,
    context: fakeCodeHostContext([connection]),
    connection,
    repository: remote.id,
    remote,
    async pushSomethingElse(ref) {
      const branch = read(ref)?.head.branch;
      if (branch) remote.branches.set(branch, commit());
    },
  };
}

/* Why: What Paws stores for a code host, kept in memory. */
export function fakeCodeHostContext(
  initial: readonly HostConnection[],
  shared: { settings?: JsonValue; secrets?: Record<string, string> } = {},
): CodeHostContext {
  const connections = new Map(initial.map((connection) => [connection.id, connection]));
  const connectionSecrets = new Map<string, string>();
  const secrets = new Map(Object.entries(shared.secrets ?? {}));
  let settings: JsonValue = shared.settings ?? null;
  return {
    shared: {
      settings: async () => settings,
      saveSettings: async (value) => void (settings = value),
      secret: async (name) => secrets.get(name) ?? null,
      saveSecret: async (name, value) =>
        void (value === null ? secrets.delete(name) : secrets.set(name, value)),
    },
    connections: {
      list: async () => [...connections.values()],
      async save(connection, secret) {
        const generation = connections.get(connection.id)?.generation ?? 0;
        if (connection.generation !== generation + 1) return "conflict";
        connections.set(connection.id, connection);
        if (secret !== undefined) connectionSecrets.set(connection.id, secret);
        return "saved";
      },
      secret: async (id) => connectionSecrets.get(id) ?? null,
      async remove(id) {
        connections.delete(id);
        connectionSecrets.delete(id);
      },
    },
    now: () => NOW,
  };
}
