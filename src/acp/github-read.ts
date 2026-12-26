export const GITHUB_READ_PROMPT =
  "`gh` is signed in with read-only access to this task's repositories. Use it to read pull requests, issues, Actions runs and logs. It can't write, and it can't read other repositories.";

/* Why: Without it the agent tries `gh` over and over, because it can't see why nothing answers. */
export const NO_HOST_READ_PROMPT =
  "`gh` isn't signed in here, because this Paws has no code host that gives you read access. Work with the files and the Git history of this workspace.";

export function withoutGitHubReadPrompt(prompt: string): string {
  return prompt.replace(`\n\n${GITHUB_READ_PROMPT}`, "").replace(GITHUB_READ_PROMPT, "");
}
