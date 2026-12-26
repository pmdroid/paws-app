import {
  contextFacts,
  contextMeter,
  contextLink,
  contextSection,
  contextTotal,
  workspaceContext,
} from "./workspace-context";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { settingsStatus, settingsTable, settingsUsage } from "./settings-markup";
import { renderMarkup } from "./theme";
import { settingsFold, settingsRow, settingsSection } from "./ui/design-markup";

type Fs = { mount: string; type: string; totalBytes: number; freeBytes: number; memory?: true };
type Filesystems = { home: Fs | null; tmp: Fs | null };
type Snapshot = {
  machine: string;
  takenAt: number;
  partial: boolean;
  filesystems: Filesystems;
  categories: Record<string, { bytes: number; files: number } | undefined>;
};
type RunnerView = {
  machine: string;
  name: string;
  state: "fresh" | "stale" | "missing" | "unsupported";
  online: boolean;
  reporting: boolean;
  snapshot: Snapshot | null;
};
type Usage = {
  scanning: boolean;
  live: Filesystems & { checkedAt: number };
  snapshots: Snapshot[];
  runners: RunnerView[];
};
const SERVER = "server";
const LABELS: Record<string, string> = {
  transcripts: "Agent transcripts",
  run_files: "Run files",
  closeout: "Closeout logs",
  closeout_logs: "Closeout logs",
  evidence: "Evidence",
  tasks: "Task folders",
  repositories: "Repository mirrors",
  worktrees: "Worktrees",
  secrets: "Secrets",
  temporary: "Temporary files",
  deploy_dumps: "Pre-deploy database dumps",
  old_backups: "Old database backups",
  worker_logs: "Worker logs",
  executions: "Executions",
  health: "Health checks",
  tool_caches: "Tool caches",
  other: "Other",
};
function bytes(value: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit++;
  }
  return `${size >= 10 || unit === 0 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`;
}

const label = (category: string) => LABELS[category] ?? category;
const percent = (fs: Fs) =>
  fs.totalBytes > 0 ? Math.round(((fs.totalBytes - fs.freeBytes) / fs.totalBytes) * 100) : 0;

function ago(at: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.floor(hours / 24)} days ago`;
}

function disk(name: string, fs: Fs | null): string {
  if (!fs) return `<p class="ds-hint">${esc(name)}: not measured</p>`;
  const used = fs.totalBytes - fs.freeBytes;
  const share = percent(fs);
  const bar = settingsUsage({
    label: name,
    value: `${bytes(used)} of ${bytes(fs.totalBytes)}`,
    used,
    limit: fs.totalBytes,
  });
  return `${bar}${share > 80 ? settingsStatus(share >= 95 ? "bad" : "attention", `${name} is ${share}% full`) : ""}`;
}

const disks = ({ home, tmp }: Filesystems) =>
  disk(`Main disk (${home?.mount ?? "home"})`, home) +
  disk(`/tmp${tmp?.memory ? " (memory)" : ""}`, tmp);

const bySize = (snapshot: Snapshot) =>
  Object.entries(snapshot.categories)
    .flatMap(([category, size]) => (size ? [{ name: label(category), ...size }] : []))
    .sort((left, right) => right.bytes - left.bytes);

const files = (count: number) =>
  `${count.toLocaleString("en-US")} ${count === 1 ? "file" : "files"}`;

function kept(snapshot: Snapshot, home: Fs | null): string {
  const sizes = bySize(snapshot);
  const used = sizes.reduce((sum, size) => sum + size.bytes, 0);
  return settingsUsage({
    label: files(sizes.reduce((sum, size) => sum + size.files, 0)),
    value: bytes(used),
    used,
    limit: home?.totalBytes ?? 0,
  });
}

function categories(machine: string, title: string, snapshot: Snapshot): string {
  const sizes = bySize(snapshot);
  if (sizes.length === 0) return "";
  const rest = sizes.length - 2;
  const largest = sizes.slice(0, 2).map((size) => `${size.name} ${bytes(size.bytes)}`);
  return settingsFold(
    {
      id: `disk-categories-${machine}`,
      label: title,
      value: `${largest.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`,
    },
    `<div class="max-w-[640px] pt-1 pb-3">${settingsTable({
      label: title,
      columns: [
        { label: "What it is" },
        { label: "Files", end: true },
        { label: "Used", end: true },
      ],
      rows: sizes.map((size) => ({
        cells: [esc(size.name), size.files.toLocaleString("en-US"), bytes(size.bytes)],
      })),
      empty: "",
    })}</div>`,
  );
}

export function createStorageDisk() {
  let root: HTMLElement;
  let engine: string | null = null;
  let usage: Usage | null = null;
  let busy = false;
  let message = "";
  let failed = false;
  let diskError = "";
  let generation = 0;
  let polls = 0;

  const call = async <T>(path: string, method = "GET", body?: unknown): Promise<T> => {
    const response = await fetch(new URL(path, engine!), {
      method,
      cache: "no-store",
      headers: {
        Accept: "application/json",
        ...(method === "GET"
          ? {}
          : { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok)
      throw Object.assign(new Error(result.error ?? `Request failed (${response.status}).`), {
        status: response.status,
      });
    return result as T;
  };

  const refresh = (machine: string, name: string, disabled: boolean) =>
    `<button class="btn compact" type="button" id="disk-refresh-${esc(machine)}" data-disk="refresh" data-machine="${esc(machine)}" aria-label="Refresh ${esc(name)}"${disabled || busy ? " disabled" : ""}>Refresh</button>`;

  const serverRows = (now: number) => {
    const server = usage?.snapshots.find((entry) => entry.machine === SERVER) ?? null;
    const scanned = !usage
      ? ""
      : usage.scanning
        ? " Scanning now."
        : server
          ? ` Scanned ${ago(server.takenAt, now)}.`
          : " Not scanned yet.";
    const feedback = failed || (diskError && !usage);
    const note = failed
      ? message
      : diskError && !usage
        ? `Could not read disk use: ${diskError}`
        : message || (busy && !usage ? "Loading disk use…" : "");
    const used = settingsRow(
      {
        label: "Used",
        hint: `Evidence, logs and issue files on the Paws server.${scanned}`,
      },
      `${server ? kept(server, usage!.live.home) : ""}${server?.partial ? '<p class="ds-hint">The scan stopped early, so these numbers are partial.</p>' : ""}<div class="row">${usage ? refresh(SERVER, "Paws server", false) : ""}<button class="btn compact" type="button" id="disk-refresh-all" data-disk="refresh-all"${busy || !engine ? " disabled" : ""}>Refresh all</button></div>${note ? `<div role="${feedback ? "alert" : "status"}">${feedback ? settingsStatus("bad", note) : `<p class="ds-hint">${esc(note)}</p>`}</div>` : ""}`,
    );
    if (!usage) return used;
    return `${used}${settingsRow({ label: "Disks", hint: "Everything on the Paws server's disks, not only what Paws keeps." }, disks(usage.live))}${server ? categories(SERVER, "By category", server) : ""}`;
  };

  const runnerRows = (runner: RunnerView, now: number) => {
    const { machine, name, snapshot } = runner;
    if (runner.state === "unsupported")
      return settingsRow(
        { label: name },
        settingsStatus("attention", "Update the runner to see disk use"),
      );
    const scanned = runner.reporting
      ? "Scanning now."
      : snapshot
        ? `Scanned ${ago(snapshot.takenAt, now)}${runner.state === "stale" ? ", may be out of date" : ""}.`
        : "Not scanned yet.";
    return `${settingsRow(
      { label: name, hint: `${runner.online ? "" : "Offline. "}${scanned}` },
      `${snapshot ? kept(snapshot, snapshot.filesystems.home) + disks(snapshot.filesystems) : ""}${refresh(machine, name, !runner.online)}`,
    )}${snapshot ? categories(machine, `${name} by category`, snapshot) : ""}`;
  };

  const paint = () => {
    if (!root) return;
    const now = Date.now();
    const runners = usage?.runners ?? [];
    const homeDisk = usage?.live.home;
    const used = homeDisk ? homeDisk.totalBytes - homeDisk.freeBytes : 0;
    const summary = homeDisk
      ? contextTotal(bytes(used), "of " + bytes(homeDisk.totalBytes)) +
        contextMeter("Main disk", used, homeDisk.totalBytes) +
        contextFacts([
          ["Free space", bytes(homeDisk.freeBytes)],
          ["Runners", runners.length],
        ])
      : "";
    workspaceContext(
      root,
      contextSection(
        "Main disk",
        summary + contextLink("Browse evidence", { view: "evidence", id: null }),
      ),
    );
    renderMarkup(
      root,
      `<div>${settingsSection("Disk use")}${serverRows(now)}${runners.length ? settingsSection("Runners") + runners.map((runner) => runnerRows(runner, now)).join("") : ""}</div>`,
    );
  };

  const act = async (work: () => Promise<string>) => {
    if (!engine || busy) return;
    const started = generation;
    busy = true;
    failed = false;
    paint();
    try {
      const done = await work();
      if (started !== generation) return;
      message = done;
    } catch (cause) {
      if (started !== generation) return;
      failed = true;
      message = cause instanceof Error ? cause.message : "Storage request failed.";
    }
    busy = false;
    paint();
  };

  const loadUsage = async () => {
    usage = await call<Usage>("/api/settings/storage-usage");
    diskError = "";
  };

  const poll = () => {
    const started = generation;
    const tick = async () => {
      if (started !== generation || !usage) return;
      await loadUsage().catch(() => undefined);
      if (started !== generation) return;
      const scanning = usage.scanning || usage.runners.some((runner) => runner.reporting);
      if (!scanning && !busy && !failed) message = "";
      paint();
      if (scanning && ++polls < 40) poll();
    };
    setTimeout(() => void tick(), 3_000);
  };

  const load = () =>
    act(async () => {
      usage = await call<Usage>("/api/settings/storage-usage").catch((cause: unknown) => {
        diskError = cause instanceof Error ? cause.message : "Request failed.";
        return null;
      });
      return "";
    });

  const click = (event: Event) => {
    const target = (event.target as Element).closest<HTMLElement>("[data-disk]");
    const action = target?.dataset.disk;
    if (!action) return;
    if (action === "refresh-all" || action === "refresh")
      void act(async () => {
        await call(
          "/api/settings/storage-usage/refresh",
          "POST",
          action === "refresh" ? { machine: target.dataset.machine } : undefined,
        );
        await loadUsage();
        polls = 0;
        poll();
        return "Scanning disk use…";
      });
  };

  return {
    mount(next: HTMLElement, nextEngine: string | null) {
      if (root === next && engine === nextEngine) return;
      root?.removeEventListener("click", click);
      generation++;
      busy = false;
      usage = null;
      diskError = "";
      message = "";
      root = next;
      engine = nextEngine;
      root.addEventListener("click", click);
      if (engine) void load();
      else paint();
    },
  };
}
