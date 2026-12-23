import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { ago, esc } from "./format";
import { renderMarkup } from "./theme";

const REQUESTS_PATH = "/api/mcp-connections/start-requests";
const DECIDE_PATH = "/api/mcp-connections/start-requests/decide";
const CONNECTIONS_PATH = "/api/mcp-connections";

type Pending = {
  connectionId: string;
  version: number;
  requestedAt: string;
  client: string | null;
};
type Decision = "approve" | "refuse";

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** The pending start request for one item, with the asking client's name, or null. */
function pendingFor(itemId: string, requests: unknown, connections: unknown): Pending | null {
  const listed = record(requests) && Array.isArray(requests["startRequests"]) ? requests : null;
  const found = (listed?.["startRequests"] as unknown[] | undefined)?.find(
    (entry) => record(entry) && entry["itemId"] === itemId,
  );
  if (
    !record(found) ||
    typeof found["connectionId"] !== "string" ||
    typeof found["version"] !== "number" ||
    typeof found["requestedAt"] !== "string"
  )
    return null;
  const connection =
    record(connections) && Array.isArray(connections["connections"])
      ? (connections["connections"] as unknown[]).find(
          (entry) => record(entry) && entry["id"] === found["connectionId"],
        )
      : undefined;
  const client =
    record(connection) && typeof connection["client"] === "string" && connection["client"].trim()
      ? connection["client"]
      : null;
  return {
    connectionId: found["connectionId"],
    version: found["version"],
    requestedAt: found["requestedAt"],
    client,
  };
}

/** The line a pending request shows. The client's name is untrusted: text only, in quotes. */
export function startRequestLine(pending: Pick<Pending, "client">): string {
  return pending.client === null
    ? "Start requested through an external agent"
    : `Start requested through “${pending.client}”`;
}

/**
 * Start and Dismiss for a proposed item an MCP client asked to start. The routes answer
 * who may decide; this asks for the signed-in member's own pending requests.
 */
export function createMcpStartRequest(reload: () => Promise<void>) {
  let root: HTMLElement | null = null;
  let itemId = "";
  let pending: Pending | null = null;
  let busy: Decision | null = null;
  let message = "";
  let generation = 0;
  function paint() {
    if (!root) return;
    root.hidden = pending === null && !message;
    if (root.hidden) return;
    const when = pending
      ? `<time datetime="${esc(pending.requestedAt)}">${esc(ago(pending.requestedAt, new Date().toISOString()))}</time>`
      : "";
    const buttons = pending
      ? `<div class="row wrap"><button class="btn sm primary" type="button" data-decision="approve"${busy ? ' disabled=""' : ""}>${busy === "approve" ? "Starting…" : "Start"}</button><button class="btn sm" type="button" data-decision="refuse"${busy ? ' disabled=""' : ""}>${busy === "refuse" ? "Dismissing…" : "Dismiss"}</button></div>`
      : "";
    renderMarkup(
      root,
      `<section class="issue-line-section" aria-label="Start request">${pending ? `<p data-start-request-line="">${esc(startRequestLine(pending))} <span class="muted">${when}</span></p>` : ""}${buttons}<p class="muted" role="status">${esc(message)}</p></section>`,
    );
    for (const button of root.querySelectorAll<HTMLButtonElement>("[data-decision]"))
      button.addEventListener("click", () => void decide(button.dataset["decision"] as Decision));
  }
  async function load(target: string) {
    const asked = ++generation;
    try {
      const [requests, connections] = await Promise.all(
        [REQUESTS_PATH, CONNECTIONS_PATH].map((path) =>
          fetch(path, { cache: "no-store" }).then((response) =>
            response.ok ? (response.json() as Promise<unknown>) : null,
          ),
        ),
      );
      if (asked !== generation) return;
      pending = pendingFor(target, requests, connections);
    } catch (caught) {
      journalCaught(caught, "mcp-start-request.load", target);
      if (asked === generation) pending = null;
    }
    paint();
  }
  async function decide(decision: Decision) {
    if (busy || !itemId || !pending) return;
    const target = itemId;
    const waiting = pending;
    busy = decision;
    message = "";
    paint();
    try {
      const response = await fetch(DECIDE_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) },
        body: JSON.stringify({
          itemId: target,
          connectionId: waiting.connectionId,
          version: waiting.version,
          requestedAt: waiting.requestedAt,
          decision,
        }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok)
        throw new Error(
          record(body) && typeof body["error"] === "string"
            ? body["error"]
            : "The decision failed. Refresh and try again.",
        );
      if (target === itemId) {
        pending = null;
        message = decision === "approve" ? "Start approved." : "Start request dismissed.";
      }
      busy = null;
      await reload();
    } catch (caught) {
      journalCaught(caught, "mcp-start-request.decide", target);
      if (target === itemId)
        message = caught instanceof Error ? caught.message : "The decision failed. Try again.";
    } finally {
      busy = null;
      paint();
    }
  }
  return {
    /** Resolves once the pending request has been read and painted. */
    mount(
      element: HTMLElement,
      engineUrl: string | null,
      source: string | undefined,
    ): Promise<void> {
      root = element;
      const local =
        engineUrl !== null && new URL(engineUrl).origin === location.origin && source === "live";
      const selected = local ? (element.dataset["workItem"] ?? "") : "";
      if (selected !== itemId) {
        itemId = selected;
        pending = null;
        message = "";
        generation += 1;
      }
      paint();
      return itemId && !busy ? load(itemId) : Promise.resolve();
    },
  };
}
