import { createHash } from "node:crypto";
import { agentIssueId } from "./agent-issues";
import type { LinearClient } from "./graphql";
import { isRecord, readString } from "./read";

export type HootIssueScope = { organizationId: string; teamId: string; projectId: string };
export type HootIssueActor = { workspaceId: string; userId: string; linearUserId: string };

export function hootUserIssueId(scope: HootIssueScope, actor: HootIssueActor, requestId: string) {
  return agentIssueId(
    `hoot:user:${scope.organizationId}:${scope.teamId}:${scope.projectId}:${actor.linearUserId}:${requestId}`,
  );
}

const DESTINATION = `query HootIssueDestination($filter: ProjectFilter!) {
  viewer { id app organization { id } }
  projects(first: 1, filter: $filter) { nodes { id } }
}`;
const LOOKUP = `query HootIssueStatus($filter: IssueFilter!) {
  viewer { id app organization { id } }
  issues(first: 1, filter: $filter) {
    nodes { id identifier url team { id } project { id } state { type } delegate { id } }
  }
}`;
const USER = `query HootIssueUser {
  viewer { id app active guest organization { id } }
}`;
const USER_EXISTING = `query HootExistingUserIssue($ids: [ID!]!) {
  issues(first: 1, filter: { id: { in: $ids } }) {
    nodes { id identifier creator { id } delegate { id } team { id } project { id } }
  }
}`;
const CREATE = `mutation HootUserIssueCreate($input: IssueCreateInput!) {
  issueCreate(input: $input) {
    success issue { id identifier creator { id } delegate { id } team { id } project { id } }
  }
}`;

const child = (value: unknown, key: string) => {
  const node = isRecord(value) ? value[key] : null;
  return isRecord(node) ? node : null;
};
const id = (value: unknown, key: string) => {
  const node = child(value, key);
  return node === null ? null : readString(node, "id");
};
const nodes = (value: unknown, key: string) => {
  const result = child(value, key)?.["nodes"];
  if (!Array.isArray(result)) throw new Error("Incomplete connected app response.");
  return result.filter(isRecord);
};
const viewer = (data: unknown, scope: HootIssueScope, app: boolean) => {
  const actor = child(data, "viewer");
  const actorId = actor && readString(actor, "id");
  if (actor?.["app"] !== app || !actorId || id(actor, "organization") !== scope.organizationId)
    throw new Error("Wrong Linear account or installation.");
  return { actor, actorId };
};

export function createHootIssueTracker(client: LinearClient) {
  async function destination(scope: HootIssueScope, signal: AbortSignal) {
    const filter = {
      id: { eq: scope.projectId },
      accessibleTeams: { some: { id: { eq: scope.teamId } } },
    };
    const value = await client.query(DESTINATION, { filter }, { signal });
    const { actorId } = viewer(value, scope, true);
    return nodes(value, "projects").some((project) => project["id"] === scope.projectId)
      ? actorId
      : null;
  }
  async function lookUp(scope: HootIssueScope, identifier: string, signal: AbortSignal) {
    const [teamKey, number] = identifier.split("-");
    const filter = {
      team: { id: { eq: scope.teamId }, key: { eq: teamKey } },
      project: { id: { eq: scope.projectId } },
      number: { eq: Number(number) },
    };
    const data = await client.query(LOOKUP, { filter }, { signal });
    const { actorId } = viewer(data, scope, true);
    const node = nodes(data, "issues")[0];
    if (!node || id(node, "team") !== scope.teamId || id(node, "project") !== scope.projectId)
      return null;
    const issueId = readString(node, "id");
    const state = child(node, "state");
    const type = state && readString(state, "type");
    if (!issueId || !type || node.identifier !== identifier) return null;
    return {
      id: issueId,
      identifier,
      url: readString(node, "url"),
      state: type,
      delegated: id(node, "delegate") === actorId,
    };
  }
  return { destination, status: lookUp };
}

export type HootLinearToken = {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
};
type UserWrite = { requestId: string; title: string; description: string };
const GRANT_SCOPE = "read,issues:create";

export class HootLinearReconnect extends Error {}

export function createHootLinearUser(options: {
  clientId: string;
  redirectUri: string;
  fetch?: typeof fetch;
}) {
  const fetchImpl = options.fetch ?? fetch;
  async function query(
    token: HootLinearToken,
    document: string,
    variables: unknown,
    signal: AbortSignal,
  ) {
    if (token.expiresAt <= Date.now()) throw new HootLinearReconnect();
    const response = await fetchImpl("https://api.linear.app/graphql", {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json", authorization: `Bearer ${token.accessToken}` },
      body: JSON.stringify({ query: document, variables }),
      signal,
    });
    if (response.status === 401) throw new HootLinearReconnect();
    const body: unknown = await response.json();
    if (!response.ok || !isRecord(body) || body.errors !== undefined || !isRecord(body.data))
      throw new Error("Linear could not verify or complete the operation.");
    return body.data;
  }
  async function verify(
    token: HootLinearToken,
    scope: HootIssueScope,
    actor: HootIssueActor,
    signal: AbortSignal,
  ) {
    const data = await query(token, USER, {}, signal);
    const current = child(data, "viewer");
    if (
      current?.app !== false ||
      current.id !== actor.linearUserId ||
      id(current, "organization") !== scope.organizationId ||
      current.active !== true ||
      current.guest !== false
    )
      throw new HootLinearReconnect();
  }
  async function tokenRequest(
    fields: Record<string, string>,
    signal: AbortSignal,
  ): Promise<HootLinearToken> {
    const response = await fetchImpl("https://api.linear.app/oauth/token", {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: options.clientId, ...fields }),
      signal,
    });
    const value: unknown = await response.json();
    if (response.status === 401 || (isRecord(value) && value.error === "invalid_grant"))
      throw new HootLinearReconnect();
    if (!response.ok || !isRecord(value)) throw new Error("Linear OAuth is unavailable.");
    const { access_token, refresh_token, expires_in, scope: scopes } = value;
    const actual =
      typeof scopes === "string"
        ? scopes
            .split(/[\s,]+/)
            .toSorted()
            .join(",")
        : "";
    const validToken = (v: unknown): v is string =>
      typeof v === "string" && v.length > 0 && v.length <= 4096 && !/\s/.test(v);
    if (
      !validToken(access_token) ||
      (refresh_token !== undefined && refresh_token !== null && !validToken(refresh_token)) ||
      typeof expires_in !== "number" ||
      !Number.isSafeInteger(expires_in) ||
      expires_in <= 60 ||
      actual !== GRANT_SCOPE.split(",").toSorted().join(",")
    )
      throw new HootLinearReconnect();
    // End the local lifetime slightly before the provider's announced expiry.
    return {
      accessToken: access_token,
      refreshToken: refresh_token ?? null,
      expiresAt: Date.now() + Math.min(expires_in - 30, 86_400) * 1000,
    };
  }
  return {
    url(state: string, verifier: string) {
      const target = new URL("https://linear.app/oauth/authorize");
      target.search = new URLSearchParams({
        client_id: options.clientId,
        redirect_uri: options.redirectUri,
        actor: "user",
        response_type: "code",
        scope: GRANT_SCOPE,
        prompt: "consent",
        state,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
      }).toString();
      return target.href;
    },
    async exchange(
      code: string,
      verifier: string,
      scope: HootIssueScope,
      actor: HootIssueActor,
      signal: AbortSignal,
    ): Promise<HootLinearToken> {
      const token = await tokenRequest(
        {
          grant_type: "authorization_code",
          redirect_uri: options.redirectUri,
          code,
          code_verifier: verifier,
        },
        signal,
      );
      await verify(token, scope, actor, signal);
      return token;
    },
    async refresh(
      previous: HootLinearToken,
      scope: HootIssueScope,
      actor: HootIssueActor,
      signal: AbortSignal,
    ) {
      if (!previous.refreshToken) throw new HootLinearReconnect();
      const next = await tokenRequest(
        { grant_type: "refresh_token", refresh_token: previous.refreshToken },
        signal,
      );
      if (!next.refreshToken) throw new HootLinearReconnect();
      await verify(next, scope, actor, signal);
      return next;
    },
    verify,
    async create(
      token: HootLinearToken,
      scope: HootIssueScope,
      actor: HootIssueActor,
      appId: string,
      write: UserWrite,
      signal: AbortSignal,
      isCurrent: () => Promise<boolean>,
    ) {
      await verify(token, scope, actor, signal);
      const issueId = hootUserIssueId(scope, actor, write.requestId);
      const read = async () =>
        nodes(await query(token, USER_EXISTING, { ids: [issueId] }, signal), "issues")[0];
      let row = await read();
      if (!row) {
        if (!(await isCurrent())) throw new HootLinearReconnect();
        const input = {
          id: issueId,
          title: write.title,
          description: write.description,
          teamId: scope.teamId,
          projectId: scope.projectId,
          // Linear tracks the accountable human independently from the agent delegate.
          assigneeId: actor.linearUserId,
          delegateId: appId,
        };
        try {
          const payload = child(await query(token, CREATE, { input }, signal), "issueCreate");
          row = payload?.success === true ? (child(payload, "issue") ?? undefined) : undefined;
        } catch (error) {
          if (error instanceof HootLinearReconnect) throw error;
          // A concurrent retry or lost provider response may have created this ID.
          row = await read();
          if (!row) throw error;
        }
      }
      const identifier = row && readString(row, "identifier");
      if (
        !identifier ||
        row?.id !== issueId ||
        id(row, "team") !== scope.teamId ||
        id(row, "project") !== scope.projectId ||
        id(row, "creator") !== actor.linearUserId
      )
        throw new Error("Linear did not confirm this member's issue in the approved project.");
      return identifier;
    },
  };
}
