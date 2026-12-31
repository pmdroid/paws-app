import { z } from "zod";
import {
  definePlugin,
  PLUGIN_API_VERSION,
  pluginSettings,
  type AgentToolPlugin,
  type RuleSuggestions,
  type RuleSource,
} from "../../../src/plugins/api";
import { parseCandidates, probeBrief, distillPrompt } from "./distill";

const values = z.strictObject({
  enabled: z.boolean().default(false).meta({
    title: "Enable suggestions",
    description: "Admins can collect rules on demand using the workspace helper.",
  }),
  default_for_repositories: z.boolean().default(false).meta({
    title: "Remember findings by default",
    description: "When a repository lists plugins, the list has to include this plugin.",
  }),
});
const definition = definePlugin({
  kind: "agent-tool",
  name: "rule-suggestions",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.0",
  needs: ["review.completed", "store", "probe_distill"],
  settings: pluginSettings({ schemaVersion: 1, scope: "workspace", values }),
});

const maxCharacters = 20_000;
const clip = (text: string) =>
  text.length <= maxCharacters ? text : text.slice(0, maxCharacters) + "\n[…]";
type Source = Omit<RuleSource, "id">;

const ruleSuggestions: RuleSuggestions = {
  onEvent(previous, event) {
    const rows = structuredClone(previous.rows);
    let full = previous.full || event.truncated === true;
    for (const finding of event.findings) {
      let row = rows.find((r) => r.review === finding.review && r.key === finding.key);
      if (!row) {
        if (rows.length >= 100) {
          full = true;
          continue;
        }
        row = { ...finding, items: [] };
        rows.push(row);
      }
      const old = row.items.find((r) => r.itemId === event.itemId);
      if (old && (old.deliveryId === event.id || old.at >= event.occurredAtMs)) continue;
      if (!old && row.items.length >= 32) {
        full = true;
        continue;
      }
      const item = {
        itemId: event.itemId,
        deliveryId: event.id,
        head: event.head,
        at: event.occurredAtMs,
      };
      if (old) Object.assign(old, item);
      else row.items.push(item);
      row.items.sort((a, b) => b.at - a.at || a.itemId.localeCompare(b.itemId));
      if (row.items[0]?.deliveryId === event.id) Object.assign(row, finding);
    }
    return { rows, full };
  },
  pulls({ number: pull, title, url, comments, threads }) {
    const sources: Source[] = [];
    for (const comment of comments) {
      if (comment.kind !== "conversation" || !comment.body.trim()) continue;
      sources.push({
        kind: "pull_comment",
        url: comment.url,
        title: `#${pull} ${title}: comment by ${comment.author?.login ?? "unknown"}`,
        text: clip(comment.body),
        pull,
      });
    }
    for (const thread of threads) {
      const messages = thread.comments.filter((c) => c.body.trim());
      const first = messages[0];
      if (!first) continue;
      const where = thread.path ? ` on ${thread.path}${thread.line ? `:${thread.line}` : ""}` : "";
      sources.push({
        kind: "review_thread",
        url: first.url || url,
        title: `#${pull} ${title}: review thread${where}, ${thread.resolved ? "resolved" : "unresolved"}`,
        text: clip(messages.map((c) => `${c.author?.login ?? "unknown"}: ${c.body}`).join("\n\n")),
        pull,
      });
    }
    return sources;
  },
  document(path, url, text) {
    if (!text.trim()) return null;
    return {
      kind: "doc",
      url,
      title: path,
      text: clip(
        text
          .split("\n")
          .map((line, i) => `${i + 1}: ${line}`)
          .join("\n"),
      ),
    };
  },
  sources(pulls, examples, documents) {
    const findings: Source[] = examples
      .filter((r) => r.items.length > 0)
      .sort((a, b) => b.items.length - a.items.length)
      .map((row) => {
        const latest = row.items[0]!;
        return {
          kind: "closeout_finding",
          url: `closeout:${latest.itemId}/${row.review}@${latest.head.slice(0, 12)}`,
          title: `Closeout ${row.review} (${row.severity}) at ${row.location} in ${row.items.length} distinct work items`,
          text: clip(row.explanation),
          itemIds: row.items.map((i) => i.itemId),
        };
      });
    return [...findings, ...pulls, ...documents].map((s, i) => ({ ...s, id: `S${i + 1}` }));
  },
  prompt: distillPrompt,
  candidates: (reply, sources) => parseCandidates(reply, sources).filter((c) => c.decidable),
  brief: probeBrief,
};

export default function plugin(): AgentToolPlugin {
  return {
    definition,
    events: ["review.completed"],
    ruleSuggestions,
    async tools() {
      return [];
    },
    async call() {
      return { text: "This plugin has no agent tools.", isError: true };
    },
  };
}
