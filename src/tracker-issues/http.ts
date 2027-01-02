import type { Db } from "../db";
import { ContractResponseError, readBody, send } from "../http-contract";
import { journalCaught } from "../journal";
import { PLACE_CHANGED, saveChoiceSteps } from "./choice";
import { newIssuePlaceContracts as routes } from "./http-contracts";
import type { NewIssuePlaces } from "./places";

export const NEW_ISSUE_PLACE_PATH = routes.read.path;
const ASK_MS = 15_000;

type Principal = { workspaceId: string; userId: string; role: string };

export async function handleNewIssuePlace(
  request: Request,
  options: {
    store: Db;
    places: NewIssuePlaces;
    principal: Principal;
    now?: () => number;
  },
): Promise<Response> {
  const { store, places, principal } = options;
  const write = request.method === "PUT";
  const contract = write ? routes.save : routes.read;
  if (principal.role !== "admin")
    return send(contract, 403, { error: "Workspace admin required." });
  if (!write && request.method !== "GET")
    return send(contract, 405, { error: "Method not allowed." });
  const edit = write ? await readBody(routes.save, request, 8192).catch(() => null) : null;
  if (write && !edit) return send(contract, 400, { error: "Choose a place for new issues." });
  const source = edit?.source ?? new URL(request.url).searchParams.get("source") ?? "";
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(ASK_MS)]);
    const offered = await places.offered(principal.workspaceId, source, signal);
    if (!edit) return send(contract, 200, offered);
    const place = offered?.places.find(({ id }) => id === edit.placeId) ?? null;
    if (!offered || offered.connection !== edit.connection || (edit.placeId !== null && !place))
      return send(contract, 409, { error: PLACE_CHANGED });
    const { connection, expectedRevision } = edit;
    const saved = await store.transaction((q) =>
      saveChoiceSteps(
        q,
        principal,
        { source, connection, place, expectedRevision },
        places.running,
        options.now?.() ?? Date.now(),
      ),
    );
    if ("error" in saved) return send(contract, saved.status, { error: saved.error });
    return send(contract, 200, saved);
  } catch (error) {
    if (error instanceof ContractResponseError) throw error;
    journalCaught(error, "newIssuePlace", null);
    return send(contract, 503, {
      error: "The tracker doesn't answer. Check its connection and try again.",
    });
  }
}
