import {
  definePlugin,
  PLUGIN_API_VERSION,
  type IssueProvider,
  type IssueProviderActor,
  type IssueSource,
  type IssueSourceAccount,
  type IssueSourceContext,
} from "./api";
import { createFakeIssueProvider, type FakeIssueProvider } from "./fake-issue-provider";

/** A synthetic source plugin's definition. Tests and the contract harness use it; Paws ships none. */
export const fakeIssueSourceDefinition = definePlugin({
  kind: "issue-provider",
  name: "fake-source",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "1",
  needs: [],
  configSchema: {
    type: "object",
    properties: {
      site: { type: "string", minLength: 1 },
      apiToken: { type: "string", minLength: 1, writeOnly: true },
    },
    required: ["site"],
    additionalProperties: false,
  },
});

/** What the synthetic source hands back for a sign-in code. */
export type FakeIssueSourceGrant = {
  account: IssueSourceAccount;
  /** The source account of the person who signed in. */
  actor?: IssueProviderActor;
  /** The secret the source signs this install's webhooks with. */
  webhookSecret: string;
};

export type FakeIssueSource = IssueSource & {
  /** The source's side of each install: its issues, people, event log and signing secret. */
  remotes: Map<string, FakeIssueProvider>;
  /** Sign-in codes the source accepts in a callback. */
  grants: Map<string, FakeIssueSourceGrant>;
  /** When set, `start` connects with this grant at once and sends the browser nowhere. */
  direct: FakeIssueSourceGrant | null;
  /** The cursor of every catch-up poll, in order. */
  polls: { instance: string; cursor: string | null }[];
  /** The instance of every install the source was told to disconnect. */
  disconnected: string[];
  /** The source's side of an install, created empty the first time it is asked for. */
  remote(instance: string): FakeIssueProvider;
};

const SECRET = "webhook";
const ACCOUNT = "account";

/**
 * A source plugin that connects with a sign-in code, keeps its signing secret and its account in
 * the install's storage area and reads both back on every call, so nothing it needs lives only in
 * memory. Pass the `remotes` of an earlier source to stand for the same source after a restart.
 */
export function createFakeIssueSource(
  options: { remotes?: Map<string, FakeIssueProvider>; now?: () => number } = {},
): FakeIssueSource {
  const now = options.now ?? Date.now;

  async function connect(context: IssueSourceContext, grant: FakeIssueSourceGrant) {
    await context.state.setSecret(SECRET, grant.webhookSecret);
    await context.state.set(ACCOUNT, { id: grant.account.id, name: grant.account.name });
    source.remote(context.install.instance).secret = grant.webhookSecret;
    return grant.actor === undefined
      ? { account: grant.account }
      : { account: grant.account, actor: grant.actor };
  }

  const source: FakeIssueSource = {
    definition: fakeIssueSourceDefinition,
    label: "Fake source",
    remotes: options.remotes ?? new Map(),
    grants: new Map(),
    direct: null,
    polls: [],
    disconnected: [],
    remote(instance) {
      let remote = source.remotes.get(instance);
      if (remote === undefined) {
        remote = createFakeIssueProvider({ instance, secret: "", now });
        source.remotes.set(instance, remote);
      }
      return remote;
    },
    async start(context, request) {
      if (source.direct !== null)
        return { kind: "connected", ...(await connect(context, source.direct)) };
      const url = new URL("https://issues.example.test/authorize");
      url.searchParams.set("state", request.state);
      url.searchParams.set("redirect_uri", request.callbackUrl);
      return { kind: "redirect", url: url.toString() };
    },
    async callback(context, callback) {
      const grant = callback.query.code ? source.grants.get(callback.query.code) : undefined;
      if (grant === undefined) throw new Error("The fake source did not accept the sign-in code.");
      return connect(context, grant);
    },
    async disconnect(context) {
      source.disconnected.push(context.install.instance);
    },
    sessionMirror: (context) => source.remote(context.install.instance).sessionMirror,
    provider(context): IssueProvider {
      const { instance } = context.install;
      const remote = source.remote(instance);
      const account = () => context.state.get(ACCOUNT);
      return {
        // Verified with the secret the install stored, never with what the source holds in memory.
        async webhook(request) {
          const secret = (await context.state.secret(SECRET)) ?? "";
          return createFakeIssueProvider({ instance, secret, now: context.now }).webhook(request);
        },
        async poll(cursor, requestOptions) {
          source.polls.push({ instance, cursor });
          return remote.poll(cursor, requestOptions);
        },
        load: (externalId, requestOptions) => remote.load(externalId, requestOptions),
        dependencies: async (externalId, requestOptions) =>
          (await remote.dependencies?.(externalId, requestOptions)) ?? [],
        resolveActor: (actor, requestOptions) => remote.resolveActor(actor, requestOptions),
        setStatus: (externalId, status, requestOptions) =>
          remote.setStatus(externalId, status, requestOptions),
        postSessionLink: (externalId, link, requestOptions) =>
          remote.postSessionLink(externalId, link, requestOptions),
        linkPullRequest: (externalId, pull, requestOptions) =>
          remote.linkPullRequest(externalId, pull, requestOptions),
        closingKeyword: (issue) => remote.closingKeyword(issue),
        async connection() {
          if ((await account()) === null)
            return { connected: false, reason: "The fake source has no account." };
          return remote.connection();
        },
        async health() {
          const connection = await remote.connection();
          const secret = await context.state.secret(SECRET);
          return [
            {
              id: `${instance}.connection`,
              label: "Fake source connection",
              ok: connection.connected,
              ...(connection.connected ? {} : { detail: connection.reason }),
            },
            {
              id: `${instance}.webhook-secret`,
              label: "Fake source webhook secret",
              ok: secret !== null,
              ...(secret !== null ? {} : { detail: "No signing secret is stored." }),
            },
          ];
        },
      };
    },
  };
  return source;
}
