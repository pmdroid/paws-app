import type { Db } from "../db";
import type { WorkspacePrincipal } from "../workspace";
import {
  dismissProposedWork,
  startProposedWork,
  type DecisionRefusal,
  type ReadRepositoryAccess,
} from "./approval";

export const WORK_START_PATH = "/api/work/start";
export const WORK_DISMISS_PATH = "/api/work/dismiss";

const MAX_BODY = 4096;

const STATUS: Record<DecisionRefusal["reason"], number> = {
  invalid: 400,
  actor: 403,
  not_found: 404,
  not_proposed: 409,
  approval: 409,
  changed: 409,
  repository: 409,
  github: 503,
};

export type WorkStartHttpOptions = {
  store: Db;
  principal: WorkspacePrincipal;
  /** Unset when Paws has no GitHub App: a start of work with a repository is then refused. */
  readRepository?: ReadRepositoryAccess;
  now?: () => number;
};

async function body(request: Request): Promise<{ itemId: string; version?: number } | null> {
  if (!request.headers.get("content-type")?.startsWith("application/json")) return null;
  const text = await request.text();
  if (text.length > MAX_BODY) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { itemId, version, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || typeof itemId !== "string" || itemId.length > 100)
    return null;
  if (version === undefined) return { itemId };
  return typeof version === "number" && Number.isSafeInteger(version) ? { itemId, version } : null;
}

/**
 * `POST /api/work/start` and `POST /api/work/dismiss`: a signed-in person starts or dismisses a
 * proposed work item from its page. The server has already checked the session cookie, the origin
 * and the CSRF token, so an MCP access token alone never reaches this handler.
 */
export async function handleWorkStartRequest(
  request: Request,
  options: WorkStartHttpOptions,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (path !== WORK_START_PATH && path !== WORK_DISMISS_PATH) return null;
  if (request.method !== "POST") return Response.json({ error: "Use POST." }, { status: 405 });
  const parsed = await body(request);
  if (parsed === null)
    return Response.json({ error: "Send the itemId and version as JSON." }, { status: 400 });
  const input = {
    actor: { workspaceId: options.principal.workspaceId, userId: options.principal.userId },
    itemId: parsed.itemId,
    wayIn: "dashboard" as const,
    ...(parsed.version !== undefined ? { expectedVersion: parsed.version } : {}),
    now: (options.now ?? Date.now)(),
  };
  const unreadable: ReadRepositoryAccess = async () => {
    throw new Error("GitHub App access is not configured.");
  };
  const result =
    path === WORK_START_PATH
      ? await startProposedWork(options.store, {
          ...input,
          readRepository: options.readRepository ?? unreadable,
        })
      : await dismissProposedWork(options.store, input);
  const headers = { "cache-control": "no-store" };
  if (!result.ok)
    return Response.json(
      { error: result.refusal.message },
      { status: STATUS[result.refusal.reason], headers },
    );
  return Response.json({ itemId: result.item.id, state: result.item.state }, { headers });
}
