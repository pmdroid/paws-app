import type { StatusRunRoute } from "../contract";
import { esc } from "./format";

export function runRouteValue(route: StatusRunRoute): string {
  if ("none" in route) return `none — ${esc(route.none)}`;
  if (route.restarted)
    return `${esc(route.name)}, then restarted on ${esc(route.restarted.on)}: ${esc(route.restarted.reason)}`;
  const notes = [
    route.reasons.length ? route.reasons.join("; ") : "",
    route.reviewSkipped ? "Independent review skipped when the change fits the route" : "",
  ].filter(Boolean);
  return (
    `${esc(route.name)} (preset ${esc(route.preset)})` +
    notes.map((note) => `<p class="muted">${esc(note)}</p>`).join("")
  );
}
