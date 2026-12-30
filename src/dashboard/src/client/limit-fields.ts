import { journalCaught } from "../journal";
import { errorBanner } from "./page-states";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { settingsNumber } from "./settings-markup";
import { settingsRow } from "./ui/design-markup";

export function limitRow(
  label: string,
  hint: string,
  field: Parameters<typeof settingsNumber>[0],
  extra = "",
): string {
  return settingsRow(
    { label, help: hint, controlId: field.id },
    `${settingsNumber(field)}<p class="settings-field-error" id="${esc(field.id)}-error" role="alert" hidden></p>${extra}`,
  );
}

export function limitText(root: HTMLElement, id: string): string {
  const input = root.querySelector<HTMLInputElement>(`#${id}`);
  if (!input) return "";
  return input.validity?.badInput ? "invalid" : input.value.trim();
}

export function showLimitProblems(
  root: HTMLElement,
  problems: Record<string, string | undefined>,
): void {
  for (const [id, problem] of Object.entries(problems)) {
    const input = root.querySelector<HTMLInputElement>(`#${id}`);
    const holder = root.querySelector<HTMLElement>(`#${id}-error`);
    if (!input || !holder) continue;
    if (holder.textContent !== (problem ?? "")) holder.textContent = problem ?? "";
    holder.hidden = !problem;
    input.setAttribute(
      "aria-describedby",
      `${id}-hint ${id}-default${problem ? ` ${id}-error` : ""}`,
    );
    if (problem) input.setAttribute("aria-invalid", "true");
    else input.removeAttribute("aria-invalid");
  }
}

export function focusFirstProblem(
  root: HTMLElement,
  problems: Record<string, string | undefined>,
): void {
  const id = Object.keys(problems).find((field) => problems[field]);
  if (id) root.querySelector<HTMLInputElement>(`#${id}`)?.focus();
}

class SettingsError extends Error {
  constructor(
    message: string,
    status: number,
    readonly fromServer: boolean,
  ) {
    super(message, { cause: status });
  }
}

export function loadDetail(error: unknown): string {
  return error instanceof SettingsError && error.fromServer ? error.message : "";
}

export function loadFailed(resource: string, retry: string, detail: string): string {
  return errorBanner(`Couldn't load ${resource}.`, detail, retry);
}

export async function limitRequest<T>(engine: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(new URL(path, engine), {
    method: body ? "PUT" : "GET",
    cache: "no-store",
    headers: {
      Accept: "application/json",
      ...(body
        ? { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) }
        : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json().catch((error) => {
    journalCaught(error, "limit-fields.limitRequest.json", null);
    return null;
  });
  if (!response.ok || data === null)
    throw typeof data?.error === "string"
      ? new SettingsError(data.error, response.status, true)
      : new SettingsError(`Request failed (${response.status}).`, response.status, false);
  return data as T;
}
