import { canonicalJson, sha256Text } from "./policy/canonical";
import type { Approval, ApprovalFile, ApprovalItem, ChangedContent } from "./types";

export const APPROVAL_LIMITS = { items: 41, question: 300, title: 200, text: 20_000 } as const;

/* Why: Its message ends the sentence that tells people why the check is blocked. */
export class ApprovalRefused extends Error {}

const SHA256 = /^(sha256:)?[0-9a-f]{64}$/i;
// Security: A title or question is one line of plain text, so it can't draw something else around itself.
// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const TEXT_CONTROL =
  // oxlint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;

function line(value: unknown, what: string, max: number): string {
  if (typeof value !== "string" || !value.trim()) throw new ApprovalRefused(`${what} is empty`);
  if (value.length > max)
    throw new ApprovalRefused(`${what} is longer than ${max.toLocaleString("en-US")} characters`);
  if (CONTROL.test(value)) throw new ApprovalRefused(`${what} is not one line of plain text`);
  return value.trim();
}

export function titleLine(text: string): string {
  const plain = [...text].map((char) => (CONTROL.test(char) ? " " : char)).join("");
  return plain.trim().slice(0, APPROVAL_LIMITS.title);
}

function file(value: unknown, title: string): ApprovalFile {
  const ref = value as Partial<ApprovalFile> | null | undefined;
  if (typeof ref?.id !== "string" || !ref.id.trim() || !SHA256.test(String(ref.sha256)))
    throw new ApprovalRefused(`"${title}" has no saved file`);
  return { id: ref.id, sha256: ref.sha256! };
}

function item(value: unknown): ApprovalItem {
  const given = value as Record<string, unknown> | null;
  const title = line(given?.title, "A title", APPROVAL_LIMITS.title);
  switch (given?.kind) {
    case "image":
    case "video":
      return { kind: given.kind, title, file: file(given.file, title) };
    case "compare":
      return {
        kind: "compare",
        title,
        before: file(given.before, title),
        after: file(given.after, title),
        ...(given.difference === undefined ? {} : { difference: file(given.difference, title) }),
      };
    case "text": {
      const { text } = given;
      if (typeof text !== "string" || !text.trim())
        throw new ApprovalRefused(`the text "${title}" is empty`);
      if (text.length > APPROVAL_LIMITS.text)
        throw new ApprovalRefused(
          `the text "${title}" is longer than ${APPROVAL_LIMITS.text.toLocaleString("en-US")} characters`,
        );
      if (TEXT_CONTROL.test(text)) throw new ApprovalRefused(`"${title}" is not plain text`);
      if (given.once !== undefined && given.once !== true)
        throw new ApprovalRefused(`once can only be true in "${title}"`);
      return { kind: "text", title, text, ...(given.once === true ? { once: true } : {}) };
    }
    case "preview":
      return { kind: "preview", title };
    default:
      throw new ApprovalRefused(`"${title}" is of a kind that Paws can't show`);
  }
}

export function approvalFiles(show: readonly ApprovalItem[]): ApprovalFile[] {
  return show.flatMap((entry) =>
    entry.kind === "compare"
      ? [entry.before, entry.after, ...(entry.difference ? [entry.difference] : [])]
      : entry.kind === "image" || entry.kind === "video"
        ? [entry.file]
        : [],
  );
}

/* Invariant: Keeps only the known fields, so what a person sees and what is saved are the same thing. */
export function parseApproval(value: {
  question: unknown;
  show: unknown;
  draw?: unknown;
}): Approval {
  const question = line(value.question, "the question", APPROVAL_LIMITS.question);
  if (!Array.isArray(value.show) || value.show.length === 0)
    throw new ApprovalRefused("there is nothing to show");
  if (value.show.length > APPROVAL_LIMITS.items)
    throw new ApprovalRefused(`there are more than ${APPROVAL_LIMITS.items} things to show`);
  if (value.draw !== undefined && value.draw !== true)
    throw new ApprovalRefused("draw can only be true");
  const show = value.show.map(item);
  const seen = new Set<string>();
  const once = (key: string, title: string) => {
    if (seen.has(key)) throw new ApprovalRefused(`"${title}" is listed twice`);
    seen.add(key);
  };
  for (const entry of show) {
    for (const { id } of approvalFiles([entry])) once(`file:${id}`, entry.title);
    if (entry.kind === "text") once(canonicalJson(["text", entry.title, entry.text]), entry.title);
    if (entry.kind === "preview") once("preview", entry.title);
  }
  return { question, show, ...(value.draw === true ? { draw: true as const } : {}) };
}

const hashOf = (shown: ApprovalFile) => shown.sha256.toLowerCase().replace(/^sha256:/, "");

const asked = (approval: Approval, show: readonly ApprovalItem[]) => ({
  question: approval.question,
  show: show.map((entry) =>
    entry.kind === "text" || entry.kind === "preview"
      ? entry
      : { kind: entry.kind, title: entry.title, files: approvalFiles([entry]).map(hashOf) },
  ),
  draw: approval.draw === true,
});

/* Security: What a later commit must have in common with the approved one: the same check with the same options and code, the same question, and the same files with the same content. A preview shows one commit's app, so it never carries over. */
export function changesDigest(
  check: unknown,
  approval: Approval,
  files: readonly ChangedContent[],
): string | undefined {
  if (!files.length || approval.show.some((entry) => entry.kind === "preview")) return undefined;
  const lasting = approval.show.filter((entry) => entry.kind !== "text" || entry.once !== true);
  return sha256Text(canonicalJson({ check, ...asked(approval, lasting), files }));
}

/* Invariant: One approval counts for this and nothing else: the inputs of the check, the question, every item in its order and the preview.
   Files count by what is in them, so a check that ran again and found the same thing keeps its open request. */
export function approvalDigest(key: string, approval: Approval, preview: string | null): string {
  return sha256Text(
    canonicalJson({
      key,
      ...asked(approval, approval.show),
      preview: approval.show.some((entry) => entry.kind === "preview") ? preview : null,
    }),
  );
}
