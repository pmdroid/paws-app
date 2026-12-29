import { presetNamed, type AgentPresets, type AgentProfile } from "../config";
import { routeFits } from "../core";
import {
  getTaskClassificationSteps,
  getWorkItemSteps,
  itemParentTaskKeySteps,
  listDelegationItemsSteps,
  type Q,
  type Steps,
  type TaskScopeEstimate,
  withProviderSteps,
} from "../db";
import type { RepositoryRoute } from "../repository-config";

type RouteChoice =
  | { rule: RepositoryRoute; profile: AgentProfile; reasons: string[] }
  | { none: string };

export function chooseRoute(input: {
  rules: readonly RepositoryRoute[];
  estimate: TaskScopeEstimate | undefined;
  presets: AgentPresets | undefined;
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
    const preset = presetNamed(input.presets, rule.preset);
    if (!preset) return { none: `rule ${rule.name} names the undefined preset ${rule.preset}` };
    const paths = new Set(estimate.paths).size;
    reasons.push(`${rule.name}: ${paths} files and ${estimate.lines} lines fit.`);
    return { rule, profile: preset.implementer, reasons };
  }
  return { none: reasons.join(" ") };
}

export function* routeChoiceSteps(
  q: Q,
  itemId: string,
  rules: readonly RepositoryRoute[],
  presets: AgentPresets | undefined,
  highRiskGlobs: readonly string[],
): Steps<RouteChoice> {
  const taskKey = yield* itemParentTaskKeySteps(q, itemId);
  let classification = taskKey ? yield* getTaskClassificationSteps(q, taskKey) : null;
  if (classification && "redirect" in classification && classification.redirect)
    classification = yield* getTaskClassificationSteps(q, classification.redirect.taskKey);
  const item = yield* getWorkItemSteps(q, itemId);
  const items = item ? yield* listDelegationItemsSteps(q, item.delegationId) : [];
  const choice = chooseRoute({
    rules,
    estimate: classification && "estimate" in classification ? classification.estimate : undefined,
    presets,
    highRiskGlobs,
    siblings: items.filter((entry) => entry.id !== itemId).length,
  });
  if ("none" in choice) return choice;
  return { ...choice, profile: yield* withProviderSteps(q, choice.profile) };
}
