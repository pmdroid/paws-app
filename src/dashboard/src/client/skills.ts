import type { InstalledAgent } from "../agents";
import { journalCaught } from "../journal";
import {
  agentChoices,
  agentsWith,
  installedName,
  loadAgents,
  noAgentFor,
  refreshAgents,
} from "./agents";
import { renderMarkup } from "./theme";
import { esc, waitingLabel } from "./format";
import { readCsrfToken } from "./csrf";
import { instructionsFeedback, instructionsLoading, instructionsPick } from "./instructions-markup";
import { settingsStatus, settingsTable } from "./settings-markup";
import { settingsFold, settingsRow, settingsSection, statusGlyph } from "./ui/design-markup";

export type SkillPin = {
  name: string;
  source:
    | { kind: "npm"; package: string; subfolder?: string }
    | { kind: "git"; url: string; ref?: string; subfolder?: string }
    | { kind: "upload"; folder: string };
  version: string;
  sha256: string;
  sizeBytes: number;
  agents: string[];
  removedAt: number | null;
};

export type SkillRollout = {
  name: string;
  total: number;
  upToDate: number;
  installing: string[];
  waiting?: { runner: string; tasks: number }[];
  outOfDate: string[];
  failed: string[];
};

export type SkillHook = {
  id: string;
  source: string;
  event: string | null;
  label: string;
  matcher: string | null;
  command: string;
  timeoutSeconds: number;
  reason: string | null;
};

export type FoundSkill = {
  path: string;
  name: string;
  description: string;
  added: boolean;
  hooks: SkillHook[];
};

export type SkillListing = {
  found?: FoundSkill[];
  projectRoots?: { projects: Record<string, { root: string }> };
  skills: SkillPin[];
  rollouts?: SkillRollout[];
  updates?: Record<string, string>;
  limitBytes: number;
  notice?: string;
};

type SkillDraft = { source: string; ref: string; subfolder: string; agents: string[] };

export type SkillView = {
  data: SkillListing | null;
  agents?: readonly InstalledAgent[] | null;
  busy: string | null;
  error: string | null;
  notice: string | null;
  denied?: boolean;
  roots?: { repo: string; root: string }[];
  draft?: SkillDraft;
  found?: { key: string; skills: FoundSkill[] };
};

export function discoversSkills(draft: SkillDraft): boolean {
  const guess = skillSourceGuess(draft.source);
  return guess !== null && !guess.subfolder && !draft.subfolder.trim();
}

const PATH = "/api/settings/skills";

export function parseSkillSource(
  text: string,
  ref = "",
  subfolder = "",
): Record<string, string> | null {
  const value = text.trim();
  if (!value) return null;
  const pinned = { ref: ref.trim(), subfolder: subfolder.trim() };
  const folder: Record<string, string> = pinned.subfolder ? { subfolder: pinned.subfolder } : {};
  const guess = skillSourceGuess(value);
  if (guess) {
    const changed = pinned.ref !== guess.ref || pinned.subfolder !== guess.subfolder;
    return changed
      ? { kind: "git", url: value, ...(pinned.ref ? { ref: pinned.ref } : {}), ...folder }
      : { kind: "git", url: value };
  }
  const name = value.replace(/^npm:/, "").trim();
  const at = name.lastIndexOf("@");
  return at > 0
    ? { kind: "npm", package: name.slice(0, at), version: name.slice(at + 1), ...folder }
    : { kind: "npm", package: name, ...folder };
}

const GIT_SOURCE =
  /^(?:https?|ssh|git|file):\/\/|^[\w.-]+@[\w.-]+:|^\/|\.git\/*$|^(?:github\.com|gitlab\.com|bitbucket\.org)\/|^\w[\w.-]*\/\w[\w.-]*$/;
const GITHUB_TREE =
  /^(?:https?:\/\/)?github\.com\/[\w.-]+\/[\w.-]+?(?:\.git)?\/(tree|blob)\/(.+?)\/*$/;

export function skillSourceGuess(text: string): { ref: string; subfolder: string } | null {
  const value = text.trim();
  if (!GIT_SOURCE.test(value)) return null;
  const tree = GITHUB_TREE.exec(value);
  if (!tree) return { ref: "", subfolder: "" };
  const [ref = "", ...folder] = tree[2]!.split("/");
  if (tree[1] === "blob") folder.pop();
  return { ref, subfolder: folder.join("/") };
}

export function skillSourceLabel(skill: SkillPin): string {
  const source = skill.source;
  const where =
    source.kind === "npm"
      ? `npm ${source.package}`
      : source.kind === "git"
        ? `${source.url.replace(/^https?:\/\//, "").replace(/\.git$/, "")}${source.ref ? `#${source.ref}` : ""}`
        : `Uploaded ${source.folder}`;
  const folder = source.kind !== "upload" && source.subfolder ? ` /${source.subfolder}` : "";
  return `${where}${folder}`;
}

function shortVersion(skill: SkillPin): string {
  return skill.source.kind === "git" ? skill.version.slice(0, 7) : skill.version;
}

function runnerNames(names: readonly string[], state: string): string {
  return names.length <= 2 ? `${names.join(", ")} ${state}` : `${names.length} runners ${state}`;
}

const running = (label: string) => statusGlyph({ state: "running", label });

export function skillRolloutMarkup(rollout: SkillRollout | undefined): string {
  if (!rollout) return "";
  if (rollout.total === 0) return settingsStatus("off", "No runners yet");
  const lines = [
    settingsStatus(
      rollout.upToDate === rollout.total ? "ok" : "off",
      `${rollout.upToDate} of ${rollout.total} up to date`,
    ),
    rollout.failed.length ? settingsStatus("bad", runnerNames(rollout.failed, "failed")) : "",
    rollout.installing.length ? running(runnerNames(rollout.installing, "installing")) : "",
    ...(rollout.waiting ?? []).map((entry) => running(waitingLabel(entry.tasks, entry.runner))),
    rollout.outOfDate.length
      ? settingsStatus("attention", runnerNames(rollout.outOfDate, "out of date"))
      : "",
  ];
  return lines
    .filter(Boolean)
    .map((line) => `<div>${line}</div>`)
    .join("");
}

function skillCells(
  skill: SkillPin,
  view: SkillView,
  rollout?: SkillRollout,
  update?: string,
): string[] {
  const name = esc(skill.name);
  const removed = skill.removedAt !== null;
  const button = (action: string, label: string) =>
    `<button class="btn sm" type="button" data-skill="${action}" data-name="${name}"${view.busy !== null ? " disabled" : ""} aria-label="${label} ${name}">${label}</button>`;
  return [
    `<b>${name}</b> <span class="mono" title="SHA-256 ${esc(skill.sha256)}">${esc(shortVersion(skill))}</span>${update && !removed ? `<p class="ds-hint" title="Update moves the pin to ${esc(update)}">Update available · ${esc(update.slice(0, 7))}</p>` : ""}`,
    esc(skillSourceLabel(skill)),
    esc(skill.agents.map((agent) => installedName(view.agents ?? null, agent)).join(", ")),
    removed ? running("Removing from runners") : skillRolloutMarkup(rollout),
    removed
      ? ""
      : `${skill.source.kind === "upload" ? "" : button("update", "Update")} ${button("remove", "Remove")}`,
  ];
}

function foundRows(skills: FoundSkill[]): string {
  if (skills.length === 0)
    return settingsRow(
      { label: "Skills in this repository" },
      '<div role="status">This repository has no SKILL.md in the usual places. Enter its folder.</div>',
    );
  const single = skills.filter((skill) => !skill.added).length === 1;
  const rows = skills
    .map((skill) =>
      instructionsPick({
        name: "skill-pick",
        value: skill.path,
        checked: single && !skill.added,
        disabled: skill.added,
        label: skill.added ? `${skill.name} (already added)` : skill.name,
        hints: [skill.description],
        code: skill.path || "Repository root",
      }),
    )
    .join("");
  const hooked = skills.filter((skill) => !skill.added && skill.hooks.length);
  return `${settingsRow({ label: "Skills in this repository", hint: "Choose the ones to add." }, rows)}${hooked.map((skill) => skillHooksRow(skill, hooked.length > 1)).join("")}`;
}

function skillHooksRow(skill: FoundSkill, named: boolean): string {
  const supported = skill.hooks.filter((hook) => hook.event !== null).length;
  const whose = named ? `${skill.name}'s` : "its";
  const label = supported
    ? `Also add ${whose} ${supported} hook${supported === 1 ? "" : "s"}`
    : `None of ${whose} hooks can run in Paws`;
  return settingsRow(
    { label },
    skill.hooks
      .map((hook) =>
        instructionsPick({
          name: "skill-hook",
          value: hook.id,
          checked: hook.event !== null,
          disabled: hook.event === null,
          label: hook.label,
          hints: [`${hook.source} · ${hook.timeoutSeconds}s timeout`, hook.reason ?? ""],
          code: hook.command,
        }),
      )
      .join(""),
  );
}

function addSkillFold(view: SkillView, data: SkillListing): string {
  const draft = view.draft ?? {
    source: "",
    ref: "",
    subfolder: "",
    agents: agentsWith(view.agents, "skills"),
  };
  const megabytes = Math.round(data.limitBytes / (1024 * 1024));
  const text = (id: string, value: string, placeholder: string) =>
    `<input id="${id}" name="${id}" value="${esc(value)}" placeholder="${placeholder}" autocapitalize="none" spellcheck="false" aria-describedby="${id}-hint">`;
  return settingsFold(
    { id: "skill-add", label: "Add a skill", value: "From npm, a git repository or a folder" },
    `<form id="skill-add-form"><fieldset${view.busy === null ? "" : " disabled"}>
      ${settingsRow(
        {
          label: "Source",
          controlId: "skill-source",
          hint: `Paws pins the exact package version or commit. Each skill needs a SKILL.md and stays under ${megabytes} MB.`,
        },
        text("skill-source", draft.source, "npm package or git URL"),
      )}
      ${view.found ? foundRows(view.found.skills) : ""}
      ${settingsRow(
        {
          label: "Git ref",
          controlId: "skill-ref",
          hint: "A GitHub tree or blob URL fills this in. Change it to pin something else.",
        },
        text("skill-ref", draft.ref, "main, v1.2.0, or a commit"),
      )}
      ${settingsRow(
        {
          label: "Subfolder",
          controlId: "skill-subfolder",
          hint: "The folder that holds SKILL.md, when it is not at the top.",
        },
        text("skill-subfolder", draft.subfolder, "skills/review"),
      )}
      ${settingsRow(
        { label: "Agents", hint: "Only installed agents that can load skills." },
        agentChoices(view.agents, "skills", draft.agents),
      )}
      <div class="settings-fold-actions"><button class="btn primary" type="submit">${view.found?.skills.length ? "Add selected skills" : "Add skill"}</button><button class="btn" data-variant="ghost" type="button" data-skill="cancel">Cancel</button></div>
      ${settingsRow(
        {
          label: "Or upload a folder",
          controlId: "skill-upload",
          hint: "Choosing a folder adds it at once for the agents checked above.",
        },
        '<input id="skill-upload" name="skill-upload" type="file" webkitdirectory="" multiple aria-describedby="skill-upload-hint">',
      )}
    </fieldset></form>`,
  );
}

function skillRootsFold(view: SkillView, data: SkillListing): string {
  const saved = Object.entries(data.projectRoots?.projects ?? {});
  const roots = view.roots ?? saved.map(([repo, value]) => ({ repo, root: value.root }));
  const rows = roots
    .map(
      (entry, index) =>
        `<div data-root-row>${settingsRow(
          {
            label: entry.repo || "New repository",
            hint: "The absolute directory on the Paws host that holds its skills.",
          },
          `<input name="root-repo" aria-label="Repository" value="${esc(entry.repo)}" placeholder="owner/repo" required><input name="root-path" aria-label="Skill root" value="${esc(entry.root)}" placeholder="/srv/skills" required spellcheck="false"><button class="btn sm" type="button" data-skill="remove-root" data-index="${index}">Remove root</button>`,
        )}</div>`,
    )
    .join("");
  return settingsFold(
    {
      id: "skill-roots",
      label: "Repository skill roots",
      value: saved.length
        ? `${saved.length} ${saved.length === 1 ? "repository" : "repositories"}`
        : "None",
    },
    `<form id="skill-roots-form"><fieldset${view.busy === null ? "" : " disabled"}>${rows}<div class="settings-fold-actions"><button class="btn" type="button" data-skill="add-root">Add repository</button><button class="btn" type="submit">Save skill roots</button></div></fieldset></form>`,
  );
}

export function renderSkillSettings(view: SkillView): string {
  if (view.denied) return "";
  const heading = settingsSection("Skills");
  const data = view.data;
  if (!data)
    return `<section>${heading}${instructionsLoading(view.error, "Loading skills…", "data-skill")}</section>`;
  const table = settingsTable({
    label: "Skills",
    columns: [
      { label: "Skill" },
      { label: "Source" },
      { label: "Agents" },
      { label: "Runners" },
      { label: "Actions", hidden: true, end: true },
    ],
    rows: data.skills.map((skill) => ({
      cells: skillCells(
        skill,
        view,
        data.rollouts?.find((rollout) => rollout.name === skill.name),
        data.updates?.[skill.name],
      ),
    })),
    empty: "No skills yet. Agents only load what is in their own home and the repository.",
  });
  return `<section>${heading}<div class="settings-list">${table}${instructionsFeedback(view)}</div>${noAgentFor(view.agents, "skills") || addSkillFold(view, data)}${skillRootsFold(view, data)}</section>`;
}

async function skillRequest(
  engine: string,
  init: { method: "GET" } | { method: "POST" | "PUT"; body: unknown },
): Promise<SkillListing> {
  const upload = init.method !== "GET" && init.body instanceof FormData;
  const response = await fetch(new URL(PATH, engine), {
    method: init.method,
    cache: "no-store",
    headers: {
      Accept: "application/json",
      ...(init.method !== "GET" ? { "x-paws-csrf": readCsrfToken(document) } : {}),
      ...(init.method !== "GET" && !upload ? { "Content-Type": "application/json" } : {}),
    },
    ...(init.method !== "GET"
      ? { body: upload ? (init.body as FormData) : JSON.stringify(init.body) }
      : {}),
  });
  const data = await response.json().catch((caughtError1) => {
    journalCaught(caughtError1, "skills.skillRequest.json", null);
    return {};
  });
  if (!response.ok)
    throw new Error(
      typeof data.error === "string" ? data.error : `Request failed (${response.status}).`,
      { cause: response.status },
    );
  return data as SkillListing;
}

export function createSkillSettings(): {
  mount(root: HTMLElement, engine: string | null): void;
} {
  let root: HTMLElement | null = null;
  let engine: string | null = null;
  let generation = 0;
  let view: SkillView = { data: null, busy: null, error: null, notice: null };
  const paint = () => {
    if (root) renderMarkup(root, renderSkillSettings(view));
  };
  const readDraft = (): SkillDraft | undefined => {
    const form = root?.querySelector<HTMLFormElement>("#skill-add-form");
    if (!form) return view.draft;
    const field = (name: string) =>
      form.querySelector<HTMLInputElement>(`[name="${name}"]`)?.value ?? "";
    return {
      source: field("skill-source"),
      ref: field("skill-ref"),
      subfolder: field("skill-subfolder"),
      agents: [...form.querySelectorAll<HTMLInputElement>('[name="skill-agent"]:checked')].map(
        (input) => input.value,
      ),
    };
  };
  const readRoots = () => {
    if (!root?.querySelector("#skill-roots-form")) return;
    const rows = root.querySelectorAll<HTMLElement>("[data-root-row]");
    if (rows)
      view.roots = [...rows].map((row) => ({
        repo: row.querySelector<HTMLInputElement>('[name="root-repo"]')!.value.trim(),
        root: row.querySelector<HTMLInputElement>('[name="root-path"]')!.value.trim(),
      }));
  };
  const run = async (
    busy: string,
    body: unknown,
    reset = false,
    found?: string,
    method: "POST" | "PUT" = "POST",
  ) => {
    if (!engine) return;
    const started = generation;
    view.draft = readDraft();
    readRoots();
    view.busy = busy;
    view.error = null;
    view.notice = null;
    paint();
    try {
      const [data, listed] = await Promise.all([
        skillRequest(engine, body === undefined ? { method: "GET" } : { method, body }),
        body === undefined ? loadAgents(engine) : null,
      ]);
      if (started !== generation) return;
      if (body === undefined) view.agents = listed?.agents ?? null;
      view.data = data;
      if (method === "PUT") view.roots = undefined;
      view.denied = false;
      view.notice = data.notice ?? null;
      if (found !== undefined) view.found = { key: found, skills: data.found ?? [] };
      if (reset) {
        view.draft = undefined;
        view.found = undefined;
        root?.querySelector("#skill-add")?.removeAttribute("open");
      }
    } catch (error) {
      journalCaught(error, "skills.createSkillSettings.skillRequest", null);
      if (started !== generation) return;
      if (error instanceof Error && error.cause === 403 && body === undefined) view.denied = true;
      else view.error = error instanceof Error ? error.message : "Could not change skills.";
    }
    view.busy = null;
    paint();
  };
  const click = (event: Event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>("[data-skill]");
    if (!button || view.busy) return;
    if (button.dataset.skill === "add-root" || button.dataset.skill === "remove-root") {
      view.draft = readDraft();
      readRoots();
      if (button.dataset.skill === "add-root") view.roots!.push({ repo: "", root: "" });
      else view.roots!.splice(Number(button.dataset.index), 1);
      paint();
      return;
    }
    if (button.dataset.skill === "cancel") {
      button.closest("form")?.reset();
      view.draft = undefined;
      view.found = undefined;
      view.error = null;
      root?.querySelector("#skill-add")?.removeAttribute("open");
      paint();
      root?.querySelector<HTMLElement>("#skill-add > summary")?.focus();
      return;
    }
    const name = button.dataset.name ?? "";
    if (button.dataset.skill === "reload") void run("Loading skills…", undefined);
    if (button.dataset.skill === "update")
      void run(`Resolving the newest version of ${name}…`, { action: "update", name });
    if (button.dataset.skill === "remove" && confirm(`Remove ${name} from every runner?`))
      void run(`Removing ${name}…`, { action: "remove", name });
  };
  const submit = (event: Event) => {
    event.preventDefault();
    if (view.busy) return;
    if ((event.target as HTMLFormElement).id === "skill-roots-form") {
      readRoots();
      const projects: Record<string, { root: string }> = {};
      for (const entry of view.roots ?? []) {
        const repo = entry.repo.toLowerCase();
        if (Object.hasOwn(projects, repo)) {
          view.error = "Duplicate skills project";
          paint();
          return;
        }
        projects[repo] = { root: entry.root };
      }
      void run("Saving skill roots…", { projectRoots: { projects } }, false, undefined, "PUT");
      return;
    }
    const draft = readDraft();
    const source = draft && parseSkillSource(draft.source, draft.ref, draft.subfolder);
    if (!draft || !source || draft.agents.length === 0) {
      view.draft = draft;
      view.error = !source
        ? "Enter an npm package or a git URL, or upload a folder."
        : "Choose at least one agent for this skill.";
      paint();
      return;
    }
    const key = JSON.stringify(source);
    if (discoversSkills(draft) && view.found?.key !== key) {
      void run(
        `Looking for skills in ${draft.source.trim()}…`,
        { action: "find", source },
        false,
        key,
      );
      return;
    }
    const checked = (name: string) =>
      [...root!.querySelectorAll<HTMLInputElement>(`[name="${name}"]:checked`)].map(
        (input) => input.value,
      );
    const paths = view.found?.skills.length ? checked("skill-pick") : undefined;
    if (paths?.length === 0) {
      view.draft = draft;
      view.error = "Choose at least one skill to add.";
      paint();
      return;
    }
    void run(
      `Fetching ${draft.source.trim()}…`,
      {
        action: "add",
        source,
        agents: draft.agents,
        ...(paths ? { paths, hooks: checked("skill-hook") } : {}),
      },
      true,
    );
  };
  const change = (event: Event) => {
    const input = event.target as HTMLInputElement;
    if (input.name !== "skill-upload" || !input.files?.length || view.busy) return;
    const draft = readDraft();
    const agents = draft?.agents ?? agentsWith(view.agents, "skills");
    if (!agents.length) {
      input.value = "";
      view.draft = draft;
      view.error = "Choose at least one agent for this skill.";
      paint();
      return;
    }
    const files = [...input.files];
    const folder = files[0]!.webkitRelativePath.split("/")[0] || "skill";
    const form = new FormData();
    form.append("folder", folder);
    for (const agent of agents) form.append("agents", agent);
    for (const file of files) {
      form.append("path", file.webkitRelativePath.split("/").slice(1).join("/") || file.name);
      form.append("file", file);
    }
    input.value = "";
    void run(`Uploading ${folder}…`, form, true);
  };
  let filled = { ref: "", subfolder: "" };
  const input = (event: Event) => {
    const source = event.target as HTMLInputElement;
    if (source.name !== "skill-source" || !root) return;
    const guess = skillSourceGuess(source.value) ?? { ref: "", subfolder: "" };
    for (const key of ["ref", "subfolder"] as const) {
      const field = root.querySelector<HTMLInputElement>(`[name="skill-${key}"]`);
      if (field && [filled[key], ""].includes(field.value)) field.value = guess[key];
    }
    filled = guess;
  };
  return {
    mount(next, nextEngine) {
      if (root === next && engine === nextEngine) return;
      root?.removeEventListener("click", click);
      root?.removeEventListener("submit", submit);
      root?.removeEventListener("change", change);
      root?.removeEventListener("input", input);
      if (engine !== nextEngine) {
        generation += 1;
        view = { data: null, busy: null, error: null, notice: null };
      }
      root = next;
      engine = nextEngine;
      root.addEventListener("click", click);
      root.addEventListener("submit", submit);
      root.addEventListener("change", change);
      root.addEventListener("input", input);
      if (!engine) {
        view.error = "Connect to your Paws dashboard to manage skills.";
        paint();
      } else if (!view.data && !view.busy && !view.denied) void run("Loading skills…", undefined);
      else {
        paint();
        const started = generation;
        if (view.data)
          void refreshAgents(engine, next, view.agents, (agents, repaint) => {
            if (root !== next || started !== generation) return;
            view.agents = agents;
            if (repaint) paint();
          });
      }
    },
  };
}
