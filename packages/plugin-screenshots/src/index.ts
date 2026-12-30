import { z } from "zod";
import {
  optionsSchema,
  PLUGIN_API_VERSION,
  type ApprovalItem,
  type CheckExtension,
  type FileRef,
  type Observation,
  type Side,
} from "../../../src/plugins/api";

const options = z.strictObject({
  paths: z
    .array(z.string().regex(/^\/(?!\/)/))
    .min(1)
    .max(20)
    .meta({ title: "Paths", uniqueItems: true }),
  ignoreSelectors: z
    .array(z.string().min(1).max(200))
    .max(20)
    .optional()
    .meta({ title: "Ignore selectors" }),
  approval: z.enum(["human", "report"]).optional().meta({ title: "Approval" }),
});

type Screenshots = CheckExtension<["browser", "evidence", "compare", "progress"]>;

const definition: Screenshots["definition"] = {
  kind: "extension",
  name: "screenshots",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.2.0",
  needs: ["browser", "evidence", "compare", "progress"],
  configSchema: optionsSchema(options),
};

const VIEWPORTS = [
  ["desktop", { width: 1440, height: 900 }],
  ["phone", { width: 390, height: 844 }],
] as const;
const FIXED_TIME = "2026-01-01T12:00:00.000Z";
// Why: A title that Paws shows a person has at most 200 characters, and a path can be longer.
const LONGEST_PATH = 150;

const missing = (status: number) => status === 404 || status === 410;
const usable = (status: number) => missing(status) || (status >= 200 && status < 300);
const labelOf = (path: string, viewport: string) =>
  `${path.length > LONGEST_PATH ? path.slice(0, LONGEST_PATH - 1) + "…" : path} (${viewport})`;

const check: Screenshots["check"] = {
  async run(paws, input) {
    const config = input.config as z.output<typeof options>;
    const take = async (side: Side) => {
      const site = await paws.browser.open(side);
      const captures: Observation[][] = [];
      for (const [, viewport] of VIEWPORTS) {
        const pages: Observation[] = [];
        // Why: Three 2 MiB screenshots encoded as base64 fit the runner's 10 MiB result limit.
        for (let at = 0; at < config.paths.length; at += 3)
          pages.push(
            ...(await paws.browser.visit(site, {
              paths: config.paths.slice(at, at + 3),
              script: "null",
              viewport,
              fixedTime: FIXED_TIME,
              disableAnimations: true,
              ignoreSelectors: config.ignoreSelectors ?? [],
            })),
          );
        captures.push(pages);
      }
      return captures;
    };
    const before = await take("base");
    const after = await take("head");
    const evidence: FileRef[] = [];
    const show: ApprovalItem[] = [];
    const changes: string[] = [];
    for (const [index, [viewport]] of VIEWPORTS.entries()) {
      for (const path of config.paths) {
        const base = before[index]!.find((page) => page.path === path);
        const head = after[index]!.find((page) => page.path === path);
        const label = labelOf(path, viewport);
        if (!base || !head) return { kind: "blocked", reason: `Missing screenshot for ${label}` };
        if (!usable(base.status) || !usable(head.status))
          return {
            kind: "blocked",
            reason: `Couldn't open ${label}: HTTP ${base.status} / ${head.status}`,
          };
        if (missing(base.status) && missing(head.status))
          return { kind: "blocked", reason: `Page does not exist on either commit: ${label}` };
        const save = async (side: string, source: Blob) => {
          const file = await paws.evidence.store(`${label} — ${side}`, source);
          evidence.push(file);
          return file;
        };
        if (missing(base.status) || missing(head.status)) {
          const [what, side, page] = missing(base.status)
            ? (["new page", "after", head] as const)
            : (["deleted page", "before", base] as const);
          changes.push(`${label}: ${what}`);
          const file = await save(side, page.screenshot);
          show.push({ kind: "image", title: `${label}: ${what}`, file });
          continue;
        }
        const compared = await paws.compare.pictures(base.screenshot, head.screenshot);
        if (!compared) return { kind: "blocked", reason: `Could not compare ${label}` };
        if (compared.same) continue;
        if (!compared.difference)
          return { kind: "blocked", reason: `Could not mark differences for ${label}` };
        changes.push(
          `${label}: ${((100 * compared.changed) / compared.total).toFixed(2)}% changed`,
        );
        show.push({
          kind: "compare",
          title: label,
          before: await save("before", base.screenshot),
          after: await save("after", head.screenshot),
          difference: await save("difference", compared.difference),
        });
      }
    }
    const summary = changes.join("\n");
    await paws.progress.report(summary || "No listed pages look different.");
    if (!summary || config.approval !== "human") return { kind: "pass", evidence };
    return {
      kind: "needs_approval",
      question: "These pages look different. Is that right?",
      show: [{ kind: "text", title: "What changed", text: summary }, ...show],
      draw: true,
    };
  },
};

export default (): Screenshots => ({ definition, check });
