import { GitHubHttpError, type GitHubResponse } from "../host-fault";
import { acquireOperationToken } from "./auth/provider";
import type { GitHubCredentialInput } from "./auth/types";
import { type GitHubClient } from "./types";
import type { AttachResult } from "../../../../src/plugins/api";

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
): Promise<AttachResult> {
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
  try {
    const upload = await input.client.request({
      method: "POST",
      path: `/user-attachments/assets?${query}`,
      token,
      body: input.bytes,
      uploads: true,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const url = answered(upload, "url", `uploading "${input.name}"`);
    const { id } = upload.body as { id?: unknown };
    return {
      outcome: "attached",
      url,
      ...(typeof id === "number" || typeof id === "string" ? { id: String(id) } : {}),
    };
  } catch (error) {
    // Why: GitHub has no way to look an attachment up, so without a clear answer nobody knows whether it has the file.
    if (error instanceof GitHubHttpError && error.status < 500) throw error;
    return { outcome: "unknown", message: error instanceof Error ? error.message : String(error) };
  }
}

export function attachmentProblem(name: string, contentType: string, size: number): string | null {
  const extension = /\.([^./]+)$/.exec(name)?.[1]?.toLowerCase() ?? "";
  const expected = ATTACHMENT_TYPES[extension];
  if (expected !== contentType)
    return `"${name}" (${contentType}) is not an image or video GitHub accepts`;
  if (size === 0) return `"${name}" is empty`;
  const limit = contentType.startsWith("video/") ? VIDEO_LIMIT_BYTES : IMAGE_LIMIT_BYTES;
  return size > limit ? `"${name}" is ${size} bytes, over GitHub's limit of ${limit} bytes` : null;
}

function answered(response: GitHubResponse, field: string, doing: string): string {
  const body = (typeof response.body === "object" ? (response.body ?? {}) : {}) as Record<
    string,
    unknown
  >;
  const message = typeof body.message === "string" ? `: ${body.message}` : "";
  if (response.status !== 200 && response.status !== 201)
    throw new GitHubHttpError(response, `GitHub answered ${response.status} ${doing}${message}`);
  const value = body[field];
  if (typeof value !== "string" || value === "")
    throw new Error(`GitHub answered ${response.status} without ${field} ${doing}${message}`);
  return value;
}

type FakeAnswer = { status: number; message?: string };

export type FakePullRequestArtifactAttachments = {
  grants: { path: string; body: unknown }[];
  uploads: { query: Record<string, string>; bytes: unknown; url: string }[];
  calls: ("grant" | "upload")[];
  grantAnswer: FakeAnswer | null;
  uploadAnswer: FakeAnswer | null;
  assetId: number | null;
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
    assetId: null,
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
      return { status: 201, body: fake.assetId === null ? { url } : { id: fake.assetId, url } };
    },
  };
  return fake;
}
