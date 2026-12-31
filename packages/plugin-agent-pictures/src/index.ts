import { z } from "zod";
import {
  optionsSchema,
  PLUGIN_API_VERSION,
  type AgentFile,
  type ApprovalItem,
  type CheckExtension,
} from "../../../src/plugins/api";

const options = z.strictObject({
  evidence: z.string().min(1).max(200).meta({ title: "Evidence check" }),
  preview: z.boolean().optional().meta({ title: "Live preview" }),
});

type AgentPictures = CheckExtension<["agentEvidence"]>;

const definition: AgentPictures["definition"] = {
  kind: "extension",
  name: "agent-pictures",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.0",
  needs: ["agentEvidence"],
  configSchema: optionsSchema(options),
};

// Why: Paws shows a person at most 41 things in one request, and a title has at most 200 units of UTF-16.
const MOST_ITEMS = 41;
const LONGEST_NAME = 100;

/* Why: The agent chose the file name, and Paws refuses a title with a line break or a character that turns text around. */
function titleOf(name: string): string {
  const line = name.replace(/[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]+/gu, " ").trim();
  return Array.from(line).slice(0, LONGEST_NAME).join("") || "File without a name";
}

function picture(file: AgentFile): ApprovalItem {
  return {
    kind: file.mediaType.startsWith("video/") ? "video" : "image",
    title: titleOf(file.name),
    file: { id: file.id, sha256: file.sha256 },
  };
}

const check: AgentPictures["check"] = {
  async run(paws, input) {
    const { evidence, preview } = input.config as z.output<typeof options>;
    const found = await paws.agentEvidence.read(evidence);
    if (found.state === "skipped") return { kind: "pass", evidence: [] };
    if (found.state === "unavailable")
      return { kind: "blocked", reason: `Can't show the files of ${evidence}: ${found.reason}` };
    if (found.files.length === 0)
      return { kind: "blocked", reason: `${evidence} has no pictures or videos to show` };
    const show = found.files.map(picture);
    const room = MOST_ITEMS - (preview ? 1 : 0);
    if (show.length > room) {
      const left = show.splice(room - 1).length;
      show.push({ kind: "text", title: "More files", text: `${left} more are under Evidence.` });
    }
    if (preview) show.push({ kind: "preview", title: "Live preview" });
    return {
      kind: "needs_approval",
      question: "Does this look right?",
      show,
      draw: true,
    };
  },
};

export default (): AgentPictures => ({ definition, check });
