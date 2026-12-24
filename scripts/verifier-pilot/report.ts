import { createHash } from "node:crypto";
import { get } from "node:http";

type Result = "pass" | "fail" | "unknown" | "timeout" | "missing";
const targets = ["old", "new", "empty"] as const;
type Target = (typeof targets)[number];
type Probe = { path: string; expectedBody?: string };
export type Scenario = { id: string; text: string; mustKeep?: boolean; probe?: Probe };
export type Launcher = (target: Target) => { port: number; close(): Promise<void> };
type Run = {
  target: Target;
  result: Result;
  probeHash: string;
  request: { method: "GET"; path: string };
  response: { status: number; body: string } | null;
  exitCode: 0 | 1 | null;
  durationMs: number;
  cleanedUp: boolean;
};

export function classify(old: Result, current: Result, empty: Result, mustKeep = false) {
  if (empty === "pass") return "discarded";
  if ([old, current, empty].includes("missing")) return "missing";
  if (
    empty !== "fail" ||
    (old !== "pass" && old !== "fail") ||
    (current !== "pass" && current !== "fail")
  )
    return "unknown";
  if (current === "fail") return old === "pass" ? "regression" : "both_failed";
  if (old === "fail") return "proven";
  return mustKeep ? "preserved" : "already_passed";
}

const hash = (bytes: string) => createHash("sha256").update(bytes).digest("hex");

function read(port: number, path: string, signal: AbortSignal) {
  // Security: The fixture supplies only a loopback port. Ignore environment proxies and never follow redirects.
  return new Promise<NonNullable<Run["response"]>>((resolve, reject) => {
    const request = get({ hostname: "127.0.0.1", port, path, agent: false, signal }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        body += chunk;
      });
      response.on("error", reject);
      response.on("end", () => resolve({ status: response.statusCode!, body }));
    });
    request.on("error", reject);
  });
}

const limitMs = 500;
async function record(
  target: Target,
  probe: Probe,
  probeHash: string,
  launch: Launcher,
  budget: AbortSignal,
) {
  const start = performance.now();
  const signal = AbortSignal.any([budget, AbortSignal.timeout(limitMs)]);
  const run: Run = {
    target,
    result: "unknown",
    probeHash,
    request: { method: "GET", path: probe.path },
    response: null,
    exitCode: null,
    durationMs: 0,
    cleanedUp: false,
  };
  let candidate: ReturnType<Launcher> | undefined;
  try {
    candidate = launch(target);
    const response = await read(candidate.port, probe.path, signal);
    run.response = response;
    const pass =
      response.status === 200 &&
      (probe.expectedBody === undefined || response.body === probe.expectedBody);
    run.result = pass ? "pass" : "fail";
    run.exitCode = pass ? 0 : 1;
  } catch {
    run.result = signal.aborted ? "timeout" : "unknown";
  } finally {
    await candidate?.close();
    run.cleanedUp = true;
    run.durationMs = Math.round(performance.now() - start);
  }
  return run;
}

async function compare(scenario: Scenario, launch: Launcher, budget: AbortSignal) {
  const { id, text, mustKeep = false, probe } = scenario;
  const probeHash = probe ? hash(JSON.stringify(probe)) : null;
  const runs: Run[] = [];
  if (probe && probeHash) {
    for (const target of targets) {
      if (budget.aborted) break;
      runs.push(await record(target, probe, probeHash, launch, budget));
    }
  }
  const outcome = classify(
    runs[0]?.result ?? "missing",
    runs[1]?.result ?? "missing",
    runs[2]?.result ?? "missing",
    mustKeep,
  );
  const reasons = {
    proven: "Only the new candidate passed this check.",
    regression: "The new candidate failed a previously passing check.",
    preserved: "Both passed a required compatibility check.",
    already_passed: "The old candidate already passed, so this does not demonstrate a change.",
    both_failed: "Both failed. Check the probe and the implementation.",
    discarded: "The empty server also passed this check.",
    unknown: "A run did not return a usable response.",
    missing: "No check or incomplete results.",
  };
  return { id, text, mustKeep, probe, probeHash, runs, outcome, reason: reasons[outcome] };
}

const commandLimitMs = 15000;
export async function runPilot(
  scenarios: readonly Scenario[],
  launch: Launcher,
  budget = AbortSignal.timeout(commandLimitMs),
) {
  const entries = [];
  for (const scenario of scenarios) entries.push(await compare(scenario, launch, budget));
  return {
    mode: "report-only",
    scenariosHash: hash(JSON.stringify(scenarios)),
    launcherHash: hash(launch.toString()),
    limitMs,
    commandLimitMs,
    timedOut: budget.aborted,
    entries,
  };
}
