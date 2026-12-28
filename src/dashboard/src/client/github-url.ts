export function githubUrl(value: string): string {
  const url = new URL(value);
  if (
    url.origin !== "https://github.com" ||
    url.username ||
    url.password ||
    url.pathname !== "/login/oauth/authorize"
  )
    throw new Error("GitHub returned an invalid connection link. Refresh status to try again.");
  return url.href;
}
