import { z } from "zod";
import { jsonResponse, readBoundedJson } from "../webhook-body";
import type { Db } from "../db";
import { journalCaught } from "../journal";
import {
  runnerFailureStatus,
  runnerRefusal,
  RunnerRepositoryCommandResultSchema,
} from "../runner-protocol";
import { issueRepositoryCommandGrant, recordRepositoryCommandResult } from "./commands";

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const RESULT_BODY_LIMIT = 1_200_000;

export function createRepositoryCommandsHttp(options: { store: Db; now?: () => number }) {
  const now = options.now ?? Date.now;
  return async (request: Request, runnerId: string): Promise<Response | null> => {
    const path = /^\/v1\/repository-commands\/([^/]+)\/(grant|result)$/.exec(
      new URL(request.url).pathname,
    );
    if (!path) return null;
    try {
      if (request.method !== "POST") throw new Error("POST is required.");
      const commandId = id.parse(decodeURIComponent(path[1]!));
      if (path[2] === "grant") {
        z.strictObject({}).parse(await readBoundedJson(request, 4096));
        return jsonResponse(
          await issueRepositoryCommandGrant(options.store, { runnerId, commandId }, now()),
        );
      }
      const result = RunnerRepositoryCommandResultSchema.parse(
        await readBoundedJson(request, RESULT_BODY_LIMIT),
      );
      return jsonResponse(
        await recordRepositoryCommandResult(options.store, { runnerId, commandId, result }, now()),
      );
    } catch (error) {
      journalCaught(error, "runner-repository-commands.http", null);
      return jsonResponse(
        { error: "Repository command request is denied or invalid.", ...runnerRefusal(error) },
        runnerFailureStatus(error),
      );
    }
  };
}
