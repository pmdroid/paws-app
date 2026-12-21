import type { SetWorkDependenciesResult } from "../intake";
import type {
  AddWorkResult,
  RuntimeErrorCode,
  RuntimeReadScope,
  StartWorkResult,
} from "./contract";

export type AddWorkRequest = {
  title: string;
  brief: string;
  acceptanceCriteria?: string | undefined;
  repository?: string | undefined;
  mode: "code" | "answer" | "artifact" | "plan";
  project?: string | undefined;
  labels?: string[] | undefined;
  idempotencyKey: string;
};

export type StartWorkRequest = { id: string; idempotencyKey: string };

/**
 * A write the start command refused, written for the person behind the client. `code` is the
 * tool error code; absent means `refused`. The message is a fixed string: it never repeats the
 * title, brief or any other text the client sent.
 */
export type WriteRefusal = { refused: true; code?: RuntimeErrorCode; message: string };

/**
 * Write access the MCP tools use. Every call takes the scope the request was authorized for;
 * work outside it is not found. Writers go through the start command and never call a tracker.
 */
export interface WorkWriter {
  addWork(scope: RuntimeReadScope, input: AddWorkRequest): Promise<AddWorkResult | WriteRefusal>;
  startWork(scope: RuntimeReadScope, input: StartWorkRequest): Promise<StartWorkResult>;
  /** Replace the dependencies of one work item in scope. Absent: the tool is not offered. */
  setDependencies?(
    scope: RuntimeReadScope,
    input: { key: string; dependsOn: readonly string[] },
  ): Promise<SetWorkDependenciesResult>;
}

export interface FakeWorkWriter extends WorkWriter {
  calls: { tool: "add_work" | "start_work"; scope: RuntimeReadScope; input: unknown }[];
}

/** A writer that answers from the given functions and records each call. */
export function fakeWorkWriter(answers: {
  addWork?: (scope: RuntimeReadScope, input: AddWorkRequest) => AddWorkResult | WriteRefusal;
  startWork?: (scope: RuntimeReadScope, input: StartWorkRequest) => StartWorkResult;
}): FakeWorkWriter {
  const calls: FakeWorkWriter["calls"] = [];
  return {
    calls,
    async addWork(scope, input) {
      calls.push({ tool: "add_work", scope, input });
      if (answers.addWork === undefined) return { refused: true, message: "No answer." };
      return answers.addWork(scope, input);
    },
    async startWork(scope, input) {
      calls.push({ tool: "start_work", scope, input });
      if (answers.startWork === undefined)
        return {
          id: input.id,
          status: "refused",
          message: "No answer.",
          approvalUrl: null,
          state: null,
        };
      return answers.startWork(scope, input);
    },
  };
}
