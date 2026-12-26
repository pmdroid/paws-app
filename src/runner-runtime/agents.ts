import { SUPPORTED_AGENTS } from "../core";
import { journalCaught } from "../journal";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  legacyAgent,
  RunnerAgentTargetsSchema,
  RunnerAgentVersionSchema,
  type RunnerInstalledAgent,
} from "../runner-protocol";

export const RUNNER_AGENTS_BASE = "/opt/paws-runner";
export const RUNNER_AGENT_REQUESTS = "/var/lib/paws-runner/agent-requests.json";
export const RUNNER_AGENT_STATUS = "/var/lib/paws-runner-agents/status.json";

const request = z.object({
  id: z.string(),
  version: RunnerAgentVersionSchema,
  status: z.enum(["installing", "waiting", "installed", "failed"]),
  sessions: z.number().int().min(0).max(1024).optional(),
  error: z.string().optional(),
});
const StatusSchema = z.object({
  format: z.literal(1),
  agents: z.record(z.string(), z.object({ request: request.nullable().optional() })),
});

export function openRunnerAgents(
  options: {
    base?: string;
    requests?: string;
    status?: string;
    onError?: (error: Error) => void;
  } = {},
) {
  const base = options.base ?? RUNNER_AGENTS_BASE;
  const requests = options.requests ?? RUNNER_AGENT_REQUESTS;
  const statusPath = options.status ?? RUNNER_AGENT_STATUS;
  let written: string | null = null;
  let forwarded: z.infer<typeof RunnerAgentTargetsSchema> = [];

  /* Security: A plugin program lives apart from the built-in agents, so withdrawing a plugin can
   * only ever delete plugin folders.
   */
  const folder = (agent: string) =>
    join(base, legacyAgent(agent) ? "agents" : "plugin-agents", agent);
  function current(agent: string): string | null {
    try {
      const target = readlinkSync(join(folder(agent), "current"));
      return RunnerAgentVersionSchema.safeParse(target).success ? target : null;
    } catch (caughtError1) {
      journalCaught(caughtError1, "agents.current.readlinkSync", null);
      return null;
    }
  }
  function readStatus(): z.infer<typeof StatusSchema>["agents"] {
    try {
      return StatusSchema.parse(JSON.parse(readFileSync(statusPath, "utf8"))).agents;
    } catch (error) {
      journalCaught(error, "agents.readStatus.parse", null, "optional file may be absent");
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        options.onError?.(new Error("Runner agent install status is unreadable."));
      return {};
    }
  }

  return {
    installed(detailed = false): RunnerInstalledAgent[] | undefined {
      if (!existsSync(join(base, "agents"))) return undefined;
      const status = readStatus();
      const rows: RunnerInstalledAgent[] = [];
      const plugins = forwarded.filter((target) => !legacyAgent(target.agent));
      for (const agent of [...SUPPORTED_AGENTS, ...plugins.map((target) => target.agent)]) {
        const version = current(agent);
        if (version === null && legacyAgent(agent)) continue;
        if (version !== null && legacyAgent(agent))
          rows.push({ agent, version, status: "current" });
        const target = forwarded.find((entry) => entry.agent === agent);
        if (!target) continue;
        const done = status[agent]?.request;
        const answered = done?.id === target.id ? done : undefined;
        // Why: A refused request for the version already current must still reach Paws.
        if (target.version === version) {
          if (legacyAgent(agent) && answered?.status !== "failed") {
            if (
              detailed &&
              !("program" in target) &&
              answered?.status === "installed" &&
              answered.version === version
            )
              rows.at(-1)!.implementation = { kind: "builtin", integrity: target.integrity };
            continue;
          }
          if (
            !legacyAgent(agent) &&
            answered?.status === "installed" &&
            answered.version === version &&
            existsSync(join(base, "plugin-bin", agent))
          ) {
            rows.push({ agent, version, status: "current", target: target.id });
            continue;
          }
        }
        if (answered?.status === "failed")
          rows.push({
            agent,
            version: target.version,
            status: "failed",
            target: target.id,
            error: (answered.error ?? "").slice(0, 500) || "The install failed.",
          });
        else if (answered?.status === "waiting")
          rows.push({
            agent,
            version: target.version,
            status: "waiting",
            target: target.id,
            ...(answered.sessions === undefined ? {} : { sessions: answered.sessions }),
          });
        else rows.push({ agent, version: target.version, status: "installing", target: target.id });
      }
      return rows;
    },
    apply(targets: readonly unknown[]): void {
      const accepted = RunnerAgentTargetsSchema.parse(targets).filter(
        (target) => target.agent !== "grok",
      );
      const content = JSON.stringify({
        format: 1,
        requests: accepted.map((target) => {
          if (!("program" in target)) return target;
          const { package: name, command } = target.program;
          return { ...target, program: { package: name, command } };
        }),
      });
      /* Why: Written once after every start, so a switch still waiting when the host restarted
       * resumes.
       */
      if (content === written) return;
      const partial = join(dirname(requests), `.agent-requests-${randomUUID()}.partial`);
      try {
        writeFileSync(partial, content, { mode: 0o600 });
        renameSync(partial, requests);
        forwarded = accepted;
        written = content;
      } finally {
        rmSync(partial, { force: true });
      }
    },
  };
}

export type RunnerAgents = ReturnType<typeof openRunnerAgents>;
