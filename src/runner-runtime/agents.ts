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
  RunnerAnyAgentTargetSchema,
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
  let forwarded: z.infer<typeof RunnerAnyAgentTargetSchema>[] = [];
  let refused: RunnerInstalledAgent[] = [];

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
    installed(): RunnerInstalledAgent[] | undefined {
      if (!existsSync(join(base, "agents"))) return undefined;
      const status = readStatus();
      const rows: RunnerInstalledAgent[] = [];
      const plugins = forwarded.filter((target) => !legacyAgent(target.agent));
      for (const agent of [...SUPPORTED_AGENTS, ...plugins.map((target) => target.agent)]) {
        const version = current(agent);
        if (version === null && legacyAgent(agent)) continue;
        const done = status[agent]?.request;
        const target = forwarded.find((entry) => entry.agent === agent);
        const answered = target && done?.id === target.id ? done : undefined;
        /* Invariant: A plugin is current only once the installer saved a successful receipt for
         * this target and its launcher exists; withdrawal clears the receipt first, so a re-added
         * plugin is not reported current before its launcher is back.
         */
        const usable =
          version !== null &&
          (legacyAgent(agent) ||
            (answered?.status === "installed" &&
              answered.version === version &&
              existsSync(join(base, "plugin-bin", agent))));
        if (usable) rows.push({ agent, version, status: "current" });
        if (!target) continue;
        // Why: A refused request for the version already current must still reach Paws.
        if (usable && target.version === version && answered?.status !== "failed") continue;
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
      return [...rows, ...refused];
    },
    apply(targets: unknown): void {
      const accepted: typeof forwarded = [];
      const rejected: RunnerInstalledAgent[] = [];
      for (const entry of RunnerAgentTargetsSchema.parse(targets)) {
        if (entry.agent === "grok") continue;
        const checked = RunnerAnyAgentTargetSchema.safeParse(entry);
        if (checked.success) accepted.push(checked.data);
        else {
          const fields = [...new Set(checked.error.issues.map((issue) => issue.path.join(".")))];
          const error = `Paws sent a target this runner refuses: ${fields.join(", ") || "its shape"}`;
          rejected.push({
            agent: entry.agent,
            version: entry.version,
            status: "failed",
            target: entry.id,
            error: error.slice(0, 500),
          });
        }
      }
      forwarded = accepted;
      refused = rejected;
      const content = JSON.stringify({
        format: 1,
        requests: accepted.map(
          ({ id, agent, version, integrity, nativeVersion, packages, ...rest }) => ({
            id,
            agent,
            version,
            integrity,
            nativeVersion,
            packages,
            ...("program" in rest
              ? { program: { package: rest.program.package, command: rest.program.command } }
              : {}),
          }),
        ),
      });
      /* Why: Written once after every start, so a switch still waiting when the host restarted
       * resumes.
       */
      if (content === written) return;
      const partial = join(dirname(requests), `.agent-requests-${randomUUID()}.partial`);
      try {
        writeFileSync(partial, content, { mode: 0o600 });
        renameSync(partial, requests);
        written = content;
      } finally {
        rmSync(partial, { force: true });
      }
    },
  };
}

export type RunnerAgents = ReturnType<typeof openRunnerAgents>;
