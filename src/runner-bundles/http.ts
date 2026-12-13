import { createRunFileHttp } from "../run-files";
import {
  RunBundleConflictError,
  RunBundleInvalidError,
  RunBundleLimitError,
  type RunBundles,
} from "./store";

export function createRunBundlesHttp(bundles: RunBundles) {
  return createRunFileHttp({
    kind: "run_bundle",
    segment: "bundles",
    actions: ["chunks", "finish"],
    failure: "Run bundle request failed",
    journal: "runner-bundles.http",
    // 409 means the run is fenced. A malformed request is 400, a run at its bundle limit 413 and
    // a bundle that differs from the stored one 422, so none looks like a revoked grant (403).
    status: (error) =>
      error instanceof RunBundleInvalidError
        ? 400
        : error instanceof RunBundleLimitError
          ? 413
          : error instanceof RunBundleConflictError
            ? 422
            : undefined,
    async handle(action, raw, access) {
      const result =
        action === "chunks" ? await bundles.upload(access, raw) : await bundles.finish(access, raw);
      return Response.json(result, { headers: { "cache-control": "no-store" } });
    },
  });
}
