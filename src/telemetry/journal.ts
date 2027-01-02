import { setJournalSink } from "../journal";
import type { MonitoringSettings } from "../plugins";
import { redactSecretShapes } from "../project-context";
import type { Telemetry } from "./telemetry";

const LEVELS: readonly MonitoringSettings["journal"]["minLevel"][] = [
  "debug",
  "info",
  "warning",
  "error",
];
// Invariant: An export that fails writes these lines. Sending them would make a failing export feed itself.
const OWN_LINES =
  /^(?:OTLP \S+ export failed|catch item=.*? operation=telemetry\.(?:flush|close)(?: |$))/;

export function sendJournalLines(
  telemetry: Pick<Telemetry, "sendLogs">,
  { minLevel }: MonitoringSettings["journal"],
): () => void {
  const lowest = LEVELS.indexOf(minLevel);
  return setJournalSink((line, level, print) => {
    print(line, level);
    if (LEVELS.indexOf(level) < lowest || OWN_LINES.test(line)) return;
    // Why: The scan for random text also hides long operation names, so the attributes go without it.
    const named = redactSecretShapes(line, false);
    const item = /\bitem(?:=|Id: ")([^\s"]+)/.exec(named)?.[1];
    const operation = /\boperation=(\S+)/.exec(named)?.[1];
    telemetry.sendLogs([
      {
        body: redactSecretShapes(line),
        event: "paws.journal",
        at: Date.now(),
        severity: level,
        attributes: {
          ...(item === undefined || item === "none" ? {} : { "paws.item_id": item }),
          ...(operation === undefined ? {} : { "paws.operation": operation }),
        },
      },
    ]);
  });
}
