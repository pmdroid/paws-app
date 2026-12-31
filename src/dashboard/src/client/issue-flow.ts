import type { StatusItem, StatusItemFlow } from "../contract";
import { esc } from "./format";
import { routeHref } from "./route";

const WHY: Record<StatusItemFlow["why"], string> = {
  label: "chosen by a label",
  "team default": "the default of its team",
  default: "the default",
  shipped: "part of Paws",
};

export const flowHref = ({ run }: Pick<StatusItemFlow, "run">): string =>
  `${routeHref({ view: "overview" }).replace(/\/$/, "")}/workflows/runs/${encodeURIComponent(run)}`;

export function waitText({ waits }: Pick<StatusItemFlow, "waits">): string {
  if (!waits?.length) return "Waits for its flow";
  return `Waits for ${waits.map(({ step, reason }) => (reason ? `${step}: ${reason}` : step)).join(", ")}`;
}

export function flowLine({ flow }: Pick<StatusItem, "flow">): string {
  if (!flow) return "";
  const from = [flow.file, WHY[flow.why]].filter((part) => part !== null).join(", ");
  return `<p class="issue-origin" data-issue-flow>Flow: <a href="${esc(flowHref(flow))}">${esc(flow.title)}</a> (${esc(from)}).${flow.waits ? ` <span>${esc(waitText(flow))}</span>` : ""}</p>`;
}
