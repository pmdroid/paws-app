import { createRunFileHttp } from "../run-files";
import type { RunBundles } from "./store";

export function createRunBundlesHttp(bundles: RunBundles) {
  return createRunFileHttp({
    kind: "run_bundle",
    segment: "bundles",
    actions: ["chunks", "finish"],
    failure: "Run bundle request failed",
    journal: "runner-bundles.http",
    async handle(action, raw, access) {
      const result =
        action === "chunks" ? await bundles.upload(access, raw) : await bundles.finish(access, raw);
      return Response.json(result, { headers: { "cache-control": "no-store" } });
    },
  });
}
