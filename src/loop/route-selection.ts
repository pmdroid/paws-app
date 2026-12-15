import type { AgentProfile, AgentSettings } from "../config";
import { routeFits } from "../core";
import {
  getTaskClassificationSteps,
  getWorkItemSteps,
  itemParentTaskKeySteps,
  listDelegationItemsSteps,
  type Q,
  type Steps,
  type TaskScopeEstimate,
} from "../db";
import type { RepositoryRoute } from "../repository-config";

type RouteChoice =
  | { rule: RepositoryRoute; profile: AgentProfile; reasons: string[] }
  | { none: string; unknownPreset?: true };

export function chooseRoute(input: {
  rules: readonly RepositoryRoute[];
  estimate: TaskScopeEstimate | undefined;
  presets: AgentSettings["presets"];
  highRiskGlobs: readonly string[];
  siblings: number;
}): RouteChoice {
  const { estimate } = input;
  if (input.rules.length === 0) return { none: "no routing rules" };
  if (!estimate) return { none: "the task has no scope estimate" };
  if (!estimate.confident) return { none: "the scope estimate is not confident" };
  if (input.siblings > 0)
    return {
      none: `the delegation has ${input.siblings} other item${input.siblings === 1 ? "" : "s"}, and the estimate covers all of them`,
    };
  const reasons: string[] = [];
  for (const rule of input.rules) {
    const fit = routeFits(rule, estimate, input.highRiskGlobs);
    if (!fit.fits) {
      reasons.push(`${rule.name}: ${fit.reason}`);
      continue;
    }
    const key = (name: string) => name.trim().toLowerCase();
    const name = Object.keys(input.presets ?? {}).find(
      (preset) => key(preset) === key(rule.preset),
    );
    if (name === undefined)
      return {
        none: `\`.agents/paws.yaml\` routing rule ${rule.name} names no workspace preset ${rule.preset}`,
        unknownPreset: true,
      };
    const paths = new Set(estimate.paths).size;
    reasons.push(`${rule.name}: ${paths} files and ${estimate.lines} lines fit.`);
    return { rule, profile: input.presets![name]!.implementer, reasons };
  }
  return { none: reasons.join(" ") };
}

export function* routeChoiceSteps(
  q: Q,
  itemId: string,
  rules: readonly RepositoryRoute[],
  presets: AgentSettings["presets"],
  highRiskGlobs: readonly string[],
): Steps<RouteChoice> {
  const taskKey = yield* itemParentTaskKeySteps(q, itemId);
  let classification = taskKey ? yield* getTaskClassificationSteps(q, taskKey) : null;
  if (classification && "redirect" in classification && classification.redirect)
    classification = yield* getTaskClassificationSteps(q, classification.redirect.taskKey);
  const item = yield* getWorkItemSteps(q, itemId);
  const items = item ? yield* listDelegationItemsSteps(q, item.delegationId) : [];
  return chooseRoute({
    rules,
    estimate: classification && "estimate" in classification ? classification.estimate : undefined,
    presets,
    highRiskGlobs,
    siblings: items.filter((entry) => entry.id !== itemId).length,
  });
}
