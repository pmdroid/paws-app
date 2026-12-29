import { send, readBody } from "../http-contract";
import { resourceContracts as routes } from "./http-contracts";
import { journalCaught } from "../journal";
import { isWorkspaceAdmin } from "../workspace";
import { localRequest, sameToken } from "./handler";

export const STORAGE_USAGE_PATH = "/api/settings/storage-usage";
export const STORAGE_USAGE_REFRESH_PATH = "/api/settings/storage-usage/refresh";

export type StorageUsageSettingsOptions = {
  usage: {
    read(): Promise<unknown>;
    refresh(): Promise<void> | null;
    refreshMachine?(machine: string): Promise<"started" | "busy" | "unavailable">;
  };
  csrfToken: string;
  trustedOrigin?: string;
  role?: string;
};

export async function handleStorageUsageRequest(
  request: Request,
  options: StorageUsageSettingsOptions,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (path !== STORAGE_USAGE_PATH && path !== STORAGE_USAGE_REFRESH_PATH) return null;
  const op = path === STORAGE_USAGE_PATH ? routes.usage : routes.refresh;
  if (!localRequest(request, options.trustedOrigin))
    return send(op, 403, { error: "Storage usage is only available on the local Paws origin" });
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return send(op, 403, { error: "Only workspace admins can see storage usage." });
  const method = path === STORAGE_USAGE_PATH ? "GET" : "POST";
  if (request.method !== method) return send(op, 405, { error: "Method not allowed" });
  if (method === "GET") {
    try {
      return send(op, 200, await options.usage.read());
    } catch (error) {
      journalCaught(error, "storage-usage.read", null);
      return send(op, 503, { error: "Storage usage could not be read" });
    }
  }
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return send(op, 403, { error: "CSRF token missing" });
  let machine: unknown;
  try {
    const text = await request.text();
    if (text.trim())
      machine = (
        await readBody(
          routes.refresh,
          new Request(request.url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: text,
          }),
          Buffer.byteLength(text),
        )
      ).machine;
  } catch {
    return send(op, 400, { error: "The request body must be JSON." });
  }
  if (machine !== undefined && (typeof machine !== "string" || !options.usage.refreshMachine))
    return send(op, 400, { error: "machine must name the server or a runner." });
  const outcome =
    machine === undefined
      ? options.usage.refresh() === null
        ? "busy"
        : "started"
      : await options.usage.refreshMachine!(machine);
  if (outcome === "busy") return send(op, 409, { error: "A storage scan is already running." });
  if (outcome === "unavailable")
    return send(op, 404, { error: "That runner is offline or too old to report its storage." });
  return send(op, 202, { started: true });
}
