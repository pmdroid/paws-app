import { gunzipSync } from "node:zlib";

/* Security: `git upload-pack` only reads, and it gets no name of a branch or a folder from the
 * runner. Its errors can name the copy, so they are not read.
 */
export function readCopy(
  copy: string,
  body: Readonly<{ bytes: Uint8Array<ArrayBuffer>; packed: boolean }> | null,
  version: string | null,
  signal: AbortSignal,
): { answer: ReadableStream<Uint8Array>; exited: Promise<number> } {
  const git = Bun.spawn(
    [
      "/usr/bin/git",
      "upload-pack",
      "--strict",
      "--stateless-rpc",
      ...(body ? [] : ["--http-backend-info-refs"]),
      copy,
    ],
    {
      cwd: "/",
      env: {
        PATH: "/usr/bin:/bin",
        LC_ALL: "C",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_NO_LAZY_FETCH: "1",
        GIT_NO_REPLACE_OBJECTS: "1",
        ...(version === null ? {} : { GIT_PROTOCOL: version }),
      },
      stdin: body ? (body.packed ? gunzipSync(body.bytes) : body.bytes) : "ignore",
      stdout: "pipe",
      stderr: "ignore",
      signal,
      killSignal: "SIGKILL",
    },
  );
  return { answer: git.stdout, exited: git.exited };
}

// Why: Git expects this line before the branches, except in version 2 of its protocol.
export const refsPreamble = (version: string | null): Uint8Array =>
  version?.split(":").includes("version=2")
    ? new Uint8Array()
    : new TextEncoder().encode("001e# service=git-upload-pack\n0000");
