import "./github-runtime";
import { gitHubRepository } from "../packages/plugin-github/src/host";
import type { RepositoryBinding } from "../src/core";
import type { GitExec } from "../src/git";
import type { GitHubBinding } from "../packages/plugin-github/src/github";

type Binding = GitHubBinding & { gitExec?: GitExec };

/* Why: The loop takes a repository on its code host. A test has the GitHub client behind it. */
export const forGitHub =
  (binding: (repository: RepositoryBinding) => Binding | null) =>
  (repository: RepositoryBinding) => {
    const found = binding(repository);
    return found && gitHubRepository(found, repository);
  };
