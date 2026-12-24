import type { RunAgentOptions } from "../src/acp";
import type { EvidenceInput } from "../src/evidence";
import type { StageHost } from "../src/loop";
import type { LoggedCommandRequest } from "../src/closeout-spec";
import { definePlugin, type VerifyInput, type StagePlugin, type StageNeed } from "../src/plugins";

export const attempt: Omit<VerifyInput, "config"> = {
  itemId: "item",
  attemptId: "run",
  round: 1,
  repository: "acme/widgets",
  branch: "paws/widget",
  base: "a".repeat(40),
  head: "b".repeat(40),
  policyDigest: "policy",
  scenarioDigest: "scenario",
  brief: {
    source: "fake",
    issueId: "widget",
    identifier: "WEB-1",
    title: "Sort widgets",
    description: null,
    acceptanceCriteria: "Sort by size",
  },
};

export function stage<N extends StageNeed>(
  needs: readonly N[],
  run: StagePlugin<N>["run"],
): StagePlugin<N> {
  return {
    definition: definePlugin({
      kind: "stage",
      name: "verify-widgets",
      apiVersion: 1,
      implementationVersion: "1",
      needs,
      configSchema: {
        type: "object",
        properties: { count: { type: "number" } },
        additionalProperties: false,
      },
    }),
    phase: "verify",
    run,
  };
}

export function stageFixture() {
  const commands: LoggedCommandRequest[] = [];
  const turns: RunAgentOptions[] = [];
  const drafts: EvidenceInput[] = [];
  const progress: string[] = [];
  const controller = new AbortController();
  let closed = 0;
  const host: StageHost = {
    signal: controller.signal,
    async assertCurrent() {},
    candidate: {
      commands: {
        async runLogged(request) {
          commands.push(request);
          return {
            argv: request.argv,
            exitCode: 0,
            timedOut: false,
            dirty: false,
            headMoved: false,
            durationMs: 1,
            truncated: false,
            artifacts: [],
          };
        },
      },
      launch: {
        cwd: "/candidate",
        argv: ["trusted", "serve"],
        timeoutSeconds: 30,
        artifactPath: "artifact",
        logFile: "private-log",
      },
      async close() {
        closed++;
      },
    },
    isolatedVerifier: {
      implementer: { session: "author", model: "author-model", provider: "synthetic" },
      differentModel: true,
      workspace: "/observation",
      pawsRoot: "/private",
      prompt: "Observe the fixture",
      profile: { agent: "codex", model: "examiner" },
      timeoutMs: 900,
      async run(request) {
        turns.push(request);
        await request.onEvent?.({
          type: "session_update",
          sessionId: "private-session",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: JSON.stringify([
                {
                  severity: "P2",
                  location: "widget",
                  explanation: "Wrong order",
                  evidence: "3 before 1",
                },
              ]),
            },
          },
        });
        return {
          role: "reviewer",
          identity: { session: "private-session", provider: "synthetic", model: "examiner" },
          stopReason: "end_turn",
          timedOut: false,
          cancelled: false,
          authRequired: false,
          agentExited: true,
          transcriptPath: "private-transcript",
        };
      },
    },
    evidence: {
      async save(input) {
        drafts.push(input);
        return {
          ...input,
          id: "picture",
          mediaType: "image/png",
          sizeBytes: 10,
          createdAt: 1,
          sha256: "d".repeat(64),
          assetUrl: "private-url",
        };
      },
    },
    async reportProgress(note) {
      progress.push(note);
    },
  };
  return { host, controller, commands, turns, drafts, progress, closed: () => closed };
}
