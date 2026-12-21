import { basename } from "node:path";
import type { ResolvedRule } from "./types";

export function probeCheckId(id: string): string {
  return `probe:${id}`;
}

export function probeArgv(
  rule: Pick<ResolvedRule, "exec" | "probe">,
  base: string,
  head: string,
): string[] {
  return [...rule.exec, rule.probe, "--base", base, "--head", head, "--repo", "."];
}

export function probeArtifactPath(sha256: string, probe: string): string {
  return ["probes", sha256, basename(probe)].join("/");
}
