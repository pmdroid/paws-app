import type { SetWorkDependenciesResult } from "../intake";
import type { MemberAddedWork, MemberNewWork, MemberStart } from "../plugins";
import type { RefusalCode, RuntimeReadScope } from "./contract";

export type AddWorkResult = MemberAddedWork;
export type AddWorkRequest = MemberNewWork;
export type StartWorkResult = MemberStart;

export type StartWorkRequest = { id: string; idempotencyKey: string };

/* Invariant: A write the start command refused, written for the person behind the client. `code` is absent when it is plainly refused. The message is a fixed string: it never repeats the title, brief or any other text the client sent. */
export type WriteRefusal = { refused: true; code?: RefusalCode; message: string };

/* Invariant: Write access of a request from outside. Every call takes the scope the request was authorized for; work outside it is not found. Writers go through the start command and never call a tracker. */
export interface WorkWriter {
  addWork(scope: RuntimeReadScope, input: AddWorkRequest): Promise<AddWorkResult | WriteRefusal>;
  startWork(scope: RuntimeReadScope, input: StartWorkRequest): Promise<StartWorkResult>;
  setDependencies(
    scope: RuntimeReadScope,
    input: { key: string; dependsOn: readonly string[] },
  ): Promise<SetWorkDependenciesResult>;
}

export interface FakeWorkWriter extends WorkWriter {
  calls: { tool: "add_work" | "start_work"; scope: RuntimeReadScope; input: unknown }[];
}

export function fakeWorkWriter(answers: {
  addWork?: (scope: RuntimeReadScope, input: AddWorkRequest) => AddWorkResult | WriteRefusal;
  startWork?: (scope: RuntimeReadScope, input: StartWorkRequest) => StartWorkResult;
  setDependencies?: WorkWriter["setDependencies"];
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
    setDependencies:
      answers.setDependencies ?? (async () => ({ ok: false, reason: "not_found" as const })),
  };
}
