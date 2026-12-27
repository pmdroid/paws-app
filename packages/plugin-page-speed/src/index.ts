import type { StagePlugin, VerifyVerdict } from "../../../src/plugins/api";
import { version } from "../package.json";
import { comparePage, parseSample, type Limits, type Sample } from "./measurements";

const NEEDS = ["launchTrustedCandidate", "visitPages", "storeEvidence"] as const;
type Need = (typeof NEEDS)[number];

const SCRIPT = `(async () => {
  let mainContentMs = null;
  let scriptBlockingMs = null;
  const observers = [];
  if (PerformanceObserver.supportedEntryTypes.includes("largest-contentful-paint")) {
    const lcp = new PerformanceObserver(list => {
      for (const entry of list.getEntries()) mainContentMs = entry.startTime;
    });
    lcp.observe({type:"largest-contentful-paint", buffered:true});
    observers.push(lcp);
  }
  if (PerformanceObserver.supportedEntryTypes.includes("longtask")) {
    scriptBlockingMs = 0;
    const long = new PerformanceObserver(list => {
      for (const entry of list.getEntries())
        scriptBlockingMs += Math.max(0, entry.duration - 50);
    });
    long.observe({type:"longtask", buffered:true});
    observers.push(long);
  }
  await new Promise(resolve => setTimeout(resolve, 0));
  for (const observer of observers) observer.disconnect();
  const entries = performance.getEntriesByType("resource");
  if (entries.length >= 250) return null;
  const files = Object.create(null);
  const sample = { scripts:0, styles:0, images:0, requests:entries.length + 1, files,
    mainContentMs, scriptBlockingMs };
  for (const entry of entries) {
    const url = new URL(entry.name);
    const kind = entry.initiatorType;
    const mime = entry.contentType || "";
    const field = kind === "script" || mime.includes("javascript") ||
      url.pathname.endsWith(".js") || url.pathname.endsWith(".mjs")
      ? "scripts" : mime.includes("text/css") || url.pathname.endsWith(".css")
      ? "styles" : kind === "img" || mime.includes("image/") ? "images" : null;
    if (!field) continue;
    if (entry.encodedBodySize === 0 && url.origin !== location.origin) return null;
    sample[field] += entry.encodedBodySize;
    if (field === "scripts" && url.origin === location.origin)
      files[url.pathname] = (files[url.pathname] || 0) + entry.encodedBodySize;
  }
  return sample;
})()`;

type Config = Readonly<{
  paths: readonly string[];
  scriptGrowthPercent?: number;
  scriptGrowthBytes?: number;
}>;
const blocked = (reason: string): VerifyVerdict => ({ kind: "blocked", reason });

const pageSpeed: StagePlugin<Need> = {
  definition: {
    name: "page-speed",
    kind: "stage",
    apiVersion: 1,
    implementationVersion: version,
    needs: NEEDS,
    configSchema: {
      type: "object",
      required: ["paths"],
      additionalProperties: false,
      properties: {
        paths: {
          type: "array",
          minItems: 1,
          maxItems: 16,
          uniqueItems: true,
          items: { type: "string", pattern: "^/(?!/)[^?#\\\\]*$" },
        },
        scriptGrowthPercent: { type: "number", minimum: 0 },
        scriptGrowthBytes: { type: "integer", minimum: 0 },
      },
    },
  },
  phase: "verify",
  async run(input, context) {
    const config = input.config as Config;
    const paths = config.paths;
    if (!Array.isArray(paths) || paths.length < 1 || paths.length > 16)
      return blocked("Page speed needs one to sixteen trusted paths for ten visits each.");
    const limits: Limits = {
      percent: config.scriptGrowthPercent ?? 10,
      bytes: config.scriptGrowthBytes ?? 50_000,
    };
    const base = await context.launchTrustedCandidate("base");
    const head = await context.launchTrustedCandidate("head");
    const samples = new Map(
      paths.map((path) => [path, { base: [] as (Sample | null)[], head: [] as Sample[] }]),
    );
    for (let repetition = 0; repetition < 5; repetition++) {
      for (const on of ["base", "head"] as const) {
        const visits = await context.visitPages({
          handle: on === "base" ? base : head,
          paths,
          script: SCRIPT,
          viewport: { width: 1440, height: 900 },
        });
        if (
          visits.length !== paths.length ||
          new Set(visits.map((visit) => visit.path)).size !== paths.length
        )
          return blocked("The browser returned an incomplete page measurement.");
        for (const visit of visits) {
          const target = samples.get(visit.path);
          if (!target) return blocked("The browser returned an unexpected page.");
          if (on === "base" && (visit.status === 404 || visit.status === 410)) {
            target.base.push(null);
            continue;
          }
          if (visit.status < 200 || visit.status >= 300)
            return blocked(
              "Page " + visit.path + " did not open on the " + on + " (HTTP " + visit.status + ").",
            );
          const measured = parseSample(visit.result);
          if (!measured)
            return blocked("Page " + visit.path + " could not be measured on the " + on + ".");
          if (on === "base") target.base.push(measured);
          else target.head.push(measured);
        }
      }
    }
    const results = [];
    for (const [path, data] of samples) {
      const missing = data.base.filter((sample) => sample === null).length;
      if (missing !== 0 && missing !== 5)
        return blocked("Page " + path + " was not consistently available on the base.");
      const report = comparePage(missing === 5 ? null : (data.base as Sample[]), data.head, limits);
      results.push({ path, ...report });
    }
    const evidence = [
      await context.storeEvidence({
        displayName: "Page speed measurements.json",
        source: new Blob([JSON.stringify({ limits, pages: results }, null, 2)], {
          type: "application/json",
        }),
      }),
    ];
    const findings = results
      .filter(({ regression }) => regression)
      .map((result) => ({
        severity: "P1" as const,
        location: result.path,
        explanation:
          "Scripts grew from " +
          result.before!.scripts +
          " to " +
          result.after.scripts +
          " bytes, exceeding both configured limits.",
        evidence:
          "Largest file growth: " +
          (result.growth.map(({ path, bytes }) => path + " (+" + bytes + " bytes)").join(", ") ||
            "No same-origin script path available") +
          ".",
      }));
    return findings.length ? { kind: "send_back", findings, evidence } : { kind: "pass", evidence };
  },
};

export default function plugin() {
  return pageSpeed;
}
