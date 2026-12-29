import type { StatusRunRoute } from "../contract";
import { esc } from "./format";

export function runRouteValue(route: StatusRunRoute): string {
  if ("none" in route) return `none — ${esc(route.none)}`;
  const { restarted } = route;
  const notes = [
    restarted ? "" : route.reasons.join("; "),
    route.checks ? `Checks: profile ${route.checks}` : "",
  ].filter(Boolean);
  return (
    (restarted
      ? `${esc(route.name)}, then restarted on ${esc(restarted.on)}: ${esc(restarted.reason)}`
      : `${esc(route.name)} (preset ${esc(route.preset)})`) +
    notes.map((note) => `<p class="muted">${esc(note)}</p>`).join("")
  );
}
