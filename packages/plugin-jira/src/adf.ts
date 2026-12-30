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

/* Why: Plain text as Jira keeps it: an empty line starts a paragraph. The last paragraph has the links. */
export function adfDocument(text: string, links: readonly { title: string; url: string }[]) {
  const paragraphs = text
    .split(/\n{2,}/)
    .filter((part) => part.trim())
    .map((part) => ({
      type: "paragraph",
      content: part
        .split("\n")
        .flatMap((line, n) => [
          ...(n ? [{ type: "hardBreak" }] : []),
          ...(line ? [{ type: "text", text: line }] : []),
        ]),
    }));
  const linked = links.flatMap(({ title, url }, n): AdfText[] => [
    ...(n ? [{ type: "text" as const, text: " · " }] : []),
    { type: "text", text: title, marks: [{ type: "link", attrs: { href: url } }] },
  ]);
  return {
    version: 1,
    type: "doc",
    content: [...paragraphs, { type: "paragraph", content: linked }],
  };
}
