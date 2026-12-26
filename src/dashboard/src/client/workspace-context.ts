import { esc } from "./format";
import { renderMarkup } from "./theme";
import { routeHref, type Route } from "./route";

export function contextLink(label: string, route: Route): string {
  return `<a class="ws-link" href="${esc(routeHref(route))}">${esc(label)}<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M4 12h16m-6-6 6 6-6 6"/></svg></a>`;
}

export function contextFacts(rows: readonly (readonly [string, string | number])[]): string {
  return `<dl class="ws-facts">${rows.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(String(value))}</dd></div>`).join("")}</dl>`;
}

export function contextTotal(value: string | number, unit = "") {
  return `<div class="ws-total">${esc(String(value))} <small>${esc(unit)}</small></div>`;
}

export function contextMeter(label: string, used: number, limit: number) {
  if (!(Number.isFinite(limit) && limit > 0 && Number.isFinite(used))) return "";
  return `<meter aria-label="${esc(label)}" class="ws-meter" min="0" value="${Math.max(0, Math.min(used, limit))}" max="${limit}"></meter>`;
}

export function contextSection(title: string, body: string) {
  return `<section><h2>${esc(title)}</h2>${body}</section>`;
}

export function workspaceContext(
  root: Element,
  html: string,
  slot: "summary" | "related" | "audit" = "summary",
) {
  const target = root.closest(".ws-layout")?.querySelector(`[data-ws-${slot}]`);
  if (target) renderMarkup(target, html ? `<div data-design-primitive>${html}</div>` : "");
}
