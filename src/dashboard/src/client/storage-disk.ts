import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { renderMarkup } from "./theme";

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
const SERVER_ORDER = Object.keys(LABELS).filter(
  (key) => !["closeout_logs", "worker_logs", "executions", "health", "tool_caches"].includes(key),
);
const RUNNER_ORDER = [
  "repositories",
  "worker_logs",
  "executions",
  "health",
  "tool_caches",
  "other",
];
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

function bar(name: string, fs: Fs | null): string {
  if (!fs) return `<p class="sub">${esc(name)}: not measured</p>`;
  const used = fs.totalBytes - fs.freeBytes;
  const share = percent(fs);
  return `<div class="col"><div class="between"><span>${esc(name)}</span><span class="mono">${share}% used</span></div><progress class="${share >= 95 ? "full" : share >= 80 ? "high" : ""}" max="${fs.totalBytes}" value="${used}" aria-label="${esc(name)}: ${share}% used"></progress><small class="sub">${bytes(used)} used, ${bytes(fs.freeBytes)} free of ${bytes(fs.totalBytes)}</small></div>`;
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

  const table = (snapshot: Snapshot, runner: boolean) => {
    const rows = (runner ? RUNNER_ORDER : SERVER_ORDER)
      .filter((category) => snapshot.categories[category])
      .map(
        (category) =>
          `<tr><td>${esc(label(category))}</td><td class="mono">${bytes(snapshot.categories[category]!.bytes)}</td></tr>`,
      )
      .join("");
    return `<div class="overflow-x-auto [&_td]:[overflow-wrap:normal] [&_th]:whitespace-nowrap"><table class="run-table"><thead><tr><th>What it is</th><th>Used</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  };

  const card = (
    machine: string,
    name: string,
    role: string,
    status: string,
    body: string,
    disabled: boolean,
  ) =>
    `<section class="overview-section" aria-labelledby="disk-${esc(machine)}"><div class="between"><div class="col"><h3 id="disk-${esc(machine)}">${esc(name)}</h3><span class="sub">${role} · ${status}</span></div><button class="btn" type="button" data-disk="refresh" data-machine="${esc(machine)}" aria-label="Refresh ${esc(name)}"${disabled || busy ? " disabled" : ""}>Refresh</button></div>${body}</section>`;

  const machineCards = (now: number) => {
    if (!usage) return "";
    const server = usage.snapshots.find((entry) => entry.machine === SERVER) ?? null;
    const serverCard = card(
      SERVER,
      "Paws server",
      "Server",
      usage.scanning
        ? "Scanning now"
        : server
          ? `Scanned ${ago(server.takenAt, now)}`
          : "Not scanned yet",
      `${bar(`Main disk (${usage.live.home?.mount ?? "home"})`, usage.live.home)}${bar(`/tmp${usage.live.tmp?.memory ? " (memory)" : ""}`, usage.live.tmp)}${server?.partial ? '<p class="sub">The scan stopped early, so these numbers are partial.</p>' : ""}${server ? table(server, false) : ""}`,
      false,
    );
    const runners = usage.runners.map((runner) => {
      const snapshot = runner.snapshot;
      const status = runner.reporting
        ? "Scanning now"
        : snapshot
          ? `Scanned ${ago(snapshot.takenAt, now)}${runner.state === "stale" ? ", may be out of date" : ""}`
          : "Not scanned yet";
      const body =
        runner.state === "unsupported"
          ? "<p>Update the runner to see disk use</p>"
          : snapshot
            ? `${bar(`Main disk (${snapshot.filesystems.home?.mount ?? "home"})`, snapshot.filesystems.home)}${bar(`/tmp${snapshot.filesystems.tmp?.memory ? " (memory)" : ""}`, snapshot.filesystems.tmp)}${table(snapshot, true)}`
            : "";
      return card(
        runner.machine,
        runner.name,
        "Runner",
        `${runner.online ? "" : "Offline, "}${status}`,
        body,
        runner.state === "unsupported" || !runner.online,
      );
    });
    return [serverCard, ...runners].join("");
  };

  const warning = () => {
    if (!usage) return "";
    const full = [
      { name: "the server", fs: usage.live.tmp },
      ...usage.runners.map((runner) => ({
        name: runner.name,
        fs: runner.snapshot?.filesystems.tmp ?? null,
      })),
    ].filter((entry) => entry.fs && percent(entry.fs) > 80);
    if (full.length === 0) return "";
    return `<p class="checkout-note warn" role="status">/tmp is more than 80% full on ${full.map((entry) => `${esc(entry.name)} (${percent(entry.fs!)}%)`).join(", ")}.</p>`;
  };

  const paint = () => {
    if (!root) return;
    const now = Date.now();
    const off = busy || !engine ? " disabled" : "";
    renderMarkup(
      root,
      `<section class="settings-section"><div class="settings-label col"><h2>Disk use</h2><div class="row"><button class="btn" type="button" data-disk="refresh-all"${off}>Refresh all</button></div></div><div class="col">${message ? `<p class="settings-message${failed ? " err" : ""}" role="${failed ? "alert" : "status"}">${esc(message)}</p>` : ""}${diskError && !usage && !failed ? `<p class="settings-message err" role="alert">Could not read disk use: ${esc(diskError)}</p>` : ""}${warning()}${machineCards(now)}</div></section>`,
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
      paint();
      if ((usage.scanning || usage.runners.some((runner) => runner.reporting)) && ++polls < 40)
        poll();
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
