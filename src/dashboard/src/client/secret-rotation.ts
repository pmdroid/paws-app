import { journalCaught } from "../journal";
import { clock24, esc } from "./format";
import { settingsButtons, settingsField } from "./settings-forms";
import { settingsStatus } from "./settings-markup";
import { renderMarkup } from "./theme";
import { settingsRow } from "./ui/design-markup";

export type SecretRotation = {
  id: string;
  label: string;
  path: string;
  fields: { name: string; label: string; optional?: boolean; plain?: boolean }[];
  variables?: string[];
  pendable?: boolean;
  note?: string;
};

export function mountSecretRotations(
  parent: Element | null | undefined,
  csrf: string,
  list: SecretRotation[],
) {
  const container = document.createElement("div");
  parent?.append(container);
  const rows = list.map((rotation) => ({
    ...rotation,
    variables: rotation.variables ?? [],
    open: false,
    busy: false,
    result: null as { kind: string; text: string } | null,
    since: null as number | null,
  }));
  type Row = (typeof rows)[number];
  const markup = (row: Row) => {
    const off = row.busy ? " disabled" : "";
    const input = (field: Row["fields"][number]) => {
      const id = `rotate-${row.id}-${field.name}`;
      return settingsField(
        id,
        field.label,
        `<input id="${id}" name="${field.name}" type="${field.plain ? "text" : "password"}" autocomplete="off"${field.optional ? "" : " required"}>`,
      );
    };
    const stored = row.variables.length
      ? `<p class="ds-hint" data-env-source>Set by ${row.variables.map((name) => `<code>${esc(name)}</code>`).join(" and ")} in the service environment</p>`
      : `<p class="ds-hint" data-rotation-current>Set</p>${row.open ? "" : settingsButtons(`<button class="btn" type="button" data-rotate${off}>Rotate</button>`)}`;
    const pending =
      row.since === null
        ? ""
        : `<div data-rotation-pending>${settingsStatus("attention", `Rotation pending since ${clock24(new Date(row.since).toISOString())}`)}</div>${settingsButtons(`<button class="btn" type="button" data-rotation-retry${off}>Retry</button>`)}`;
    const form = row.open
      ? `<form class="settings-stack" autocomplete="off">${row.note ? `<p class="ds-hint">${esc(row.note)}</p>` : ""}${row.fields.map(input).join("")}${settingsButtons(`<button class="btn primary" type="submit"${off}>Rotate ${esc(row.label.replace(/^[A-Z](?=[a-z])/, (letter) => letter.toLowerCase()))}</button><button class="btn" type="button" data-rotation-cancel${off}>Cancel</button>`)}</form>`
      : "";
    const result = row.result
      ? `<div role="${row.result.kind === "success" ? "status" : "alert"}" data-rotation-result="${row.result.kind}">${settingsStatus(row.result.kind === "success" ? "ok" : "bad", row.result.text)}</div>`
      : "";
    return `<div data-rotation="${row.id}">${settingsRow(
      {
        label: row.label,
        ...(row.variables.length ? {} : { hint: "Stored encrypted in Settings." }),
      },
      stored + pending + form + result,
    )}</div>`;
  };
  const paint = () => renderMarkup(container, `<div>${rows.map(markup).join("")}</div>`);
  async function submit(row: Row, form: HTMLFormElement | null) {
    if (row.busy) return;
    const values = form ? new FormData(form) : null;
    const entries = row.fields.map((field) => [
      field.name,
      `${values?.get(field.name) ?? ""}`.trim(),
    ]);
    Object.assign(row, { busy: true, result: null });
    paint();
    try {
      const response = await fetch(row.path, {
        method: "POST",
        headers: { "content-type": "application/json", "x-paws-csrf": csrf },
        body: JSON.stringify(Object.fromEntries(entries.filter(([, value]) => value))),
      });
      const answer = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      const said = (key: string) => (typeof answer?.[key] === "string" ? answer[key] : "");
      if (response.ok)
        return Object.assign(row, {
          open: false,
          since: null,
          result: { kind: "success", text: `Rotated. ${said("message")}`.trim() },
        });
      const reason = said("error") || `Request failed (${response.status}).`;
      const variable = /^Set by environment variable (\w+)/.exec(reason)?.[1];
      if (variable) Object.assign(row, { variables: [variable], open: false });
      if (row.pendable && /\bpending\b|\bRetry\b/.test(reason))
        Object.assign(row, { since: row.since ?? Date.now(), open: false });
      const refused = [403, 409].includes(response.status);
      row.result = {
        kind: refused ? "refused" : "failed",
        text: `${refused ? "Refused" : "Failed"}: ${reason}`,
      };
    } catch (error) {
      journalCaught(error, "secret-rotation.submit.fetch", null);
      row.result = { kind: "failed", text: "Failed: Paws could not be reached. Try again." };
    } finally {
      row.busy = false;
      paint();
    }
  }
  const rowOf = (target: Element) =>
    rows.find((row) => row.id === target.closest<HTMLElement>("[data-rotation]")?.dataset.rotation);
  container.addEventListener("click", (event) => {
    const target = (event.target as Element).closest(
      "[data-rotate], [data-rotation-cancel], [data-rotation-retry]",
    );
    const row = target && rowOf(target);
    if (!target || !row) return;
    if (target.hasAttribute("data-rotation-retry")) return void submit(row, null);
    Object.assign(row, { open: target.hasAttribute("data-rotate"), result: null });
    paint();
    const focus = row.open ? "input, [type=submit]" : "[data-rotate]";
    container
      .querySelector(`[data-rotation="${row.id}"]`)
      ?.querySelector<HTMLElement>(focus)
      ?.focus();
  });
  container.addEventListener("submit", (event) => {
    event.preventDefault();
    const row = rowOf(event.target as Element);
    if (row) void submit(row, event.target as HTMLFormElement);
  });
  paint();
  return {
    container,
    setVariables(id: string, variables: string[]) {
      const row = rows.find((entry) => entry.id === id);
      if (!row || row.variables.join() === variables.join()) return;
      Object.assign(row, { variables, open: false });
      paint();
    },
  };
}
