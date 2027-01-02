import { RunnerRequestError } from "../src/runner-daemon";
import type { RunnerRefusal } from "../src/runner-protocol";
import { createRunnerTranscriptsHttp, type RunnerTranscripts } from "../src/runner-transcripts";
import { createRunnerWorkHttp, type RunnerWork } from "../src/runner-work";

async function received(answer: Response | null, path: string): Promise<RunnerRequestError> {
  const body = (await answer!.json()) as { error: string; code?: RunnerRefusal };
  return new RunnerRequestError(answer!.status, "POST", path, 1, body.error, body.code);
}

/* Invariant: What Paws answers when it fails with this error, from the handler that really answers. */
export async function workAnswer(error: Error): Promise<Response> {
  const work = { commands: () => Promise.reject(error) } as unknown as RunnerWork;
  const request = new Request("http://paws/v1/commands");
  return (await createRunnerWorkHttp(work)(request, "runner"))!;
}

export const workRefusal = async (error: Error, path = "/v1/commands") =>
  received(await workAnswer(error), path);

export async function transcriptRefusal(error: Error) {
  const refuse = () => Promise.reject(error);
  const transcripts = { upload: refuse, finish: refuse } as unknown as RunnerTranscripts;
  const path = "/v1/runs/run/transcript/finish";
  const request = new Request(`http://paws${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${"a".repeat(43)}`, "content-type": "application/json" },
    body: JSON.stringify({
      ...{ generation: 1, executionId: `0${"1".repeat(25)}` },
      ...{ offset: 0, sizeBytes: 0, sha256: "0".repeat(64) },
    }),
  });
  return received(await createRunnerTranscriptsHttp(transcripts)(request, "runner"), path);
}
