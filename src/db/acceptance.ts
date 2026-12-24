import { createHash } from "node:crypto";
import type { WorkBrief } from "../core";

export type AcceptanceSnapshot = {
  scenarios: readonly { id: string; text: string }[];
  hash: string;
};

function section(description: string): string {
  const lines: string[] = [];
  let active = false;
  let fence = "";
  for (const line of description.split(/\r?\n/)) {
    if (fence) {
      if (line.trim().startsWith(fence)) fence = "";
      continue;
    }
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (marker) {
      fence = marker[1]!;
      continue;
    }
    if (/^ {0,3}#{1,2}\s/.test(line)) {
      active = /^ {0,3}##\s+(?:Done|Acceptance(?: criteria)?):?\s*$/i.test(line);
      continue;
    }
    if (active) lines.push(line);
  }
  return lines.join("\n");
}

export function freezeAcceptance(brief: WorkBrief | null | undefined): AcceptanceSnapshot {
  const issue = brief?.issue;
  const explicit = issue?.acceptanceCriteria?.trim();
  const input = explicit || (issue?.source ? section(issue.description ?? "") : "");
  const texts: string[] = [];
  let current = "";
  for (const line of input.split(/\r?\n/)) {
    const bullet = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s*)?/.exec(line);
    if (bullet || /^\s*Given\b/i.test(line) || !line.trim()) {
      if (current) texts.push(current);
      current = "";
    }
    const text = line.slice(bullet?.[0].length ?? 0).trim();
    if (text && (explicit || current || bullet || /^Given\b/i.test(text)))
      current = current ? current + "\n" + text : text;
  }
  if (current) texts.push(current);
  const scenarios = texts.map((text, index) => ({ id: "scenario-" + (index + 1), text }));
  const hash = createHash("sha256").update(JSON.stringify(scenarios)).digest("hex");
  return { scenarios, hash };
}
