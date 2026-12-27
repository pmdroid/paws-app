import { createHash } from "node:crypto";
import { z } from "zod";
import type { RunAgentOptions, RunAgentResult } from "../acp";
import type { CandidateSide, JsonValue, ObservationHandle, PageObservation } from "../plugins";
import {
  MINIMUM_RUNNER_VERSION,
  runnerReleaseAtLeast,
  type RunnerVersion,
} from "../runner-protocol";
import type { StageHost } from "./stage-context";

/* Invariant: Publishing the browser worker and qualifying the image is separate from merging this
 * bridge. An unreleased protocol must never be sent to an existing runner. */
const STAGE_BROWSER_RUNNER_RELEASE: RunnerVersion | null = null;
export function stageBrowserEnabled(
  required: RunnerVersion | null = STAGE_BROWSER_RUNNER_RELEASE,
  minimum: RunnerVersion = MINIMUM_RUNNER_VERSION,
) {
  return required !== null && runnerReleaseAtLeast(minimum.join("."), required);
}

type Checks = NonNullable<RunAgentOptions["checksCommand"]>;
type Browser = NonNullable<Checks["browser"]>;
type Preview = Browser["preview"];
type BrowserPort = (command: Checks, requiredRunner?: string) => Promise<RunAgentResult>;

const row = z.strictObject({
  path: z.string().max(2048),
  status: z.number().int().min(100).max(599),
  result: z.json(),
  screenshotBase64: z.string().max(14_000_000),
});
const rowsSchema = z.array(row).max(20);
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

async function browserResult(
  result: RunAgentResult,
  paths: readonly string[],
): Promise<readonly PageObservation[]> {
  const report = result.toolReport;
  const output = result.checkToolOutput;
  if (
    result.stopReason !== "end_turn" ||
    !result.agentExited ||
    result.cancelled ||
    result.timedOut ||
    result.authRequired ||
    result.errorMessage ||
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
  return rows.map(({ path, status, result: measurement, screenshotBase64 }) => {
    const bytes = Buffer.from(screenshotBase64, "base64");
    if (bytes.toString("base64") !== screenshotBase64 || !bytes.subarray(0, 8).equals(PNG))
      throw new Error("The browser check returned an invalid screenshot.");
    return {
      path,
      status,
      result: measurement as JsonValue,
      screenshot: new Blob([bytes], { type: "image/png" }),
    };
  });
}

/* Security: The URL paths and app start command are trusted-main policy values, not candidate
 * data or arbitrary plugin input. Handles are object identities scoped to one check. */
export function stageBrowserPages(
  preview: Preview,
  paths: readonly string[],
  commits: Readonly<Record<CandidateSide, string>>,
  run: BrowserPort,
): NonNullable<StageHost["pages"]> {
  let runnerId: string | undefined;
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
