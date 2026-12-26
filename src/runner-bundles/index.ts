import {
  createLocalRunFileObjects,
  createS3RunFileObjects,
  loadRunFileKey,
  RUN_FILE_KINDS,
  type RunFileObjects,
} from "../run-files";

export {
  createRunBundles,
  RunBundleConflictError,
  RunBundleCorruptError,
  RUN_BUNDLE_RESERVATION_MS,
  type RunBundleReceipt,
  type RunBundles,
} from "./store";
export { createRunBundlesHttp } from "./http";
export { PUBLISH_BUNDLE_JOB } from "../db";
export { checkRebase, checkRunHistory } from "./checks";
export {
  answerForFailure,
  PublicationRefusedError,
  publishStoredBundle,
  type AllowedPositions,
  type KeepCommits,
  type PublicationCheck,
  type PublishBundlePayload,
  type StoredBundlePublication,
} from "./publish";

export type RunBundleObjects = RunFileObjects;
export const RUN_BUNDLE_KEY_FILE = RUN_FILE_KINDS.run_bundle.keyFile;
export const loadRunBundleKey = (path: string) => loadRunFileKey("run_bundle", path);
export const createLocalRunBundleObjects = (root: string) =>
  createLocalRunFileObjects("run_bundle", root);
export const createS3RunBundleObjects = (options: Parameters<typeof createS3RunFileObjects>[1]) =>
  createS3RunFileObjects("run_bundle", options);
