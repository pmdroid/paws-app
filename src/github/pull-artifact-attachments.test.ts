import { expect, test } from "bun:test";
import {
  createFakePullRequestArtifactAttachments,
  uploadPullRequestArtifactAttachment,
} from "./pull-artifact-attachments";
import type { GitHubClient } from "./types";

function setup() {
  const fake = createFakePullRequestArtifactAttachments();
  const purposes: string[] = [];
  const tokens: string[] = [];
  const client: GitHubClient = {
    async request(request) {
      tokens.push(request.token);
      const answer = fake.respond(request);
      if (!answer) throw new Error(`unexpected request ${request.method} ${request.path}`);
      return answer;
    },
  };
  const upload = (name: string, contentType: string, bytes: Uint8Array, signal?: AbortSignal) =>
    uploadPullRequestArtifactAttachment({
      owner: "o",
      repo: "r",
      repositoryId: 4242,
      number: 7,
      name,
      contentType,
      bytes,
      client,
      tokenProvider: {
        mode: "token",
        async tokenFor(purpose) {
          purposes.push(purpose);
          return "pr-token";
        },
      },
      ...(signal ? { signal } : {}),
    });
  return { fake, purposes, tokens, upload };
}

test("a PNG upload asks for a grant, uploads with its token and returns the url", async () => {
  const { fake, purposes, tokens, upload } = setup();
  const bytes = new Uint8Array([137, 80, 78, 71]);
  const uploaded = await upload("shot 1.png", "image/png", bytes);
  expect(uploaded).toEqual({ url: "https://github.com/user-attachments/assets/1" });
  expect(fake.calls).toEqual(["grant", "upload"]);
  expect(fake.grants).toEqual([
    {
      path: "/repositories/4242/pulls/7/artifacts/attachment-uploads",
      body: { name: "shot 1.png", size: 4, content_type: "image/png" },
    },
  ]);
  expect(fake.uploads).toEqual([
    {
      query: {
        name: "shot 1.png",
        content_type: "image/png",
        repository_id: "4242",
        upload_token: "upload-token-1",
      },
      bytes,
      url: "https://github.com/user-attachments/assets/1",
    },
  ]);
  expect(purposes).toEqual(["pr"]);
  expect(tokens).toEqual(["pr-token", "pr-token"]);
});

test.each([
  ["empty.png", "image/png", 0, "is empty"],
  ["notes.txt", "text/plain", 10, "is not an image or video"],
  ["big.png", "image/png", 11 * 1024 * 1024, "over GitHub's limit"],
  ["clip.mp4", "image/png", 10, "is not an image or video"],
])("%p is refused before any request", async (name, contentType, size, reason) => {
  const { fake, purposes, upload } = setup();
  const failure = upload(name, contentType, new Uint8Array(size));
  await expect(failure).rejects.toThrow(reason);
  await expect(failure).rejects.toThrow(name);
  expect(fake.calls).toEqual([]);
  expect(purposes).toEqual([]);
});

test("a grant answer without upload_token throws and skips the upload", async () => {
  const { fake, upload } = setup();
  fake.grantAnswer = { status: 201, message: "Grant pending" };
  await expect(upload("a.png", "image/png", new Uint8Array([1]))).rejects.toThrow(
    'without upload_token granting an upload for "a.png": Grant pending',
  );
  expect(fake.calls).toEqual(["grant"]);
});

test.each([
  ["grant", 403, ["grant"]],
  ["grant", 404, ["grant"]],
  ["upload", 422, ["grant", "upload"]],
] as const)("a %s answered %p throws with GitHub's message", async (step, status, calls) => {
  const { fake, upload } = setup();
  fake[step === "grant" ? "grantAnswer" : "uploadAnswer"] = { status, message: "Nope" };
  const failure = upload("a.png", "image/png", new Uint8Array([1]));
  await expect(failure).rejects.toThrow(`GitHub answered ${status}`);
  await expect(failure).rejects.toThrow("Nope");
  expect(fake.calls).toEqual([...calls]);
  expect(fake.uploads).toEqual([]);
});

test("an aborted signal stops the call before any request", async () => {
  const { fake, purposes, upload } = setup();
  const controller = new AbortController();
  controller.abort(new Error("stopped"));
  await expect(
    upload("a.png", "image/png", new Uint8Array([1]), controller.signal),
  ).rejects.toThrow("stopped");
  expect(fake.calls).toEqual([]);
  expect(purposes).toEqual([]);
});
