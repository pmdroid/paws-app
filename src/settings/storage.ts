import { send, readBody, ContractBodyError } from "../http-contract";
import { resourceContracts as routes } from "./resources";
import {
  closeoutLogRetentionDays,
  deletesUploadedEvidence,
  saveCloseoutLogRetentionDays,
  saveDeletesUploadedEvidence,
  type Db,
} from "../db";
import { journalCaught } from "../journal";
import {
  checkRunnerStorageSettings,
  RunnerStorageEnvironmentError,
  RunnerStorageSettingsError,
  runnerStorageSettings,
  saveRunnerStorageSettings,
} from "../runner-transcript-config";
import { isWorkspaceAdmin } from "../workspace";
import { localRequest, sameToken } from "./handler";

export const STORAGE_SETTINGS_PATH = "/api/settings/storage";
export const STORAGE_CHECK_PATH = "/api/settings/storage/check";

export type StorageSettingsOptions = {
  home: string;
  csrfToken: string;
  trustedOrigin?: string;
  role?: string;
  audit: (action: string, subject: string) => Promise<void>;
  objects?: Parameters<typeof checkRunnerStorageSettings>[2];
  store?: Db;
  now?: () => number;
};

const MAX_RETENTION_DAYS = 3650;
const validRetentionDays = (days: unknown) =>
  Number.isInteger(days) && (days as number) >= 0 && (days as number) <= MAX_RETENTION_DAYS;

export async function handleStorageSettingsRequest(
  request: Request,
  options: StorageSettingsOptions,
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (path !== STORAGE_SETTINGS_PATH && path !== STORAGE_CHECK_PATH) return null;
  const op =
    path === STORAGE_CHECK_PATH
      ? routes.check
      : request.method === "PUT"
        ? routes.saveStorage
        : routes.storage;
  if (!localRequest(request, options.trustedOrigin))
    return send(op, 403, { error: "Storage settings are only available on the local Paws origin" });
  if (options.role !== undefined && !isWorkspaceAdmin(options.role))
    return send(op, 403, { error: "Only workspace admins can manage storage." });
  const method = path === STORAGE_CHECK_PATH ? "POST" : request.method === "GET" ? "GET" : "PUT";
  if (request.method !== method) return send(op, 405, { error: "Method not allowed" });
  let before: ReturnType<typeof runnerStorageSettings>;
  try {
    before = runnerStorageSettings(options.home);
  } catch (error) {
    journalCaught(error, "storage.handleStorageSettingsRequest.read", null);
    return send(op, 503, { error: "Storage settings could not be read" });
  }
  const retention = async () =>
    options.store
      ? {
          closeoutLogRetentionDays: await closeoutLogRetentionDays(options.store),
          deleteUploadedEvidence: await deletesUploadedEvidence(options.store),
        }
      : {};
  if (method === "GET") return send(op, 200, { ...before, ...(await retention()) });
  if (!sameToken(request.headers.get("x-paws-csrf"), options.csrfToken))
    return send(op, 403, { error: "CSRF token missing" });
  let body: unknown;
  try {
    body =
      method === "POST" && request.headers.get("content-type") === null
        ? undefined
        : await readBody(
            method === "POST" ? routes.check : routes.saveStorage,
            request,
            128 * 1024,
          );
  } catch (error) {
    if (error instanceof ContractBodyError && error.issues.length)
      return send(op, 400, { error: "Invalid storage settings: body." });
    journalCaught(error, "storage.handleStorageSettingsRequest.body", null);
    return send(op, 400, { error: "Expected a JSON body of at most 128 KiB" });
  }
  const {
    closeoutLogRetentionDays: days,
    deleteUploadedEvidence: deleteUploaded,
    ...storage
  }: Record<string, unknown> = method === "PUT" && body !== null && typeof body === "object"
    ? { ...body }
    : {};
  const kept = days !== undefined || deleteUploaded !== undefined;
  if (kept) {
    if (!options.store) return send(op, 404, { error: "Retention settings are not available" });
    if (deleteUploaded !== undefined && typeof deleteUploaded !== "boolean")
      return send(op, 400, { error: "deleteUploadedEvidence must be true or false." });
    if (days !== undefined && !validRetentionDays(days))
      return send(op, 400, {
        error: `closeoutLogRetentionDays must be a whole number from 0 to ${MAX_RETENTION_DAYS}.`,
      });
    body = storage;
  }
  const retentionOnly = kept && Object.keys(storage).length === 0;
  let refusal: string | null = null;
  let restartRequired = false;
  try {
    if (method === "POST") {
      await checkRunnerStorageSettings(options.home, body, options.objects);
      return send(op, 200, { ok: true });
    }
    if (!retentionOnly)
      restartRequired = await saveRunnerStorageSettings(options.home, body).catch((error) => {
        if (!(error instanceof RunnerStorageEnvironmentError)) throw error;
        refusal = error.message;
        return false;
      });
    if (days !== undefined) {
      await saveCloseoutLogRetentionDays(
        options.store!,
        days as number,
        (options.now ?? Date.now)(),
      );
      await options.audit(
        "settings.storage",
        `Set Closeout log retention: ${days === 0 ? "keep forever" : `${days} days`}`,
      );
    }
    if (
      typeof deleteUploaded === "boolean" &&
      deleteUploaded !== (await deletesUploadedEvidence(options.store!))
    ) {
      await saveDeletesUploadedEvidence(
        options.store!,
        deleteUploaded,
        (options.now ?? Date.now)(),
      );
      await options.audit(
        "settings.storage",
        deleteUploaded
          ? "Delete copies that are on the pull request: on"
          : "Delete copies that are on the pull request: off",
      );
    }
    if (refusal !== null && (body as { kind?: unknown }).kind === "local")
      return send(op, 409, { error: refusal });
    if (retentionOnly) return send(op, 200, { ...before, ...(await retention()) });
  } catch (error) {
    if (error instanceof RunnerStorageSettingsError) return send(op, 400, { error: error.message });
    journalCaught(error, "storage.handleStorageSettingsRequest.apply", null);
    if (method === "POST")
      return send(op, 200, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    return send(op, 503, { error: "Storage settings could not be saved" });
  }
  const after = runnerStorageSettings(options.home);
  const secret = (body as { secretAccessKey?: unknown }).secretAccessKey;
  await options.audit(
    "settings.storage",
    after.kind === "local"
      ? "Set storage: local"
      : `Set storage: S3 bucket ${after.bucket} at ${after.endpoint} (${after.region}), secret access key ${secret === undefined ? "kept" : "replaced"}`,
  );
  if (refusal !== null) return send(op, 409, { error: refusal });
  return send(op, 200, { ...after, ...(await retention()), restartRequired });
}
