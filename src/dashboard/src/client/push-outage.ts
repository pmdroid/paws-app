import type { StatusPushOutage } from "../contract";
import { esc, safeHref, utcClock } from "./format";
import { codeHostLabel } from "./running-code-host";

export function renderPushOutages(data: { pushOutages?: readonly StatusPushOutage[] }): string {
  return (data.pushOutages ?? []).map(banner).join("");
}

function banner(outage: StatusPushOutage): string {
  const since = `${outage.since.slice(0, 10)} ${utcClock(outage.since)} UTC`;
  const href = outage.installationUrl ? safeHref(outage.installationUrl) : null;
  return `<section class="settings-message push-outage" role="alert" aria-label="${esc(`Push outage on ${outage.repository}`)}">
    <p><b>${esc(outage.repository)}</b>: ${esc(codeHostLabel() ?? "The code host")} refuses pushes from the Paws app since ${esc(since)}. Pushes wait and retry.</p>
    <p class="muted">Next try at ${esc(utcClock(outage.nextProbeAt))} UTC. Last error from the code host:</p>
    <pre class="whitespace-pre-wrap [overflow-wrap:anywhere]">${esc(outage.lastError)}</pre>
    ${href ? `<p class="mt-3"><a class="btn" href="${esc(href)}" target="_blank" rel="noopener noreferrer">Check the App's permissions and repository access</a></p>` : ""}
  </section>`;
}
