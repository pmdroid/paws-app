import { acquireOperationToken } from "./auth/provider";
import type { GitHubCredentialInput } from "./auth/types";
import type { GitHubClient, GitHubResponse } from "./types";

const IMAGE_LIMIT_BYTES = 10 * 1024 * 1024;
const VIDEO_LIMIT_BYTES = 100 * 1024 * 1024;

const ATTACHMENT_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
};

export type UploadPullRequestArtifactAttachmentInput = {
  owner: string;
  repo: string;
  repositoryId: number;
  number: number;
  name: string;
  contentType: string;
  bytes: Uint8Array;
  client: GitHubClient;
  signal?: AbortSignal;
} & GitHubCredentialInput;

export async function uploadPullRequestArtifactAttachment(
  input: UploadPullRequestArtifactAttachmentInput,
): Promise<{ url: string }> {
  checkAttachment(input.name, input.contentType, input.bytes.byteLength);
  input.signal?.throwIfAborted();
  const token = await acquireOperationToken(input, "pr");
  input.signal?.throwIfAborted();
  const grant = await input.client.request({
    method: "POST",
    path: `/repositories/${input.repositoryId}/pulls/${input.number}/artifacts/attachment-uploads`,
    token,
    body: { name: input.name, size: input.bytes.byteLength, content_type: input.contentType },
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const uploadToken = answered(grant, "upload_token", `granting an upload for "${input.name}"`);
  input.signal?.throwIfAborted();
  const query = new URLSearchParams({
    name: input.name,
    content_type: input.contentType,
    repository_id: String(input.repositoryId),
    upload_token: uploadToken,
  });
  const upload = await input.client.request({
    method: "POST",
    path: `/user-attachments/assets?${query}`,
    token,
    body: input.bytes,
    uploads: true,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  return { url: answered(upload, "url", `uploading "${input.name}"`) };
}

function checkAttachment(name: string, contentType: string, size: number): void {
  const extension = /\.([^./]+)$/.exec(name)?.[1]?.toLowerCase() ?? "";
  const expected = ATTACHMENT_TYPES[extension];
  if (expected !== contentType)
    throw new Error(`"${name}" (${contentType}) is not an image or video GitHub accepts`);
  if (size === 0) throw new Error(`"${name}" is empty`);
  const limit = contentType.startsWith("video/") ? VIDEO_LIMIT_BYTES : IMAGE_LIMIT_BYTES;
  if (size > limit)
    throw new Error(`"${name}" is ${size} bytes, over GitHub's limit of ${limit} bytes`);
}

function answered(response: GitHubResponse, field: string, doing: string): string {
  const body = (typeof response.body === "object" ? (response.body ?? {}) : {}) as Record<
    string,
    unknown
  >;
  if (response.status !== 200 && response.status !== 201) {
    const message = typeof body.message === "string" ? body.message : "";
    throw new Error(`GitHub answered ${response.status} ${doing}${message ? `: ${message}` : ""}`);
  }
  const value = body[field];
  if (typeof value !== "string" || value === "")
    throw new Error(`GitHub answered ${response.status} without ${field} ${doing}`);
  return value;
}

type FakeAnswer = { status: number; message?: string };

export type FakePullRequestArtifactAttachments = {
  grants: { path: string; body: unknown }[];
  uploads: { query: Record<string, string>; bytes: unknown; url: string }[];
  calls: ("grant" | "upload")[];
  grantAnswer: FakeAnswer | null;
  uploadAnswer: FakeAnswer | null;
  respond(request: Parameters<GitHubClient["request"]>[0]): GitHubResponse | null;
};

export function createFakePullRequestArtifactAttachments(): FakePullRequestArtifactAttachments {
  const answer = ({ status, message }: FakeAnswer): GitHubResponse => ({
    status,
    body: message === undefined ? {} : { message },
  });
  const fake: FakePullRequestArtifactAttachments = {
    grants: [],
    uploads: [],
    calls: [],
    grantAnswer: null,
    uploadAnswer: null,
    respond(request) {
      if (request.method !== "POST") return null;
      const [path, search] = request.path.split("?");
      if (
        !request.uploads &&
        /^\/repositories\/\d+\/pulls\/\d+\/artifacts\/attachment-uploads$/.test(request.path)
      ) {
        fake.calls.push("grant");
        if (fake.grantAnswer) return answer(fake.grantAnswer);
        fake.grants.push({ path: request.path, body: request.body });
        return { status: 201, body: { upload_token: `upload-token-${fake.grants.length}` } };
      }
      if (!request.uploads || path !== "/user-attachments/assets") return null;
      fake.calls.push("upload");
      if (fake.uploadAnswer) return answer(fake.uploadAnswer);
      const url = `https://github.com/user-attachments/assets/${fake.uploads.length + 1}`;
      const query = Object.fromEntries(new URLSearchParams(search ?? ""));
      fake.uploads.push({ query, bytes: request.body, url });
      return { status: 201, body: { url } };
    },
  };
  return fake;
}
