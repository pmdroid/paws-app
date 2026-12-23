import { readCsrfToken } from "./csrf";
import { journalCaught } from "../journal";
import {
  clearIssueRelationsDraft,
  relationsDraft,
  setIssueRelationsDraft,
  setIssueRelationsNote,
  WORK_RELATIONS_API_PATH,
} from "./issue-relations";

const field = (form: HTMLFormElement, name: string) =>
  form.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`)?.value ?? "";
const list = (text: string) => text.split(/[\s,]+/).filter(Boolean);

function remember(target: EventTarget | null): void {
  if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return;
  const form = target.closest<HTMLFormElement>("form[data-relations-form]");
  const root = form?.closest<HTMLElement>("[data-work-relations]");
  const item = root?.dataset["item"];
  if (!form || !root || !item) return;
  setIssueRelationsDraft(item, {
    dependsOn: field(form, "dependsOn"),
    parentKey: field(form, "parentKey"),
    version: relationsDraft(item)?.version ?? Number(root.dataset["version"]),
  });
}

type Input = { key: string; version: number; dependsOn: string[]; parentKey: string | null };
type Reply = { error?: unknown; version?: unknown };
async function put(input: Input): Promise<number | string> {
  try {
    const response = await fetch(WORK_RELATIONS_API_PATH, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) },
      body: JSON.stringify(input),
    });
    const body = (await response.json().catch(() => null)) as Reply | null;
    if (response.ok) return typeof body?.version === "number" ? body.version : input.version + 1;
    return typeof body?.error === "string" ? body.error : "The relationships were not saved.";
  } catch (error) {
    journalCaught(error, "issue-relations.send", null);
    return "Could not reach Paws. Try again.";
  }
}

export function createIssueRelations(reload: () => Promise<void>) {
  let mounted: string | null = null;
  let mountedRoot: HTMLElement | null = null;
  let pending = false;
  const bound = new WeakSet<HTMLFormElement>();
  const liveForm = (item: string) => {
    const current =
      mounted === item && mountedRoot?.isConnected && mountedRoot.dataset["item"] === item
        ? mountedRoot
        : ([...document.querySelectorAll<HTMLElement>("[data-work-relations]")].find(
            (candidate) => candidate.dataset["item"] === item,
          ) ?? null);
    return {
      root: current,
      form: current?.querySelector<HTMLFormElement>("form[data-relations-form]") ?? null,
    };
  };
  async function save(form: HTMLFormElement): Promise<void> {
    const root = form.closest<HTMLElement>("[data-work-relations]");
    const item = root?.dataset["item"];
    const version = Number(root?.dataset["version"]);
    if (!root || !item || !Number.isInteger(version) || pending) return;
    const d = field(form, "dependsOn"),
      parent = field(form, "parentKey");
    const button = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    const status = form.querySelector<HTMLElement>("[data-relations-status]");
    setIssueRelationsDraft(item, { dependsOn: d, parentKey: parent, version });
    setIssueRelationsNote(item, "");
    if (status) status.textContent = "";
    if (button) Object.assign(button, { disabled: true, textContent: "Saving…" });
    pending = true;
    const input = { key: item, version, dependsOn: list(d), parentKey: parent.trim() || null };
    const result = await put(input);
    pending = false;
    if (mounted !== item) return;
    const current = liveForm(item);
    const liveButton = current.form?.querySelector<HTMLButtonElement>('button[type="submit"]');
    const liveStatus = current.form?.querySelector<HTMLElement>("[data-relations-status]");
    if (typeof result === "string") {
      setIssueRelationsNote(item, result);
      if (liveStatus) liveStatus.textContent = result;
      if (liveButton && current.root?.dataset["canEdit"] === "true")
        Object.assign(liveButton, { disabled: false, textContent: "Save relationships" });
      return;
    }
    const draft = relationsDraft(item);
    const kept = draft !== null && (draft.dependsOn !== d || draft.parentKey !== parent);
    if (kept && draft) setIssueRelationsDraft(item, { ...draft, version: result });
    else clearIssueRelationsDraft(item);
    const note = kept ? "Saved. Your newer edits were kept." : "Relationships saved.";
    setIssueRelationsNote(item, note);
    if (liveStatus) liveStatus.textContent = note;
    if (current.root) {
      current.root.dataset["version"] = String(result);
      current.root.dataset["currentVersion"] = String(result);
      current.root.dataset["currentDependsOn"] = JSON.stringify(input.dependsOn);
      current.root.dataset["currentParentKey"] = input.parentKey ?? "";
    }
    if (liveButton && current.root?.dataset["canEdit"] === "true")
      Object.assign(liveButton, { disabled: false, textContent: "Save relationships" });
    await reload().catch(() => undefined);
  }
  return {
    mount(element: HTMLElement | null): void {
      const next = element?.dataset["item"] ?? null;
      if (mounted !== null && next !== mounted) {
        clearIssueRelationsDraft(mounted);
        setIssueRelationsNote(mounted, "");
      }
      mounted = next;
      mountedRoot = element;
      const form = element?.querySelector<HTMLFormElement>("form[data-relations-form]");
      if (!form || bound.has(form)) return;
      bound.add(form);
      const listener = (event: Event) => remember(event.target);
      form.addEventListener("input", listener);
      form.addEventListener("change", listener);
      form
        .querySelector<HTMLButtonElement>("[data-relations-discard]")
        ?.addEventListener("click", () => {
          if (mounted === null || pending) return;
          const root = form.closest<HTMLElement>("[data-work-relations]")!;
          clearIssueRelationsDraft(mounted);
          setIssueRelationsNote(mounted, "");
          const b = form.querySelector<HTMLTextAreaElement>("#issue-relations-blockers");
          const p = form.querySelector<HTMLInputElement>("#issue-relations-parent");
          const values = JSON.parse(root.dataset["currentDependsOn"] ?? "[]") as string[];
          if (b) b.value = b.defaultValue = values.join("\n");
          if (p) p.value = p.defaultValue = root.dataset["currentParentKey"] ?? "";
          root.dataset["version"] = root.dataset["currentVersion"] ?? root.dataset["version"];
          void reload().catch(() => undefined);
        });
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        void save(form);
      });
    },
  };
}
