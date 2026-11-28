import { journalCaught } from "../../journal";
import type { ProofScenario } from "./progress";

const MAX_SCENARIOS = 200;
const MAX_LINE_CHARS = 1_000;

export function proofScenarioLines() {
  let partial = "";
  const scenarios: ProofScenario[] = [];
  const add = (line: string) => {
    const scenario = proofScenario(line);
    if (scenario && scenarios.length < MAX_SCENARIOS) scenarios.push(scenario);
  };
  return {
    push(text: string): void {
      const lines = (partial + text).split("\n");
      partial = (lines.pop() ?? "").slice(-MAX_LINE_CHARS);
      lines.forEach(add);
    },
    list(): ProofScenario[] {
      add(partial);
      partial = "";
      return [...scenarios];
    },
  };
}

export function storedProofScenarios(value: unknown): ProofScenario[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const kept = value.flatMap((entry) => {
    const scenario = proofScenario(`proof-scenario ${JSON.stringify(entry)}`);
    return scenario ? [scenario] : [];
  });
  return kept.length > 0 ? kept.slice(0, MAX_SCENARIOS) : undefined;
}

export function stdoutProofScenarios(stdout: string): ProofScenario[] | undefined {
  const lines = proofScenarioLines();
  lines.push(stdout);
  const found = lines.list();
  return found.length > 0 ? found : undefined;
}

function proofScenario(line: string): ProofScenario | undefined {
  const match = /^proof-scenario (\{.*\})\s*$/.exec(line);
  if (!match || match[1]!.length > MAX_LINE_CHARS) return undefined;
  try {
    const { name, ms, passed } = JSON.parse(match[1]!) as Record<string, unknown>;
    if (typeof name !== "string" || typeof passed !== "boolean") return undefined;
    if (typeof ms !== "number" || !Number.isSafeInteger(ms) || ms < 0) return undefined;
    return { name: name.slice(0, 200), ms, passed };
  } catch (error) {
    journalCaught(error, "proofScenarios.parse", null, "a malformed scenario line is skipped");
    return undefined;
  }
}
