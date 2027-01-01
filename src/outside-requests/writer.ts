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
