// Atlassian Document Format, the rich text Jira's v3 API reads and writes.

import { object } from "./client";

const MAX_TEXT = 64 * 1024;
const BLOCKS = new Set([
  "paragraph",
  "heading",
  "blockquote",
  "codeBlock",
  "panel",
  "rule",
  "table",
  "tableRow",
  "mediaSingle",
  "mediaGroup",
  "expand",
  "nestedExpand",
  "decisionList",
  "taskList",
]);

/** The plain text of an ADF document, or of a plain string when Jira sent one. Null when empty. */
export function adfToText(value: unknown): string | null {
  if (typeof value === "string") return value.trim().length ? value.slice(0, MAX_TEXT) : null;
  const parts: string[] = [];
  let size = 0;
  function push(part: string) {
    if (size >= MAX_TEXT) return;
    parts.push(part);
    size += part.length;
  }
  function walk(node: unknown, depth: number) {
    const current = object(node);
    if (current === null || depth > 50) return;
    const type = current.type;
    const attrs = object(current.attrs);
    if (type === "text" && typeof current.text === "string") return push(current.text);
    if (type === "hardBreak") return push("\n");
    if (type === "mention") return push(typeof attrs?.text === "string" ? attrs.text : "@someone");
    if (type === "emoji") return push(typeof attrs?.text === "string" ? attrs.text : "");
    if ((type === "inlineCard" || type === "blockCard") && typeof attrs?.url === "string")
      return push(attrs.url);
    if (type === "listItem" || type === "taskItem" || type === "decisionItem") push("- ");
    if (type === "rule") return push("\n---\n");
    if (type === "codeBlock") push("```\n");
    const content = Array.isArray(current.content) ? current.content : [];
    for (const child of content) walk(child, depth + 1);
    if (type === "codeBlock") push("\n```");
    if (typeof type === "string" && (BLOCKS.has(type) || type === "listItem")) push("\n\n");
  }
  walk(value, 0);
  const result = parts
    .join("")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, MAX_TEXT);
  return result.length ? result : null;
}

type AdfText = { type: "text"; text: string; marks?: unknown[] };

/** One paragraph of text, with an optional link at the end. */
export function adfParagraph(lead: string, link?: { url: string; title: string }) {
  const content: AdfText[] = [{ type: "text", text: lead }];
  if (link)
    content.push({
      type: "text",
      text: link.title,
      marks: [{ type: "link", attrs: { href: link.url } }],
    });
  return { version: 1, type: "doc", content: [{ type: "paragraph", content }] };
}
