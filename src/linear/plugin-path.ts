import { journalCaught } from "../journal";
import { createBodyReader } from "../webhook-body";
import type { IssueProvider } from "../plugins";
import { sessionCreatedKey, type AcceptedLinearEvent } from "./events";
import { createLinearIssueProvider } from "./issue-provider";
import { builtinActs, compareLinearPaths, pluginActs } from "./plugin-watch";
import { isRecord, readString } from "./read";
import { parseAgentEvent, verifyLinearDelivery } from "./webhook";

/** Which path takes a workspace's Linear deliveries: the old one, the old one watched, or the plugin. */
export type LinearPathMode = "builtin" | "watch" | "plugin";

export type LinearPathRouterStore = {
  /** The workspace that owns the Linear organization, and its switch. */
  modeFor(organizationId: string | null): Promise<{
    workspaceId: string | null;
    mode: LinearPathMode;
  }>;
  /** Claims the delivery for a path and returns the path that has it; see claimLinearDeliverySteps. */
  claim(input: {
    dedupeKey: string;
    sessionId: string | null;
    sessionStartKey: string | null;
    workspaceId: string | null;
    path: "builtin" | "plugin";
    now: number;
  }): Promise<"builtin" | "plugin">;
  record(input: {
    workspaceId: string | null;
    dedupeKey: string;
    deliveryId: string | null;
    receivedAt: number;
    builtin: unknown;
    plugin: unknown;
    matches: boolean;
    differences: readonly string[];
  }): Promise<void>;
  /** Compares what both paths send for work that ended; see recordEndedLinearSends. */
  recordSends?(input: { workspaceId: string; now: number }): Promise<void>;
};

export type LinearPathRouterOptions = {
  pluginOnly?: boolean;
  store: LinearPathRouterStore;
  webhookSecret: () => Promise<string | null>;
  /**
   * The secrets of the plugin's installs. A delivery signed with any of them is routed, and the
   * path that takes it checks it again with its own secret.
   */
  pluginWebhookSecrets?: () => Promise<readonly string[]>;
  /**
   * The plugin path's handler: issue intake for the Linear provider instance. Without it the
   * plugin path isn't ready, and every delivery stays on the old path whatever the switch says.
   */
  plugin?: (request: Request, workspaceId: string | null) => Promise<Response>;
  /**
   * Whether the plugin path can take this workspace's deliveries now, such as when its Linear
   * install is connected. Without it, a wired plugin path is ready for every workspace.
   */
  pluginReadyFor?: (workspaceId: string | null) => Promise<boolean>;
  now?: () => number;
};

const MAX_BODY_BYTES = 1024 * 1024;
const readBody = createBodyReader({ slots: 16 });

/**
 * Sends each `/webhooks/linear` delivery down one path. A verified delivery is claimed once for a
 * path by its repeat key, so a redelivery after a flip goes where the first one went, and every
 * delivery of a session follows the path that took the session's start. A delivery that doesn't
 * verify goes to the old handler, which refuses it.
 *
 * In watch mode the old path acts, and the plugin's reading of the same delivery is recorded
 * beside it. The watch runs the Linear provider without a session mirror, so it changes nothing.
 */
export function createLinearPathRouter(options: LinearPathRouterOptions) {
  const now = options.now ?? Date.now;
  const watchProvider = createLinearIssueProvider({
    tracker: {
      loadEpic: unavailable,
      listDeps: unavailable,
      setStatus: unavailable,
    },
    webhookSecret: options.webhookSecret,
    connection: async () => ({ connected: true }),
    now,
  });
  const watching = new Set<Promise<void>>();

  async function pluginReadyFor(workspaceId: string | null): Promise<boolean> {
    if (!options.plugin) return false;
    if (!options.pluginReadyFor) return true;
    try {
      return await options.pluginReadyFor(workspaceId);
    } catch (caught) {
      // A check that fails keeps the delivery on the old path.
      journalCaught(caught, "linear.pluginPath.ready", null);
      return false;
    }
  }

  async function route(
    request: Request,
    builtin: (request: Request) => Promise<Response>,
  ): Promise<Response> {
    const read = await readBody(request, MAX_BODY_BYTES);
    if (read instanceof Response) return read;
    const bytes: Uint8Array<ArrayBuffer> = new Uint8Array(read);
    const receivedAt = now();
    const accepted = await verified(request, bytes, receivedAt);
    if (accepted === null && options.pluginOnly) return new Response(null, { status: 401 });
    if (accepted === null) return builtin(replay(request, bytes));
    const { event, organizationId } = accepted;
    const { workspaceId, mode } = await options.store.modeFor(organizationId);
    const wanted = mode === "plugin" && (await pluginReadyFor(workspaceId)) ? "plugin" : "builtin";
    if (options.pluginOnly && wanted !== "plugin") return new Response(null, { status: 503 });
    const sessionId = event.sessionId;
    const path = await options.store.claim({
      dedupeKey: event.dedupeKey,
      sessionId,
      sessionStartKey: sessionId === null ? null : sessionCreatedKey(sessionId),
      workspaceId,
      path: wanted,
      now: receivedAt,
    });
    if (path === "plugin") {
      if (options.plugin) return options.plugin(replay(request, bytes), workspaceId);
      // The plugin took this delivery or its session before a restart that left it unregistered.
      journalCaught(
        new Error("A Linear delivery claimed by the plugin path went to the old path."),
        "linear.pluginPath.unavailable",
        null,
      );
    }
    if (options.pluginOnly) return new Response(null, { status: 409 });
    const response = await builtin(replay(request, bytes));
    if (mode === "watch") watch(request, bytes, event, response.status, workspaceId, receivedAt);
    return response;
  }

  async function verified(
    request: Request,
    bytes: Uint8Array<ArrayBuffer>,
    receivedAt: number,
  ): Promise<{ event: AcceptedLinearEvent; organizationId: string | null } | null> {
    const signature = request.headers.get("linear-signature");
    const deliveryId = request.headers.get("linear-delivery");
    if (!signature || !deliveryId) return null;
    const secrets = [
      await options.webhookSecret(),
      ...((await options.pluginWebhookSecrets?.()) ?? []),
    ];
    if (
      !secrets.some(
        (secret) => verifyLinearDelivery({ signature, secret, rawBody: bytes, now: receivedAt }).ok,
      )
    )
      return null;
    const raw = Buffer.from(bytes).toString("utf8");
    const event = parseAgentEvent(raw, deliveryId, receivedAt);
    if (event === null) return null;
    let organizationId: string | null = null;
    try {
      const payload: unknown = JSON.parse(raw);
      organizationId = isRecord(payload) ? readString(payload, "organizationId") : null;
    } catch (caught) {
      journalCaught(caught, "linear.pluginPath.organization", null);
    }
    return { event, organizationId };
  }

  function watch(
    request: Request,
    bytes: Uint8Array<ArrayBuffer>,
    event: AcceptedLinearEvent,
    status: number,
    workspaceId: string | null,
    receivedAt: number,
  ) {
    const headers: Record<string, string> = {};
    request.headers.forEach((value, name) => (headers[name.toLowerCase()] = value));
    const done = compare(watchProvider, { headers, body: bytes, receivedAtMs: receivedAt })
      .then(async (result) => {
        const builtin = builtinActs(event, status);
        const plugin = pluginActs(result, event);
        const comparison = compareLinearPaths(builtin, plugin);
        await options.store.record({
          workspaceId,
          dedupeKey: event.dedupeKey,
          deliveryId: event.deliveryId,
          receivedAt,
          builtin,
          plugin,
          matches: comparison.matches,
          differences: comparison.differences,
        });
        if (workspaceId !== null)
          await options.store.recordSends?.({ workspaceId, now: receivedAt });
      })
      .catch((caught: unknown) => journalCaught(caught, "linear.pluginPath.watch", null))
      .finally(() => watching.delete(done));
    watching.add(done);
  }

  return {
    route,
    /** Resolves when every watch comparison started so far has been recorded. */
    async settled(): Promise<void> {
      while (watching.size > 0) await Promise.all([...watching]);
    },
    /** Whether this workspace's deliveries can go to the plugin path now. */
    pluginReadyFor,
  };
}

export type LinearPathRouter = ReturnType<typeof createLinearPathRouter>;

function compare(provider: IssueProvider, request: Parameters<IssueProvider["webhook"]>[0]) {
  return provider.webhook(request);
}

function replay(request: Request, bytes: Uint8Array<ArrayBuffer>): Request {
  return new Request(request.url, {
    method: request.method,
    headers: request.headers,
    body: bytes,
  });
}

async function unavailable(): Promise<never> {
  throw new Error("The watched Linear provider reads nothing from Linear.");
}
