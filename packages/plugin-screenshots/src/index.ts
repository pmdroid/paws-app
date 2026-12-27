import {
  definePlugin,
  PLUGIN_API_VERSION,
  type StagePlugin,
  type EvidenceRef,
  type PageObservation,
} from "../../../src/plugins/api";

const definition = definePlugin({
  kind: "stage",
  name: "screenshots",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.0",
  needs: [
    "launchTrustedCandidate",
    "visitPages",
    "compareScreenshots",
    "storeEvidence",
    "reportProgress",
  ],
  configSchema: {
    type: "object",
    additionalProperties: false,
    required: ["paths"],
    properties: {
      paths: {
        type: "array",
        minItems: 1,
        maxItems: 20,
        uniqueItems: true,
        items: { type: "string", pattern: "^/(?!/)" },
      },
      ignoreSelectors: {
        type: "array",
        maxItems: 20,
        items: { type: "string", minLength: 1, maxLength: 200 },
      },
      approval: { enum: ["human", "report"] },
    },
  },
});
type Need = (typeof definition.needs)[number];
const VIEWPORTS = [
  ["desktop", { width: 1440, height: 900 }],
  ["phone", { width: 390, height: 844 }],
] as const;
const FIXED_TIME = "2026-01-01T12:00:00.000Z";
type Config = {
  paths: readonly string[];
  ignoreSelectors?: readonly string[];
  approval?: "human" | "report";
};

export default function plugin(): StagePlugin<Need> {
  return {
    definition,
    phase: "verify",
    async run(input, context) {
      const config = input.config as Config;
      const take = async (on: "base" | "head") => {
        const handle = await context.launchTrustedCandidate(on);
        const captures = [];
        for (const [name, viewport] of VIEWPORTS) {
          const pages: PageObservation[] = [];
          // Why: Three 2 MiB screenshots encoded as base64 fit the runner's 10 MiB result limit.
          for (let at = 0; at < config.paths.length; at += 3) {
            pages.push(
              ...(await context.visitPages({
                handle,
                paths: config.paths.slice(at, at + 3),
                script: "null",
                viewport,
                fixedTime: FIXED_TIME,
                disableAnimations: true,
                ignoreSelectors: config.ignoreSelectors ?? [],
              })),
            );
          }
          captures.push({ name, pages });
        }
        return captures;
      };
      const before = await take("base");
      const after = await take("head");
      const evidence: EvidenceRef[] = [];
      const changes: string[] = [];
      for (const [index, { name }] of before.entries()) {
        for (const path of config.paths) {
          const base = before[index]!.pages.find((page) => page.path === path);
          const head = after[index]!.pages.find((page) => page.path === path);
          const label = path + " (" + name + ")";
          if (!base || !head) return { kind: "blocked", reason: "Missing screenshot for " + label };
          const missing = (status: number) => status === 404 || status === 410;
          const valid = (status: number) => status >= 200 && status < 300;
          if (
            (!valid(base.status) && !missing(base.status)) ||
            (!valid(head.status) && !missing(head.status))
          ) {
            return {
              kind: "blocked",
              reason: "Couldn't open " + label + ": HTTP " + base.status + " / " + head.status,
            };
          }
          if (missing(base.status) && missing(head.status))
            return { kind: "blocked", reason: "Page does not exist on either commit: " + label };
          const save = async (side: string, source: Blob) =>
            evidence.push(
              await context.storeEvidence({ displayName: label + " — " + side, source }),
            );
          if (missing(base.status) || missing(head.status)) {
            changes.push(label + (missing(base.status) ? ": new page" : ": deleted page"));
            await save(
              missing(base.status) ? "after" : "before",
              missing(base.status) ? head.screenshot : base.screenshot,
            );
            continue;
          }
          const compared = await context.compareScreenshots(base.screenshot, head.screenshot);
          if (!compared) return { kind: "blocked", reason: "Could not compare " + label };
          if (compared.same) continue;
          changes.push(
            label + ": " + ((100 * compared.changed) / compared.total).toFixed(2) + "% changed",
          );
          if (!compared.difference)
            return { kind: "blocked", reason: "Could not mark differences for " + label };
          await save("before", base.screenshot);
          await save("after", head.screenshot);
          await save("difference", compared.difference);
        }
      }
      await context.reportProgress(
        changes.length ? changes.join("\n") : "No listed pages look different.",
      );
      if (changes.length && config.approval === "human") {
        return { kind: "visual_review", evidence };
      }
      return { kind: "pass", evidence };
    },
  };
}
