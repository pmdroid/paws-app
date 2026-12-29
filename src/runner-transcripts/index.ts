import {
  createFakeRunFileObjects,
  createLocalRunFileObjects,
  createS3RunFileObjects,
  loadRunFileKey,
  RUN_FILE_KINDS,
  type RunFileObjects,
} from "../run-files";

export {
  RunnerTranscriptChunkSchema,
  RunnerTranscriptFinishSchema,
  RUNNER_TRANSCRIPT_CHUNK_BYTES,
  RUNNER_TRANSCRIPT_MAX_BYTES,
  type RunnerTranscriptChunk,
  type RunnerTranscriptFinish,
} from "./schema";
export {
  createRunnerTranscripts,
  RUNNER_TRANSCRIPT_ENCRYPT_JOB,
  type RunnerTranscripts,
} from "./store";
export { encryptRunnerTranscripts } from "./encrypt";
export { createRunnerTranscriptsHttp } from "./http";

export type RunnerTranscriptObjects = RunFileObjects;
export const RUNNER_TRANSCRIPT_KEY_FILE = RUN_FILE_KINDS.transcript.keyFile;
export const loadRunnerTranscriptKey = (path: string) => loadRunFileKey("transcript", path);
export const createLocalRunnerTranscriptObjects = (root: string) =>
  createLocalRunFileObjects("transcript", root);
export const createS3RunnerTranscriptObjects = (
  options: Parameters<typeof createS3RunFileObjects>[1],
) => createS3RunFileObjects("transcript", options);
export const createFakeRunnerTranscriptObjects = createFakeRunFileObjects;
export { fullAgentTranscript, readLocalAgentTranscript } from "./transcript";
export { sessionSecrets, redactCloseoutText } from "./redact";
export { sessionPassages, SESSION_RULES_VERSION } from "./passages";
export { sessionCleaner } from "./redact";
