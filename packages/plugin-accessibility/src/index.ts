import axeSource from "axe-core/axe.min.js" with { type: "text" };
import {
  definePlugin,
  PLUGIN_API_VERSION,
  type EvidenceRef,
  type StagePlugin,
  type VerifyVerdict,
} from "../../../src/plugins/api";
import { z } from "zod";
import { comparePages } from "./results";

const PagePath = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (path) =>
      path.startsWith("/") &&
      !path.startsWith("//") &&
      !path.includes("\\") &&
      !Array.from(path).some((char) => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127),
  );
const Config = z.object({
  pages: z
    .array(PagePath)
    .min(1)
    .max(20)
    .refine((pages) => new Set(pages).size === pages.length),
  colorSchemes: z.enum(["both", "light", "dark"]).default("both"),
});

const definition = definePlugin({
  kind: "stage",
  name: "accessibility",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "0.1.0",
  needs: ["launchTrustedCandidate", "visitPages", "storeEvidence"],
  configSchema: {
    type: "object",
    additionalProperties: false,
    required: ["pages"],
    properties: {
      pages: {
        type: "array",
        minItems: 1,
        maxItems: 20,
        uniqueItems: true,
        items: { type: "string", maxLength: 512 },
      },
      colorSchemes: { enum: ["both", "light", "dark"], default: "both" },
    },
  },
});

// Security: Return selectors and remediation, not candidate HTML or arbitrary DOM text.
const script = `(async () => {
  ${axeSource}
  const result = await globalThis.axe.run();
  return result.violations.flatMap(rule => rule.nodes.map(node => ({
    rule: rule.id,
    impact: node.impact || rule.impact,
    element: JSON.stringify(node.target),
    help: rule.help
  })));
})()`;

const accessibility = {
  definition,
  phase: "verify",
  async run(input, context): Promise<VerifyVerdict> {
    const parsed = Config.safeParse(input.config);
    if (!parsed.success)
      return { kind: "blocked", reason: "Configure accessibility.pages on main." };
    const { pages, colorSchemes } = parsed.data;
    const schemes = colorSchemes === "both" ? (["light", "dark"] as const) : [colorSchemes];
    const variants = schemes.flatMap((colorScheme) => [
      { colorScheme, viewport: { width: 1440, height: 900 } },
      { colorScheme, viewport: { width: 390, height: 844 } },
    ]);
    try {
      const scan = async (on: "base" | "head") => {
        const handle = await context.launchTrustedCandidate(on);
        const output = [];
        for (const variant of variants) {
          const entries = await context.visitPages({ handle, paths: pages, script, ...variant });
          if (
            entries.length !== pages.length ||
            new Set(entries.map((entry) => entry.path)).size !== pages.length ||
            entries.some((entry) => !pages.includes(entry.path))
          )
            throw new Error("Incomplete page scan");
          output.push(entries);
        }
        return output;
      };
      const base = await scan("base");
      const head = await scan("head");
      const evidence: EvidenceRef[] = [];
      const findings: Extract<VerifyVerdict, { kind: "send_back" }>["findings"][number][] = [];
      const report: unknown[] = [];
      let checked = 0;
      let totalNew = 0;
      let index = 0;
      for (const [i, variant] of variants.entries()) {
        const result = comparePages(base[i]!, head[i]!);
        checked += result.checked;
        totalNew += result.findings.length;
        const screenshots = new Map<string, EvidenceRef>();
        for (const { screenshot, ...finding } of result.findings) {
          let image = screenshots.get(finding.page);
          if (!image) {
            image = await context.storeEvidence({
              displayName: `accessibility-${++index}.png`,
              source: screenshot,
            });
            screenshots.set(finding.page, image);
            evidence.push(image);
          }
          report.push({ ...variant, ...finding, screenshot: image.id });
          if (finding.impact === "critical" || finding.impact === "serious") {
            findings.push({
              severity: "P1",
              location: finding.page,
              explanation: `${finding.rule}: ${finding.help} (${variant.colorScheme}, ${variant.viewport.width}px)`,
              evidence: `Element ${finding.element}; screenshot ${image.id}`,
            });
          }
        }
        report.push({
          ...variant,
          checked: result.checked,
          existing: result.existing,
          skipped: result.skipped,
        });
      }
      evidence.push(
        await context.storeEvidence({
          displayName: "accessibility-report.json",
          source: new Blob(
            [
              JSON.stringify(
                {
                  summary: totalNew
                    ? "New problems found by the automatic check"
                    : "No new problems found by the automatic check",
                  axe: "4.14.1",
                  results: report,
                },
                null,
                2,
              ),
            ],
            { type: "application/json" },
          ),
        }),
      );
      if (!checked)
        return {
          kind: "blocked",
          reason: "No accessibility pages could be checked. Inspect the configured pages.",
        };
      return findings.length
        ? { kind: "send_back", findings, evidence }
        : { kind: "pass", evidence };
    } catch {
      return {
        kind: "blocked",
        reason:
          "Automatic accessibility scan could not complete. Check candidate startup, browser availability and configured pages.",
      };
    }
  },
} satisfies StagePlugin<(typeof definition.needs)[number]>;

export default () => accessibility;
