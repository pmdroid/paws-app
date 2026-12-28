export const CODE_HOST_READ_BODY_LIMIT = 256 * 1024;
export const CODE_HOST_READ_MS = 60_000;

const PATH = /^\/v1\/runs\/([^/]+)\/code-host-read$/;
const PASSED = /^(?:accept|content-type|if-none-match|x-(?!paws-).+)$/;

export const isCodeHostReadPath = (path: string): boolean => PATH.test(path);
export const codeHostReadPath = (runId: string): string =>
  `/v1/runs/${encodeURIComponent(runId)}/code-host-read`;
export function codeHostReadRunId(path: string): string | null {
  const id = PATH.exec(path)?.[1];
  return id === undefined ? null : decodeURIComponent(id);
}

/* Security: What the agent's tool may tell the code host about its request. Its own sign-in, cookies
 * and Paws' headers stay behind.
 */
export function codeHostReadHeaders(
  headers: Iterable<readonly [string, unknown]>,
): [string, string][] {
  return [...headers].flatMap(([name, value]) =>
    typeof value === "string" && PASSED.test(name) ? [[name, value]] : [],
  );
}
