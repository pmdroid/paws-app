import { Square, Pause, Play } from "lucide-react";
import { issueIcon } from "./issue-icons";
import { journalCaught } from "../journal";
import { renderMarkup } from "./theme";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";

const LABELS: Record<string, string> = {
  pause: "Pause item",
  resume: "Resume item",
  resume_now: "Resume now",
  clear_stuck_agent: "Clear stuck agent",
};

export async function sendExecutionControl(
  target: string,
  action: string,
  snapshot: { workItemId?: string; version?: number },
) {
  const response = await fetch("/api/execution-controls", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) },
    body: JSON.stringify({ itemId: target, action, ...snapshot }),
  });
  const body: unknown = await response.json();
  if (!response.ok)
    throw new Error(
      typeof body === "object" && body && "error" in body && typeof body.error === "string"
        ? body.error
        : "The action failed. Refresh and try again.",
    );
  return typeof body === "object" && body !== null && "queued" in body && body.queued === true;
}

export function createExecutionControls(reload: () => Promise<void>) {
  let root: HTMLElement | null = null;
  let itemId = "";
  /* Why: The delegation and version the page shows; a POST names both so the server can refuse a
   * stale one.
   */
  let workItemId = "";
  let shownVersion: number | null = null;
  let generation = 0;
  let actions: string[] = [];
  let pending = "";
  let message = "";
  let notice = "";
  let confirming = false;
  let painted = "";
  const none = new Map<string, string>();
  function paint() {
    if (!root) return;
    root.hidden = actions.length === 0 && !notice;
    if (root.hidden) return;
    const detailed = root.closest('.issue-layout[data-issue-view="detailed"]') !== null;
    const label = (action: string) => {
      if (detailed && action === "pause") return issueIcon(Pause) + "Pause";
      if (detailed && action === "resume") return issueIcon(Play) + "Resume";
      return LABELS[action];
    };
    const html = `<div class="row wrap" aria-label="Item execution controls" aria-busy="${Boolean(pending)}">${actions
      .filter((action) => action !== "stop")
      .map(
        (action) =>
          `<button class="btn sm" type="button" data-control="${action}"${pending ? ' disabled=""' : ""}>${pending === action ? `${action === "pause" ? "Pausing" : action === "clear_stuck_agent" ? "Clearing" : "Resuming"}…` : label(action)}</button>`,
      )
      .join(
        "",
      )}${actions.includes("stop") ? `<details${confirming ? ' open=""' : ""}><summary class="btn sm">${detailed ? issueIcon(Square) + (root.dataset["starting"] === "true" ? "Cancel run" : "Stop agent") : actions.includes("resume_now") ? "Stop" : "Stop this item"}</summary><p>${root.dataset["starting"] === "true" ? "Cancel this run before the agent starts?" : "Stop this item and keep its branch?"}</p><button class="btn sm" type="button" data-control="stop"${pending ? ' disabled=""' : ""}>${pending === "stop" ? "Stopping…" : "Confirm stop"}</button></details>` : ""}</div>${notice ? `<p class="muted">${esc(notice)}</p>` : ""}<p class="muted" role="status">${esc(message)}</p>`;
    if (painted === html) return;
    painted = html;
    renderMarkup(root, html);
    root.querySelector("details")?.addEventListener("toggle", (event) => {
      confirming = (event.currentTarget as HTMLDetailsElement).open;
    });
    for (const button of root.querySelectorAll<HTMLButtonElement>("[data-control]"))
      button.addEventListener("click", () => void submit(button.dataset["control"]!));
  }
  async function submit(action: string) {
    if (pending || !itemId) return;
    const target = itemId;
    const snapshot = {
      ...(workItemId ? { workItemId } : {}),
      ...(shownVersion === null ? {} : { version: shownVersion }),
    };
    const acceptedGeneration = generation;
    pending = action;
    message = "";
    paint();
    try {
      await sendExecutionControl(target, action, snapshot);
      if (acceptedGeneration === generation) {
        message =
          action === "stop"
            ? "Item stopped."
            : action === "pause"
              ? "Item paused."
              : action === "resume_now"
                ? "Paws is trying the agent again."
                : action === "clear_stuck_agent"
                  ? "Paws will continue with the waiting replies."
                  : "Item resumed.";
        actions = [];
        notice = "";
      }
      pending = "";
      await reload();
    } catch (error) {
      journalCaught(error, "execution-controls.submit.fetch", itemId);
      if (acceptedGeneration === generation)
        message = error instanceof Error ? error.message : "The action failed. Try again.";
    } finally {
      pending = "";
      paint();
    }
  }
  return {
    mount(element: HTMLElement, engineUrl: string | null, source: string | undefined) {
      if (root !== element) painted = "";
      root = element;
      const selected = element.dataset["item"] ?? "";
      const selectedWorkItem = element.dataset["workItem"] ?? "";
      const local =
        engineUrl !== null && new URL(engineUrl).origin === location.origin && source === "live";
      if (!local || selected !== itemId || selectedWorkItem !== workItemId) {
        generation += 1;
        actions = [];
        message = "";
        notice = "";
        confirming = false;
        itemId = local ? selected : "";
        workItemId = local ? selectedWorkItem : "";
      }
      const shown = Number(element.dataset["version"]);
      shownVersion =
        element.dataset["version"] !== undefined && Number.isSafeInteger(shown) ? shown : null;
      if (local && itemId && !pending && element.dataset["noControls"] !== undefined) {
        generation += 1;
        actions = [];
        notice = "";
      }
      paint();
      if (!local || !itemId || pending || element.dataset["noControls"] !== undefined) return;
      const version = element.dataset["version"];
      const cacheKey = workItemId || itemId;
      if (version !== undefined && none.get(cacheKey) === version) return;
      const target = itemId;
      const requestedGeneration = ++generation;
      void fetch(`/api/execution-controls?itemId=${encodeURIComponent(target)}`, {
        cache: "no-store",
      })
        .then(async (response) => (response.ok ? (response.json() as Promise<unknown>) : null))
        .then((body) => {
          if (requestedGeneration !== generation) return;
          actions =
            typeof body === "object" &&
            body !== null &&
            "available" in body &&
            body.available === true &&
            "actions" in body &&
            Array.isArray(body.actions)
              ? body.actions.filter((action): action is string =>
                  ["stop", "pause", "resume", "resume_now", "clear_stuck_agent"].includes(action),
                )
              : [];
          notice =
            typeof body === "object" &&
            body !== null &&
            "notice" in body &&
            typeof body.notice === "string"
              ? body.notice
              : "";
          if (
            version !== undefined &&
            actions.length === 0 &&
            !notice &&
            typeof body === "object" &&
            body !== null &&
            "available" in body &&
            body.available === true
          )
            none.set(cacheKey, version);
          else none.delete(cacheKey);
          paint();
        })
        .catch((caughtError1) => {
          journalCaught(caughtError1, "execution-controls.mount.then", itemId);
          if (requestedGeneration === generation) {
            actions = [];
            paint();
          }
        });
    },
  };
}
