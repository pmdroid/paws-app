export { BranchMovedError, GitCommandError, type GitExec } from "./types";
export {
  defaultGitExec,
  git,
  gitEnv,
  gitFailureReason,
  isMissingWorkingFolder,
  redact,
  withCredential,
} from "./git";
export { runGitHubGit } from "./git-transport";
export { remoteRefSha } from "./remote-ref";
export { readyValue, RepositoryRefusedError, RepositoryUnavailableError } from "./host-answer";
export {
  PushOutageError,
  isPermanentGitFailure,
  isPushOutage,
  pushOutageCause,
  pushOutageProbeDelayMs,
} from "./transport";
export {
  PUBLICATION_STAGING_FAILURE,
  publicationRemote,
  relayAccess,
  usePublicationRepositories,
} from "./publication";
export { gitTempDirectory, useGitTempDirectory } from "./temp";
export { readRepositoryCopy, type RepositoryCopy, type RepositorySource } from "./repository-copy";
export {
  copyChangedPaths,
  copyMergeBase,
  createRepositoryReader,
  type RepositoryReader,
} from "./repository-reader";
export { createFakeRepositoryAccess } from "./fake";
