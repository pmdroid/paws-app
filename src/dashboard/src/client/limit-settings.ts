import { journalCaught } from "../journal";
import type { AgentSettings } from "../agent-settings";
import { loadDetail, loadFailed, settingsRequest } from "./agent-settings";
import { readCsrfToken } from "./csrf";
import {
  focusFirstProblem,
  limitRequest,
  limitRow,
  limitText,
  showLimitProblems,
} from "./limit-fields";
import { paintSaveBar, type SaveBarState } from "./settings-save-bar";
import { renderMarkup } from "./theme";
import { settingsChoice, settingsSection } from "./ui/design-markup";

const TIME_LIMITS_PATH = "/api/settings/time-limits";
const START_TIMEOUT_DEFAULT = 24;
const START_TIMEOUT_MAX = 720;
const OWNER_CAP_MAX = 1000;
const MINUTES_MAX = 7 * 24 * 60;

type QueueSettings = { startTimeoutHours: number; maxRunningPerOwner: number | null };
/** Only the implementation stage has a time limit; fix rounds and Closeout are not limited. */
export type TimeLimitSettings = {
  configured: boolean;
  default: { implementationMinutes: number };
  unset: { implementationMinutes: number };
};
/** The two settings resources this page edits together. */
type Stored = { queue: QueueSettings; time: TimeLimitSettings };
type Part = keyof Stored;
type Draft = { startTimeout: string; ownerCap: string; minutes: string; unlimited: boolean };
export type LimitView = {
  stored: { [P in Part]: Stored[P] | null };
  draft: Draft;
  loadErrors: Partial<Record<Part, string>>;
  denied: Partial<Record<Part, boolean>>;
  busy: string | null;
  error: string | null;
  saved: string | null;
};

const PARTS: Part[] = ["queue", "time"];
const NAMES: Record<Part, { title: string; resource: string; sentence: string }> = {
  queue: { title: "Queue", resource: "queue settings", sentence: "Queue settings" },
  time: { title: "Time limits", resource: "time limits", sentence: "Time limits" },
};

export function limitView(): LimitView {
  return {
    stored: { queue: null, time: null },
    draft: { startTimeout: "", ownerCap: "", minutes: "", unlimited: false },
    loadErrors: {},
    denied: {},
    busy: null,
    error: null,
    saved: null,
  };
}

function partDraft<P extends Part>(part: P, stored: Stored[P]): Partial<Draft> {
  if (part === "queue") {
    const { startTimeoutHours, maxRunningPerOwner } = stored as QueueSettings;
    return {
      startTimeout: String(startTimeoutHours),
      ownerCap: maxRunningPerOwner === null ? "" : String(maxRunningPerOwner),
    };
  }
  const minutes = (stored as TimeLimitSettings).default.implementationMinutes;
  return { minutes: minutes === 0 ? "" : String(minutes), unlimited: minutes === 0 };
}

export function storeLimits<P extends Part>(view: LimitView, part: P, stored: Stored[P]): void {
  Object.assign(view.stored, { [part]: stored });
  Object.assign(view.draft, partDraft(part, stored));
}

function changed(view: LimitView, part: Part): boolean {
  const stored = view.stored[part];
  if (!stored) return false;
  const before = { ...view.draft, ...partDraft(part, stored) };
  if (part === "time" && view.draft.unlimited) return !before.unlimited;
  return (Object.keys(before) as (keyof Draft)[]).some((key) => before[key] !== view.draft[key]);
}

const wholeNumber = (text: string, max: number) =>
  /^\d+$/.test(text) && Number(text) >= 1 && Number(text) <= max;

export function limitProblems({ stored, draft }: LimitView): Record<string, string | undefined> {
  return {
    "queue-start-timeout":
      stored.queue && !wholeNumber(draft.startTimeout, START_TIMEOUT_MAX)
        ? `Enter a whole number of hours from 1 to ${START_TIMEOUT_MAX}.`
        : undefined,
    "queue-owner-cap":
      stored.queue && draft.ownerCap !== "" && !wholeNumber(draft.ownerCap, OWNER_CAP_MAX)
        ? `Enter a whole number from 1 to ${OWNER_CAP_MAX}, or leave it empty for no limit.`
        : undefined,
    "time-default-implementation":
      stored.time && !draft.unlimited && !wholeNumber(draft.minutes, MINUTES_MAX)
        ? `Enter whole minutes from 1 to ${MINUTES_MAX}.`
        : undefined,
  };
}

const hasProblem = (view: LimitView) => Object.values(limitProblems(view)).some(Boolean);

function queueRows({ draft }: LimitView): string {
  return (
    limitRow(
      "Start timeout",
      "Hold an issue this long before it counts as not started. Paws then fails it, and delegating it again retries.",
      {
        id: "queue-start-timeout",
        name: "queue-start-timeout",
        value: draft.startTimeout,
        unit: "hours",
        min: 1,
        max: START_TIMEOUT_MAX,
        step: 1,
        required: true,
        hint: `Default ${START_TIMEOUT_DEFAULT} hours`,
      },
    ) +
    limitRow(
      "Running at once per person or project",
      "Caps parallel work for one owner. Free runners take turns between the people and projects with queued work.",
      {
        id: "queue-owner-cap",
        name: "queue-owner-cap",
        value: draft.ownerCap,
        unit: "issues",
        min: 1,
        max: OWNER_CAP_MAX,
        step: 1,
        hint: "Default no limit (empty)",
      },
    )
  );
}

function timeRows({ draft, stored }: LimitView): string {
  return limitRow(
    "Implementation",
    "Stop the implementation stage after this much active work and ask a person whether to continue.",
    {
      id: "time-default-implementation",
      name: "time-default-implementation",
      value: draft.minutes,
      unit: "min",
      min: 1,
      max: MINUTES_MAX,
      step: 1,
      disabled: draft.unlimited,
      hint: `Default ${stored.time!.unset.implementationMinutes}`,
    },
    settingsChoice({
      kind: "checkbox",
      id: "time-default-implementation-unlimited",
      name: "time-default-implementation-unlimited",
      label: "No time limit",
      defaultChecked: draft.unlimited,
    }),
  );
}

function section(view: LimitView, part: Part): string {
  if (view.denied[part]) return "";
  const { title, resource } = NAMES[part];
  const error = view.loadErrors[part];
  const body = view.stored[part]
    ? part === "queue"
      ? queueRows(view)
      : timeRows(view)
    : error === undefined
      ? `<p class="settings-empty" role="status">Loading ${resource}…</p>`
      : loadFailed(resource, `data-limits-reload="${part}"`, error);
  return `${settingsSection(title)}${body}`;
}

export function renderLimitSettings(view: LimitView): string {
  return `<form id="limits-settings-form" novalidate>${PARTS.map((part) => section(view, part)).join("")}</form>`;
}

export function limitSaveBar(view: LimitView): SaveBarState | null {
  if (!view.stored.queue && !view.stored.time) return null;
  return { busy: view.busy, error: view.error, saved: view.saved };
}

const readQueue = ({ queue }: AgentSettings): QueueSettings => ({
  startTimeoutHours: queue?.startTimeoutHours ?? START_TIMEOUT_DEFAULT,
  maxRunningPerOwner: queue?.maxRunningPerOwner ?? null,
});

export function createLimitSettings(onQueueSaved: () => void = () => {}): {
  mount(root: HTMLElement | null, engine: string | null): void;
} {
  let root: HTMLElement | null = null;
  let engine: string | null = null;
  let generation = 0;
  let view = limitView();
  const loading = new Set<Part>();

  const paintBar = () => paintSaveBar("limits", limitSaveBar(view));
  const paint = () => {
    if (!root) return;
    // The draft holds every edit, so the markup never has to be patched from the old inputs.
    renderMarkup(root, renderLimitSettings(view), { preserveEdits: false });
    showLimitProblems(root, limitProblems(view));
    paintBar();
  };

  const read = async (part: Part, from: string): Promise<Stored[Part]> =>
    part === "queue"
      ? readQueue(await settingsRequest<AgentSettings>(from, "GET"))
      : await limitRequest<TimeLimitSettings>(from, TIME_LIMITS_PATH);

  const write = async (part: Part, draft: Draft, to: string): Promise<Stored[Part]> => {
    if (part === "time")
      return await limitRequest<TimeLimitSettings>(to, TIME_LIMITS_PATH, {
        default: { implementationMinutes: draft.unlimited ? 0 : Number(draft.minutes) },
      });
    const { merge: _merge, ...agents } = await settingsRequest<AgentSettings>(to, "GET");
    const queue: QueueSettings = {
      startTimeoutHours: Number(draft.startTimeout),
      maxRunningPerOwner: draft.ownerCap === "" ? null : Number(draft.ownerCap),
    };
    const saved = await settingsRequest<AgentSettings>(
      to,
      "PUT",
      { ...agents, queue },
      readCsrfToken(document),
    );
    onQueueSaved();
    return readQueue(saved);
  };

  const load = async (part: Part) => {
    if (!engine || loading.has(part)) return;
    const started = generation;
    loading.add(part);
    delete view.loadErrors[part];
    paint();
    try {
      const stored = await read(part, engine);
      if (started !== generation) return;
      storeLimits(view, part, stored);
    } catch (error) {
      journalCaught(error, `limit-settings.load.${part}`, null);
      if (started !== generation) return;
      if (error instanceof Error && error.cause === 403) view.denied[part] = true;
      else view.loadErrors[part] = loadDetail(error);
    }
    loading.delete(part);
    paint();
  };

  const save = async (parts: Part[]) => {
    if (!engine) return;
    const started = generation;
    const sent = { ...view.draft };
    Object.assign(view, { busy: "Saving queue and limits…", error: null, saved: null });
    paintBar();
    const done: Part[] = [];
    const failed: string[] = [];
    // One after the other: a queue save is refused when any other setting changes under it.
    for (const part of parts) {
      try {
        const stored = await write(part, sent, engine);
        if (started !== generation) return;
        done.push(part);
        const typedSince = Object.entries(view.draft).filter(
          ([key, value]) => value !== sent[key as keyof Draft],
        );
        storeLimits(view, part, stored);
        Object.assign(view.draft, Object.fromEntries(typedSince));
      } catch (error) {
        journalCaught(error, `limit-settings.save.${part}`, null);
        if (started !== generation) return;
        const reason = error instanceof Error ? error.message : "The request failed.";
        failed.push(`${NAMES[part].sentence} were not saved: ${reason}`);
      }
    }
    view.busy = null;
    if (failed.length)
      view.error = [...done.map((part) => `${NAMES[part].sentence} were saved.`), ...failed].join(
        " ",
      );
    else view.saved = "Queue and limits saved.";
    paint();
  };

  const edited = (event: Event) => {
    if (!root) return;
    const { draft, stored } = view;
    if (stored.queue) {
      draft.startTimeout = limitText(root, "queue-start-timeout");
      draft.ownerCap = limitText(root, "queue-owner-cap");
    }
    if (stored.time) {
      draft.minutes = limitText(root, "time-default-implementation");
      draft.unlimited =
        root.querySelector<HTMLInputElement>("#time-default-implementation-unlimited")?.checked ??
        draft.unlimited;
    }
    if (!view.busy) Object.assign(view, { error: null, saved: null });
    if ((event.target as HTMLInputElement).type === "checkbox") {
      if (!draft.unlimited && draft.minutes === "" && stored.time)
        draft.minutes = String(stored.time.unset.implementationMinutes);
      return paint();
    }
    showLimitProblems(root, limitProblems(view));
    paintBar();
  };
  const click = (event: Event) => {
    const button = (event.target as Element).closest<HTMLElement>("[data-limits-reload]");
    if (button) void load(button.dataset.limitsReload as Part);
  };
  const submit = (event: Event) => {
    event.preventDefault();
    if (!root || view.busy) return;
    if (hasProblem(view)) {
      Object.assign(view, { error: "Not saved. Fix the marked field.", saved: null });
      paintBar();
      return focusFirstProblem(root, limitProblems(view));
    }
    const parts = PARTS.filter((part) => changed(view, part));
    if (parts.length) return void save(parts);
    Object.assign(view, { error: null, saved: "Nothing to save." });
    paintBar();
  };
  const reset = (event: Event) => {
    event.preventDefault();
    if (view.busy) return;
    for (const part of PARTS) {
      const stored = view.stored[part];
      if (stored) storeLimits(view, part, stored);
    }
    Object.assign(view, { error: null, saved: null });
    paint();
  };
  const listeners = { click, input: edited, submit, reset };

  return {
    mount(next, nextEngine) {
      if (root === next && engine === nextEngine) return;
      for (const [type, listener] of Object.entries(listeners))
        root?.removeEventListener(type, listener);
      if (engine !== nextEngine) {
        generation += 1;
        loading.clear();
        view = limitView();
      }
      root = next;
      engine = nextEngine;
      if (!root) return paintSaveBar("limits", null);
      for (const [type, listener] of Object.entries(listeners))
        root.addEventListener(type, listener);
      if (!engine) {
        renderMarkup(
          root,
          '<p class="settings-empty" role="alert">Connect to your Paws dashboard to manage queue and time limits.</p>',
        );
        return;
      }
      if (!view.busy) view.saved = null;
      paint();
      for (const part of PARTS)
        if (!view.stored[part] && !view.denied[part] && view.loadErrors[part] === undefined)
          void load(part);
    },
  };
}
