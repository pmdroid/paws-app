import { pathMatches } from "../evaluate/paths";
import type { TestContext, TestSelection } from "./types";

export function excludeCiOnly(
  context: TestContext,
  selection: Extract<TestSelection, { mode: "selected" }>,
) {
  const patterns = context.item.select.ci_only;
  if (!patterns?.length) return selection;
  const excluded = selection.targets.filter((file) =>
    patterns.some((pattern) => pathMatches(pattern, file)),
  );
  if (!excluded.length) return selection;
  const { exact: _exact, ...rest } = selection;
  return {
    ...rest,
    targets: selection.targets.filter((file) => !excluded.includes(file)),
    reasons: [
      ...excluded.map((file) => `${file} matches select.ci_only and runs in CI`),
      ...selection.reasons,
    ],
  };
}
