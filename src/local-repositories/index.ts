export { accessByRepository, repositorySourceFor } from "./access";
export { createLocalRepositories, type LocalRepositories } from "./folders";
export {
  handleLocalChangeRequest,
  handleLocalRepositoriesRequest,
  isLocalRepositoriesPath,
  LOCAL_CHANGE_PATH,
  LOCAL_REPOSITORIES_PATH,
} from "./http";

export { FOLDER_REFUSALS, type RepositorySource } from "./types";
export { HTTP_CONTRACTS, localRepositoryContracts } from "./http-contracts";

export { inspectProjectPolicy, createPolicyCommit, type PolicyResult } from "./setup-policy";
