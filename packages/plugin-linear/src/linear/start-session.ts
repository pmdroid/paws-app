import { journalCaught } from "../../../../src/plugins/bundled-host";
import type { LinearClient } from "./graphql";
import type { AcceptedLinearEvent } from "./events";
import { sessionCreatedKey } from "./events";
import { isRecord, readString } from "./read";

export type LinearSessionTarget = { kind: "issue" | "comment"; id: string };
export type StartedLinearSession = { id: string; url: string | null };

const SESSION_FIELDS = `id url createdAt updatedAt creator { id } appUser { id organization { id } }
  issue { id identifier title description url }
  comment { id body url } sourceComment { id body url }`;

export type CreatedLinearSession = {
  sessionId: string;
  issueId: string;
  key: string | null;
  actorId: string | null;
  createdAtMs: number;
};

export function createSessionStarter(
  options: {
    client: LinearClient;
    appUserId: string | null;
  } & (
    | {
        store: {
          commit(event: AcceptedLinearEvent): Promise<{ handled: boolean }>;
          get(dedupeKey: string): Promise<AcceptedLinearEvent | null>;
          markHandled(dedupeKey: string): Promise<void>;
        };
        onEvent?: (event: AcceptedLinearEvent) => Promise<void | boolean>;
      }
    | {
        organizationId: string;
        receive: (session: CreatedLinearSession) => Promise<void>;
      }
  ),
) {
  return async (
    target: LinearSessionTarget,
    dashboardUrl: string,
    signal?: AbortSignal,
    acceptSession?: (event: AcceptedLinearEvent) => Promise<void>,
  ): Promise<StartedLinearSession> => {
    const operation =
      target.kind === "issue" ? "agentSessionCreateOnIssue" : "agentSessionCreateOnComment";
    const inputType =
      target.kind === "issue" ? "AgentSessionCreateOnIssue" : "AgentSessionCreateOnComment";
    const data = await options.client.query(
      `mutation StartLinearSession($input: ${inputType}!) {
        ${operation}(input: $input) { success agentSession { ${SESSION_FIELDS} } }
      }`,
      {
        input: {
          [target.kind === "issue" ? "issueId" : "commentId"]: target.id,
          externalUrls: [{ label: "Paws", url: dashboardUrl }],
        },
      },
      signal === undefined ? undefined : { signal },
    );
    const payload = isRecord(data) && isRecord(data[operation]) ? data[operation] : null;
    const session =
      payload !== null && isRecord(payload["agentSession"]) ? payload["agentSession"] : null;
    const app = session !== null && isRecord(session["appUser"]) ? session["appUser"] : null;
    const issue = session !== null && isRecord(session["issue"]) ? session["issue"] : null;
    const id = session === null ? null : readString(session, "id");
    const appUserId = app === null ? null : readString(app, "id");
    const organization = app !== null && isRecord(app["organization"]) ? app["organization"] : null;
    const issueId = issue === null ? null : readString(issue, "id");
    if (
      payload?.["success"] !== true ||
      id === null ||
      appUserId === null ||
      issueId === null ||
      ("organizationId" in options &&
        (organization === null || readString(organization, "id") !== options.organizationId)) ||
      (options.appUserId !== null && appUserId !== options.appUserId)
    ) {
      throw new Error("Linear did not return an authorized issue session");
    }
    const sourceComment = isRecord(session?.["sourceComment"]) ? session["sourceComment"] : null;
    const comment = isRecord(session?.["comment"]) ? session["comment"] : null;
    const selectedComment = [sourceComment, comment].find(
      (entry) => entry !== null && readString(entry, "id") === target.id,
    );
    if (target.kind === "comment" && selectedComment === undefined)
      throw new Error("Linear returned a different comment thread");
    if (
      "receive" in options &&
      target.kind === "issue" &&
      ![issueId, readString(issue!, "identifier")].some(
        (value) => value?.toLowerCase() === target.id.toLowerCase(),
      )
    )
      throw new Error("Linear returned a different issue");
    await options.client
      .query(
        `mutation LinkPawsConversation($id: String!, $input: AgentSessionUpdateInput!) {
          agentSessionUpdate(id: $id, input: $input) { success }
        }`,
        {
          id,
          input: {
            externalUrls: [
              {
                label: "Paws",
                url: new URL(
                  `issues/${encodeURIComponent(readString(issue!, "identifier") ?? issueId)}`,
                  dashboardUrl,
                ).href,
              },
            ],
          },
        },
        signal === undefined ? undefined : { signal },
      )
      .catch((caughtError1) => {
        journalCaught(caughtError1, "start-session.createSessionStarter.query", null);
        return undefined;
      });
    const promptContext = [
      `${readString(issue!, "identifier") ?? issueId}: ${readString(issue!, "title") ?? ""}`,
      readString(issue!, "description"),
      selectedComment === undefined || selectedComment === null
        ? null
        : readString(selectedComment, "body"),
    ]
      .filter((value) => value !== null)
      .join("\n\n");
    const updatedAtMs = Date.parse(readString(session!, "updatedAt") ?? "");
    if (!Number.isFinite(updatedAtMs))
      throw new Error("Linear returned an invalid session timestamp");
    const result = { id, url: readString(session!, "url") ?? readString(issue!, "url") };
    if ("receive" in options) {
      const created = Date.parse(readString(session!, "createdAt") ?? "");
      await options.receive({
        sessionId: id,
        issueId,
        key: readString(issue!, "identifier"),
        actorId: isRecord(session?.["creator"]) ? readString(session["creator"], "id") : null,
        createdAtMs: Number.isFinite(created) ? created : updatedAtMs,
      });
      return result;
    }
    const event: AcceptedLinearEvent = {
      dedupeKey: sessionCreatedKey(id),
      deliveryId: null,
      source: "poll",
      action: "created",
      sessionId: id,
      issueId,
      activityId: null,
      body: null,
      signal: null,
      updatedAtMs,
      payload: JSON.stringify({
        type: "AgentSessionEvent",
        action: "created",
        appUserId,
        organizationId: organization === null ? null : readString(organization, "id"),
        agentSession: session,
        promptContext,
      }),
    };
    await acceptSession?.(event);
    const stored = await options.store.commit(event);
    const onEvent = options.onEvent;
    if (onEvent !== undefined && (!stored.handled || acceptSession !== undefined)) {
      const saved = await options.store.get(event.dedupeKey);
      void onEvent(saved ?? event)
        .then(() => options.store.markHandled(event.dedupeKey))
        .catch((caughtError2) => {
          journalCaught(caughtError2, "start-session.createSessionStarter.then", null);
          return undefined;
        });
    }
    return result;
  };
}
