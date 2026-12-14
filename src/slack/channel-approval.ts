import { readSlackAgentGate } from "../config";
import {
  auditWorkspaceAccessSteps,
  lockSettingSteps,
  lockSlackStatusSteps,
  readSettingSteps,
  updateSettingSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  type Db,
  type Q,
  type Steps,
} from "../db";
import { isWorkspaceAdmin, requestWorkspaceSessionSteps, validWorkspaceCsrf } from "../workspace";
import { slackChannelKey } from "./actor";
import { slackCaller, slackChannelAudience } from "./api";
import { createSlackAuth, installedSlackTokenSteps, type SlackFetch } from "./oauth";
import { installationSteps } from "./threads";

const PATH = "/api/workspaces/slack/channel";
const CHANNEL = /^C[A-Z0-9]{2,31}$/;

type Binding = { teamId?: string; channelId?: string; generation?: number; revision?: number };

export function createSlackChannelApproval(options: {
  store: Db;
  home: string;
  origin: string;
  env?: Record<string, string | undefined>;
  fetch?: SlackFetch;
  now?: () => number;
}) {
  const { store, home } = options;
  const now = options.now ?? Date.now;
  const slackFetch = options.fetch ?? fetch;
  const origin = new URL(options.origin).origin;

  function* currentSteps(q: Q, workspaceId: string) {
    const token = yield* installedSlackTokenSteps(q, home, workspaceId);
    const install = token && (yield* installationSteps(q, home, token.teamId));
    const binding = parsed(yield* readSettingSteps(q, slackChannelKey(workspaceId)));
    return { install: install?.workspaceId === workspaceId ? install : null, binding };
  }

  return async (request: Request): Promise<Response | null> => {
    if (new URL(request.url).pathname !== PATH) return null;
    if (!["GET", "PUT", "DELETE"].includes(request.method))
      return json({ error: "Method not allowed." }, 405);
    const access = await store.run((q) => requestWorkspaceSessionSteps(q, request, now()));
    if (!access) return json({ error: "Sign in to Paws." }, 401);
    if (!(await readSlackAgentGate(home)).enabled) return json({ error: "Not found" }, 404);
    const { workspaceId, userId } = access.principal;
    const member = await store.run((q) => workspaceMemberSteps(q, workspaceId, userId));
    const unsafe = request.method !== "GET";
    if (
      !workspaceMemberUsable(member) ||
      !isWorkspaceAdmin(member.role) ||
      (unsafe &&
        (request.headers.get("origin") !== origin || !validWorkspaceCsrf(request, access.session)))
    ) {
      const denied = { workspaceId, userId, action: "access.denied", subject: PATH, now: now() };
      await store.run((q) => auditWorkspaceAccessSteps(q, denied));
      return json({ error: "Only a workspace admin can approve the Slack channel." }, 403);
    }
    const audit = (q: Q, action: string, binding: Binding) =>
      auditWorkspaceAccessSteps(q, {
        workspaceId,
        userId,
        action,
        subject: `slack:${binding.teamId}:${binding.channelId}`,
        now: now(),
      });

    if (request.method === "GET") {
      const { install, binding } = await store.run((q) => currentSteps(q, workspaceId));
      return json(view(install, binding));
    }

    if (request.method === "DELETE") {
      const removed = await store.transaction(function* (q): Steps<boolean> {
        yield* lockSlackStatusSteps(q, slackChannelKey(workspaceId));
        const binding = parsed(yield* readSettingSteps(q, slackChannelKey(workspaceId)));
        if (!binding?.channelId) return false;
        const revoked = JSON.stringify({ revision: (binding.revision ?? 0) + 1 });
        yield* updateSettingSteps(q, slackChannelKey(workspaceId), () => revoked, now());
        yield* audit(q, "slack.channel_revoked", binding);
        return true;
      });
      return json({ removed });
    }

    const body = (await request.json().catch(() => null)) as { channelId?: unknown } | null;
    const channelId = typeof body?.channelId === "string" ? body.channelId : "";
    if (!CHANNEL.test(channelId)) return json({ error: "Name a public Slack channel ID." }, 400);
    const before = await store.run((q) => currentSteps(q, workspaceId));
    const install = before.install;
    if (!install) return json({ error: "Connect Slack to this workspace first." }, 409);
    if (refused(before.binding, install.generation, channelId))
      return json({ error: "Another channel is already approved. Revoke it first." }, 409);
    const auth = createSlackAuth({
      home,
      db: store,
      fetch: slackFetch,
      workspaceId,
      ...(options.env ? { env: options.env } : {}),
    });
    const audience = await auth
      .ensureFresh()
      .then((token) =>
        slackChannelAudience(
          slackCaller(slackFetch, token),
          { teamId: install.teamId, channelId },
          AbortSignal.timeout(10_000),
        ),
      )
      .catch(() => null);
    if (!audience) return json({ error: "Slack could not be reached. Try again." }, 502);
    if (audience.kind !== "public" || audience.botMember !== true)
      return json(
        { error: "Choose an internal public channel and invite the Paws bot to it first." },
        422,
      );

    return store.transaction(function* (q): Steps<Response> {
      yield* lockSlackStatusSteps(q, slackChannelKey(workspaceId));
      const after = yield* currentSteps(q, workspaceId);
      const current = after.install;
      if (current?.teamId !== install.teamId || current.generation !== install.generation)
        return json({ error: "Slack was reinstalled while checking. Try again." }, 409);
      const stored = after.binding;
      if (refused(stored, install.generation, channelId))
        return json({ error: "Another channel is already approved. Revoke it first." }, 409);
      if (approved(stored, install.generation, channelId)) return json(view(current, stored));
      const binding = {
        teamId: install.teamId,
        channelId,
        generation: install.generation,
        revision: (stored?.revision ?? 0) + 1,
      };
      yield* updateSettingSteps(q, slackChannelKey(workspaceId), () => JSON.stringify(binding));
      yield* audit(q, "slack.channel_admitted", binding);
      return json(view(current, binding));
    });
  };
}

// The approval while it matches the live installation's team and generation; `lock` holds it.
export function* liveSlackChannelSteps(q: Q, home: string, workspaceId: string, lock = false) {
  if (lock) yield* lockSettingSteps(q, slackChannelKey(workspaceId));
  const token = yield* installedSlackTokenSteps(q, home, workspaceId);
  const install = token && (yield* installationSteps(q, home, token.teamId));
  const binding = parsed(yield* readSettingSteps(q, slackChannelKey(workspaceId)));
  if (install?.workspaceId !== workspaceId || !binding?.channelId) return null;
  if (binding.teamId !== install.teamId || binding.generation !== install.generation) return null;
  const { teamId, generation } = install;
  return { teamId, channelId: binding.channelId, generation, revision: binding.revision ?? 0 };
}

const parsed = (value: string | null) => (value === null ? null : (JSON.parse(value) as Binding));

const approved = (binding: Binding | null, generation: number, channelId: string) =>
  binding?.generation === generation && binding.channelId === channelId;

const refused = (binding: Binding | null, generation: number, channelId: string) =>
  !!binding?.channelId && binding.generation === generation && binding.channelId !== channelId;

function view(install: { teamId: string; generation: number } | null, binding: Binding | null) {
  const channel =
    binding?.channelId && binding.teamId
      ? {
          teamId: binding.teamId,
          channelId: binding.channelId,
          revision: binding.revision ?? 0,
          current: install?.teamId === binding.teamId && install.generation === binding.generation,
        }
      : null;
  return { installed: install ? { teamId: install.teamId } : null, channel };
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}
