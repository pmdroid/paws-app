import {
  contextFacts,
  contextLink,
  contextSection,
  contextTotal,
  workspaceContext,
} from "./workspace-context";
import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { RefreshCw } from "lucide-react";
import { actionStyle, icon } from "./work-pages";
import { plainMarkup } from "./settings-forms";
import { settingsStatus } from "./settings-markup";
import { settingsTime } from "./settings-time";
import { renderMarkup } from "./theme";
import { filterTab, settingsHelp } from "./ui/design-markup";
import { workspaceReader, workspaceUserId } from "./workspace";

export type WorkspaceMemberRow = {
  id: string;
  name: string;
  email: string;
  role: "admin" | "member";
  active: number;
  revokedAt: number | null;
  revokedBy: string | null;
  revokedByName: string | null;
  lastSignInAt: number | null;
  runners: number;
  openItems: number;
};

export type MemberFilter = "all" | "active" | "revoked";

const FILTERS: [MemberFilter, string][] = [
  ["all", "All"],
  ["active", "Active"],
  ["revoked", "Revoked"],
];
const EMPTY: Record<MemberFilter, string> = {
  all: "No members yet.",
  active: "No member is active.",
  revoked: "No member has revoked access.",
};
const ROLES = { admin: "Admin", member: "Member" } as const;
function memberStatus(member: WorkspaceMemberRow): "active" | "revoked" | "inactive" {
  if (member.revokedAt !== null) return "revoked";
  return member.active ? "active" : "inactive";
}

const matches = (member: WorkspaceMemberRow, filter: MemberFilter) =>
  filter === "all" || memberStatus(member) === filter;

function count(value: number, noun: string): string {
  return `${value} ${noun}${value === 1 ? "" : "s"}`;
}

function statusCell(member: WorkspaceMemberRow): string {
  const status = memberStatus(member);
  if (status === "active") return settingsStatus("ok", "Active");
  if (status === "inactive") return settingsStatus("attention", "Inactive");
  return `${settingsStatus("off", "Revoked")}<span class="ds-hint">by ${esc(member.revokedByName ?? member.revokedBy ?? "an admin")}, ${settingsTime(member.revokedAt!)}</span>`;
}

function roleCell(member: WorkspaceMemberRow, own: boolean, lastAdmin: boolean): string {
  const id = esc(member.id);
  const role = ROLES[member.role];
  const status = memberStatus(member);
  const other = member.role === "admin" ? "member" : "admin";
  const roleMenu =
    status === "active" && !lastAdmin
      ? `<button class="settings-menu-button" type="button" id="member-actions-${id}" popovertarget="member-menu-${id}">${role}<span class="sr-only">, change role for ${esc(member.name)}</span><svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg></button><div class="settings-menu" id="member-menu-${id}" popover><button type="button" data-member-role="${id}" value="${other}">Make ${ROLES[other].toLowerCase()}</button></div>`
      : role;
  const access =
    status === "revoked"
      ? `<button ${actionStyle("outline")} type="button" data-member-restore="${id}">Restore access</button>`
      : own || lastAdmin
        ? ""
        : `<button ${actionStyle("outline")} type="button" data-member-revoke="${id}">Revoke access</button>`;
  return roleMenu + access;
}

function memberRow(member: WorkspaceMemberRow, own: boolean, lastAdmin: boolean) {
  const signIn = member.lastSignInAt === null ? "Never" : settingsTime(member.lastSignInAt);
  const activity = `<details><summary>${esc(member.name)}${own ? " (you)" : ""}</summary><span class="ds-hint">${esc(member.email)}</span><dl class="ws-facts"><div><dt>Last sign-in</dt><dd>${signIn}</dd></div><div><dt>Runners</dt><dd>${esc(String(member.runners))}</dd></div><div><dt>Open items</dt><dd>${esc(String(member.openItems))}</dd></div></dl></details>`;
  return `<div class="ds-setting" data-member="${esc(member.id)}"><div>${activity}<div class="ds-markup-slot">${statusCell(member)}</div></div><div class="ds-controls">${roleCell(member, own, lastAdmin)}</div></div>`;
}

function memberRows(
  members: readonly WorkspaceMemberRow[],
  input: { userId: string | null; filter: MemberFilter; query?: string },
): string {
  const usableAdmins = members.filter(
    (member) => member.role === "admin" && memberStatus(member) === "active",
  ).length;
  const term = input.query?.trim().toLowerCase();
  const shown = members.filter(
    (member) =>
      matches(member, input.filter) &&
      (!term ||
        [member.name, member.email, member.role].some((value) =>
          value.toLowerCase().includes(term),
        )),
  );
  if (!shown.length)
    return `<p class="settings-empty">${term ? "No matching members." : EMPTY[input.filter]}</p>`;
  return plainMarkup(
    shown
      .map((member) =>
        memberRow(
          member,
          member.id === input.userId,
          member.role === "admin" && memberStatus(member) === "active" && usableAdmins <= 1,
        ),
      )
      .join(""),
  );
}

function filtersMarkup(members: readonly WorkspaceMemberRow[], shown: MemberFilter): string {
  return `<div data-design-primitive><div class="ds-tabs" role="group" aria-label="Show members"><div class="ds-markup-slot">${FILTERS.map(
    ([filter, label]) =>
      filterTab({
        label,
        count: members.filter((member) => matches(member, filter)).length,
        active: filter === shown,
        id: `member-filter-${filter}`,
        ...{ "data-member-filter": filter },
      }),
  ).join("")}</div></div></div>`;
}

export function revokeDialogMarkup(member: WorkspaceMemberRow): string {
  return `<dialog aria-labelledby="member-revoke-heading" data-member-dialog><form method="dialog" class="dialog-body"><h2 id="member-revoke-heading">Revoke access for ${esc(member.name)}?</h2><p>This cuts off ${esc(member.name)} now:</p><div data-design-primitive><ul class="list-disc space-y-1 pl-6"><li>Signed out of Paws now.</li><li>${count(member.runners, "runner")} revoked.</li><li>${count(member.openItems, "open item")} stopped.</li><li>Can't sign in or delegate to Paws again until an admin restores access.</li></ul></div><div class="dialog-actions"><button class="btn" type="submit" value="cancel">Cancel</button><button class="btn primary" type="submit" value="revoke" data-member-confirm>Revoke access</button></div></form></dialog>`;
}

export function createMembersSettings() {
  let root: HTMLElement | null = null;
  let reader = "";
  let members: WorkspaceMemberRow[] | null = null;
  let filter: MemberFilter = "all";
  let message = "";
  let loading = false;
  let busy = false;

  const slot = (name: string) => root?.querySelector<HTMLElement>(`[data-members-${name}]`) ?? null;

  function say(text: string) {
    message = text;
    const feedback = slot("feedback");
    if (feedback) feedback.textContent = text;
  }

  function paintRefresh() {
    const button = root?.querySelector<HTMLButtonElement>("[data-members-refresh]");
    if (button) button.disabled = loading;
  }

  function paint() {
    const [filters, table] = [slot("filters"), slot("table")];
    if (!filters || !table || !members) return;
    const query = root?.querySelector<HTMLInputElement>("[data-member-query]")?.value;
    const active = members.filter((member) => memberStatus(member) === "active");
    const revoked = members.filter((member) => memberStatus(member) === "revoked").length;
    table.dataset.workspaceStatus = active.length + " active";
    table.dataset.workspaceDetail = revoked ? revoked + " revoked" : "Workspace members";
    workspaceContext(
      table,
      contextSection(
        "Workspace access",
        contextTotal(active.length, "active members") +
          contextFacts([
            ["Admins", active.filter((member) => member.role === "admin").length],
            ["Members", active.filter((member) => member.role === "member").length],
            ["Revoked", revoked],
          ]) +
          contextLink("Audit history", { view: "workspace", page: "audit" }),
      ),
    );
    renderMarkup(filters, filtersMarkup(members, filter));
    renderMarkup(table, memberRows(members, { userId: workspaceUserId(), filter, query }));
  }

  async function load(done = "") {
    if (loading) return;
    const asked = reader;
    loading = true;
    paintRefresh();
    if (!members) say("Loading members…");
    try {
      const response = await fetch("/api/workspaces/members", { cache: "no-store" });
      if (!response.ok)
        throw new Error("Members could not be loaded. Refresh members to try again.");
      const loaded = ((await response.json()) as { members: WorkspaceMemberRow[] }).members;
      if (asked !== reader) return;
      members = loaded;
      paint();
      say(done);
    } catch (error) {
      journalCaught(error, "workspace-members.load.fetch", null);
      say(error instanceof Error ? error.message : "Members could not be loaded.");
    } finally {
      loading = false;
      paintRefresh();
      if (asked !== reader) void load();
    }
  }

  async function change(body: Record<string, unknown>, done: string) {
    if (busy) return;
    busy = true;
    say("Saving…");
    let outcome = done;
    try {
      const response = await fetch("/api/workspaces/members", {
        method: "PUT",
        headers: { "content-type": "application/json", "x-paws-csrf": readCsrfToken(document) },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const data = (await response.json().catch((error) => {
          journalCaught(error, "workspace-members.change.json", null);
          return null;
        })) as { error?: string } | null;
        throw new Error(data?.error ?? "The change could not be saved. Try again.");
      }
    } catch (error) {
      journalCaught(error, "workspace-members.change.fetch", null);
      outcome = error instanceof Error ? error.message : "The change could not be saved.";
    } finally {
      busy = false;
    }
    await load(outcome);
  }

  function confirmRevoke(member: WorkspaceMemberRow) {
    const host = slot("dialog");
    if (!host) return;
    renderMarkup(host, revokeDialogMarkup(member));
    const dialog = host.querySelector<HTMLDialogElement>("dialog")!;
    dialog.addEventListener("close", () => {
      if (dialog.returnValue === "revoke")
        void change({ userId: member.id, revoked: true }, `${member.name} can no longer use Paws.`);
    });
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) dialog.close();
    });
    dialog.showModal();
    dialog.querySelector<HTMLButtonElement>('[value="cancel"]')?.focus();
  }

  function click(event: Event) {
    const target = (event.target as HTMLElement).closest<HTMLButtonElement>(
      "[data-member-filter],[data-member-role],[data-member-revoke],[data-member-restore]",
    );
    if (!target || !members) return;
    const { memberFilter, memberRole, memberRevoke, memberRestore } = target.dataset;
    if (memberFilter) {
      filter = memberFilter as MemberFilter;
      paint();
      return;
    }
    const member = members.find(
      (entry) => entry.id === (memberRole ?? memberRevoke ?? memberRestore),
    );
    if (!member) return;
    // Invariant: Closing the menu gives the focus back to its button before a dialog or a repaint needs it.
    target.closest<HTMLElement>("[popover]")?.hidePopover?.();
    if (memberRevoke) confirmRevoke(member);
    else if (memberRole)
      void change(
        { userId: member.id, role: target.value },
        `${member.name} is now ${target.value === "admin" ? "an admin" : "a member"}.`,
      );
    else
      void change(
        { userId: member.id, revoked: false },
        `${member.name} can sign in again. Their removed runners stay removed.`,
      );
  }

  return {
    mount(next: HTMLElement) {
      const nextReader = workspaceReader();
      if (nextReader !== reader) {
        reader = nextReader;
        members = null;
        filter = "all";
        message = "";
      } else if (next === root) return;
      if (next !== root) next.addEventListener("click", click);
      root = next;
      if (workspaceUserId() === null) {
        renderMarkup(
          root,
          '<p class="settings-empty">Configure workspace sign-in to manage members.</p>',
        );
        return;
      }
      renderMarkup(
        root,
        plainMarkup(
          `<div class="settings-records"><div class="ws-record-tools"><h2>People<div class="ds-markup-slot">${settingsHelp("People", "Expand a name to see their email, last sign-in and work. The workspace must keep an active admin.")}</div></h2><input class="ws-filter" type="search" aria-label="Find a member" placeholder="Find a member" data-member-query><div data-members-filters></div><button ${actionStyle("ghost")} type="button" id="members-refresh" data-members-refresh aria-label="Refresh members" title="Refresh members">${icon(RefreshCw)}</button></div><p class="ds-hint" role="status" data-members-feedback>${esc(message)}</p><div data-members-table></div><div data-members-dialog></div></div>`,
        ),
      );
      const search = root.querySelector<HTMLInputElement>("[data-member-query]");
      if (search) search.oninput = paint;
      root
        .querySelector("[data-members-refresh]")
        ?.addEventListener("click", () => void load("Members refreshed."));
      paintRefresh();
      paint();
      if (!members) void load();
    },
  };
}
