import { createHash } from "node:crypto";
import { z } from "zod";
import type { RunAgentResult } from "../acp";
import type { CandidateSide, JsonValue, ObservationHandle, PageObservation } from "../plugins";
import type { RunnerCommand } from "../runner-protocol";
import type { StageHost } from "./stage-context";
import { StageToolBlocked, type ToolRun } from "./stage-tool";

export type PageChecks = Pick<
  Extract<RunnerCommand, { type: "checks" }>,
  "rulecheckMode" | "browser"
>;
type Browser = NonNullable<PageChecks["browser"]>;
type App = Browser["preview"] & Pick<Browser, "setup" | "install">;
type BrowserRun = ToolRun & Pick<RunAgentResult, "checkRunnerId">;
type BrowserPort = (command: PageChecks, requiredRunner?: string) => Promise<BrowserRun>;

const row = z.strictObject({
  path: z.string().max(2048),
  status: z.number().int().min(100).max(599),
  result: z.json(),
  screenshotBase64: z.string().max(14_000_000),
  browser: z.string().min(1).max(200),
});
const rowsSchema = z.array(row).max(20);
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

async function browserResult(
  result: BrowserRun,
  paths: readonly string[],
): Promise<readonly PageObservation[]> {
  if (result.errorMessage) throw new StageToolBlocked(result.errorMessage);
  const report = result.toolReport;
  const output = result.checkToolOutput;
  if (
    result.stopReason !== "end_turn" ||
    !result.agentExited ||
    result.cancelled ||
    result.timedOut ||
    result.authRequired ||
    !report ||
    report.exitCode !== 0 ||
    report.name !== "browser" ||
    !output ||
    output.size > 10 * 1024 * 1024 ||
    report.output.sizeBytes !== output.size ||
    report.output.path !== "browser.out"
  )
    throw new Error("The browser check did not return complete observations.");
  const raw = Buffer.from(await output.arrayBuffer());
  if (createHash("sha256").update(raw).digest("hex") !== report.output.sha256)
    throw new Error("The browser check output checksum does not match its receipt.");
  const rows = rowsSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)));
  if (
    rows.length !== paths.length ||
    new Set(rows.map((entry) => entry.path)).size !== paths.length ||
    rows.some((entry) => !paths.includes(entry.path))
  )
    throw new Error("The browser check returned unexpected pages.");
  return rows.map(({ path, status, result: measurement, screenshotBase64, browser }) => {
    const bytes = Buffer.from(screenshotBase64, "base64");
    if (bytes.toString("base64") !== screenshotBase64 || !bytes.subarray(0, 8).equals(PNG))
      throw new Error("The browser check returned an invalid screenshot.");
    return {
      path,
      status,
      result: measurement as JsonValue,
      screenshot: new Blob([bytes], { type: "image/png" }),
      browser,
    };
  });
}

/* Security: A check may only open pages that its options on trusted main name, whatever it calls that option. */
export function pathsIn(config: JsonValue): string[] {
  if (typeof config === "string") return config.startsWith("/") ? [config] : [];
  if (config === null || typeof config !== "object") return [];
  return Object.values(config).flatMap(pathsIn);
}

/* Security: The URL paths and app start command are trusted-main policy values, not candidate
 * data or arbitrary plugin input. Handles are object identities scoped to one check. */
export function stageBrowserPages(
  { setup, install, ...preview }: App,
  paths: readonly string[],
  commits: Readonly<Record<CandidateSide, string>>,
  run: BrowserPort,
): NonNullable<StageHost["pages"]> {
  let runnerId: string | undefined;
  let browser: string | undefined;
  let visiting = false;
  let closed = false;
  const handles = new Map<ObservationHandle, CandidateSide>();
  return {
    async launch(on) {
      if (closed || (on !== "base" && on !== "head")) throw new Error("Invalid browser candidate");
      const handle = Object.freeze({}) as ObservationHandle;
      handles.set(handle, on);
      return handle;
    },
    async visit({ handle, paths: requested, script, ignoreSelectors, ...options }) {
      if (closed || visiting) throw new Error("Browser visits must run one at a time.");
      const on = handles.get(handle);
      if (!on || requested.some((path) => !paths.includes(path)))
        throw new Error("The browser check requested a page outside its trusted policy.");
      const scriptGzip = Buffer.from(Bun.gzipSync(Buffer.from(script))).toString("base64");
      if (scriptGzip.length > 250_000)
        throw new Error("The browser check script exceeds its limit.");
      visiting = true;
      try {
        const result = await run(
          {
            rulecheckMode: "shadow",
            browser: {
              ...options,
              ...(ignoreSelectors ? { ignoreSelectors: [...ignoreSelectors] } : {}),
              paths: [...requested],
              preview,
              ...(setup?.length ? { setup } : {}),
              ...(install ? { install } : {}),
              on,
              head: commits[on],
              scriptGzip,
            },
          },
          runnerId,
        );
        if (!result.checkRunnerId || (runnerId && result.checkRunnerId !== runnerId))
          throw new Error("The browser check runner changed.");
        const rows = await browserResult(result, requested);
        /* Why: Two browsers can draw or measure the same page differently, which would look like a
         * change in the app. */
        const used = new Set([
          ...(browser ? [browser] : []),
          ...rows.map((entry) => entry.browser),
        ]);
        if (used.size > 1)
          throw new StageToolBlocked(
            `The browser changed during the check, from ${[...used].join(" to ")}.`,
          );
        [browser] = used;
        runnerId = result.checkRunnerId;
        return rows;
      } finally {
        visiting = false;
      }
    },
    async close() {
      closed = true;
      handles.clear();
    },
  };
}
