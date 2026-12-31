export * from "./contract";
export { authorizeRuntimeRead } from "./access";
export type { McpGrant, McpMember, RuntimeAuthorization } from "./access";
export { executionOf, repositoryOf, summaryOf, waitOf } from "./projection";
export { fakeRuntimeReader } from "./reader";
export { fakeWorkControl } from "./control";

export type {
  FakeRuntimeReader,
  IssueDetail,
  QuestionFacts,
  RuntimeReader,
  WorkFacts,
} from "./reader";
export { createMember } from "./member";
export type { MemberOptions } from "./member";
export { createLiveRuntimeReader } from "./live-reader";

export { ATTACHMENT_DENIED_ACTION, createLiveAttachmentStore } from "./attachments";
export type { AttachmentStore } from "./attachments";

export type { AddWorkRequest, AddWorkResult, WorkWriter, WriteRefusal } from "./writer";
export { createLiveWorkWriter, decideMcpStart } from "./live-writer";
export { GITHUB_UNCONFIRMED, unconfirmedRepositoryAccess } from "./start-check";
export type { ReadRepositoryAccess } from "./start-check";

export { decideMcpFileWrite } from "./file-writer";
