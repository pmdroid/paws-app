import { z } from "zod";
import { journal, journalCaught } from "../journal";
import type { CodeHost } from "../plugins";
import {
  codeHostReadHeaders,
  codeHostReadRunId,
  isCodeHostReadPath,
  runnerFailureStatus,
} from "../runner-protocol";
import type { RunnerWork } from "../runner-work";
import { runnerGrantToken } from "./grant";

const askedSchema = z.object({
  runId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
  generation: z
    .string()
    .regex(/^[1-9]\d{0,14}$/)
    .transform(Number),
  method: z.string().regex(/^[A-Z]{1,16}$/),
  path: z.string().startsWith("/").max(8192),
  token: z.string(),
});

const REFUSALS = {
  403: "Paws refused this read.",
  409: "This turn has ended.",
  503: "Paws can't read the code host right now. Try again.",
};

const refuse = (status: number, message: string) =>
  Response.json({ message }, { status, headers: { "cache-control": "no-store" } });

/* Security: One read for the agent's command line tool. The repository comes from the run's own
 * command. The code host decides what may be read, and its sign-in never leaves Paws.
 */
export function createCodeHostReadHttp(options: {
  work: Pick<RunnerWork, "authorizeAsync">;
  read: CodeHost["agentRead"];
}) {
  return async (request: Request, runnerId: string): Promise<Response | null> => {
    const url = new URL(request.url);
    if (!isCodeHostReadPath(url.pathname)) return null;
    let run = "unknown";
    const refused = (status: number, message: string) => {
      const reason = message.replace(/\s+/g, " ").slice(0, 300);
      journal(`code-host-read refused run=${run} status=${status} reason=${reason}`);
      return refuse(status, message);
    };
    try {
      const { headers } = request;
      const { method, path, ...access } = askedSchema.parse({
        runId: codeHostReadRunId(url.pathname),
        generation: headers.get("x-paws-read-generation"),
        method: headers.get("x-paws-read-method"),
        path: headers.get("x-paws-read-path"),
        token: runnerGrantToken(request),
      });
      run = access.runId;
      const { command } = await options.work.authorizeAsync({ runnerId, ...access });
      if (request.method !== "POST" || command.type !== "run") return refused(403, REFUSALS[403]);
      if (!options.read) return refused(404, "`gh` isn't available for this code host");
      if (!command.githubRead) return refused(403, REFUSALS[403]);
      const body = new Uint8Array(await request.arrayBuffer());
      const answer = await options
        .read(
          command.repository.id,
          {
            method,
            path,
            headers: new Headers(codeHostReadHeaders(headers)),
            body: body.byteLength === 0 ? null : body,
          },
          { signal: request.signal },
        )
        .catch((error: unknown) => {
          journalCaught(error, "runner-repository-access.createCodeHostReadHttp.read", null);
          return { state: "unavailable", message: REFUSALS[503] } as const;
        });
      if (answer.state !== "ready")
        return refused(answer.state === "refused" ? 403 : 503, answer.message);
      const { status, body: content, headers: given } = answer.value;
      const passed = new Headers(given);
      passed.set("cache-control", "no-store");
      return new Response(content, { status, headers: passed });
    } catch (error) {
      journalCaught(error, "runner-repository-access.createCodeHostReadHttp", null);
      const status = runnerFailureStatus(error);
      return refused(status, REFUSALS[status]);
    }
  };
}
