export const GITHUB_READ_PROMPT =
  "`gh` can read this task's repository: pull requests, issues, Actions runs and logs. It can't write, so it can't comment, merge or run anything again, and it can't read other private repositories.";

/* Why: Without it the agent tries `gh` over and over, because it can't see why nothing answers. */
export const NO_HOST_READ_PROMPT =
  "`gh` doesn't work here, because this Paws has no code host that gives you read access. Work with the files and the Git history of this workspace.";

export function withoutGitHubReadPrompt(prompt: string): string {
  return prompt.replace(`\n\n${GITHUB_READ_PROMPT}`, "").replace(GITHUB_READ_PROMPT, "");
}
