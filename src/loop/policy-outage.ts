import { dashboardPath, dashboardUrl } from "../dashboard-links";
import {
  endPolicyOutageSteps,
  getPolicyOutageSteps,
  getWorkItemSteps,
  localRepositorySteps,
  recordPolicyOutageSteps,
  setPolicyOutageQuestionSteps,
  type Db,
  type Q,
  type Steps,
  type PolicyOutage,
  type WorkItemRecord,
} from "../db";
import { policyUnread, type DecisionDocument } from "../closeout-spec";
import { journal } from "../journal";
import { REPOSITORY_CONFIG_PATH } from "../repository-config";
import { cancelQuestionSteps, getQuestionSteps } from "../questions";
import { askSteps } from "./operations";
import { questionSession } from "./item-reads";

export type MainPolicyError = {
  message: string;
  path: string;
  main: string;
  commit: string | null;
};

export async function holdForPolicyOutage(
  store: Db,
  input: {
    item?: WorkItemRecord;
    repository: string;
    unreadable: MainPolicyError;
    now: number;
    publicUrl?: string | null;
  },
): Promise<string> {
  const item = input.item;
  const outage = await store.transaction(function* (q) {
    let before = yield* getPolicyOutageSteps(q, input.repository, true);
    // Why: Settings that don't parse make the Closeout policy fail with the same error, and a start records that without asking.
    if (
      item &&
      before &&
      before.path !== REPOSITORY_CONFIG_PATH &&
      input.unreadable.path === REPOSITORY_CONFIG_PATH &&
      before.error === input.unreadable.message &&
      (yield* askableSteps(q, before))
    ) {
      yield* endPolicyOutageSteps(q, input.repository, before.path);
      before = null;
    }
    const recorded = yield* recordPolicyOutageSteps(q, {
      repository: input.repository,
      error: input.unreadable.message,
      policyPath: input.unreadable.path,
      ...(input.unreadable.path === REPOSITORY_CONFIG_PATH ? { path: REPOSITORY_CONFIG_PATH } : {}),
      main: input.unreadable.main,
      changedBy: input.unreadable.commit,
      now: input.now,
    });
    if (recorded.path === REPOSITORY_CONFIG_PATH && input.unreadable.path !== recorded.path)
      return { ...recorded, error: input.unreadable.message, questionId: null };
    if (
      input.unreadable.path === REPOSITORY_CONFIG_PATH &&
      recorded.path !== REPOSITORY_CONFIG_PATH
    )
      return recorded;
    if (before?.questionId && recorded.questionId === null)
      yield* cancelQuestionSteps(q, before.questionId, input.now);
    if (before === null)
      journal(
        `${policyOutageLabel(recorded.path)} on main of ${input.repository} does not load: ${recorded.error}`,
      );
    if (!item || !(yield* askableSteps(q, recorded))) return recorded;
    yield* askAboutPolicySteps(q, recorded, item, input.now);
    return (yield* getPolicyOutageSteps(q, input.repository))!;
  });
  return policyOutageWait(
    outage,
    item
      ? await store.run((q) => questionLinkSteps(q, outage, item.id, input.publicUrl ?? null))
      : null,
  );
}

export async function policyLoads(
  store: Db,
  repository: string,
  now: number,
  path?: string,
): Promise<PolicyOutage | null> {
  const ended = await store.transaction(function* (q) {
    const outage = yield* endPolicyOutageSteps(q, repository, path);
    if (outage?.questionId) yield* cancelQuestionSteps(q, outage.questionId, now);
    return outage;
  });
  if (ended) journal(`${policyOutageLabel(ended.path)} on main of ${repository} loads again`);
  return ended;
}

function policyOutageLabel(path: string): string {
  return path === REPOSITORY_CONFIG_PATH ? path : "closeout policy";
}

export function policyOutageWait(outage: PolicyOutage, link: string | null = null): string {
  const wait = `The Closeout policy on main doesn't load: ${outage.error}. Paws merges again once it's fixed.`;
  return link ? `${wait} [Open question](${link}).` : wait;
}

// Why: The owner of a folder knows it by its name and its own branch.
function* policyPlaceSteps(q: Q, repository: string): Steps<{ name: string; main: string }> {
  const folder = yield* localRepositorySteps(q, repository);
  return folder
    ? { name: folder.name, main: `\`${folder.branch}\`` }
    : { name: repository, main: "main" };
}

export function policyOutageQuestion(
  outage: PolicyOutage,
  { name, main } = { name: outage.repository, main: "main" },
): string {
  const error = outage.error.replace(/ on main$/, () => ` on ${main}`);
  if (outage.path === REPOSITORY_CONFIG_PATH)
    return `${name} has no usable \`${outage.path}\` on ${main} (${error}); Paws starts it once ${main} has one. Please fix \`${outage.path}\` on ${main}. This question settles by itself once the file loads again.`;
  const changed = outage.changedBy
    ? `Commit ${outage.changedBy} last changed it on ${main}.`
    : `Paws could not tell which commit last changed it on ${main}.`;
  return [
    `The Closeout policy on ${main} of ${name} doesn't load, so Closeout can't judge any change there. Accepted pull requests wait in the merge queue instead of going back to Closeout.`,
    `Please fix \`${outage.policyPath}\` on ${main}. ${changed} This question settles by itself once the policy on ${main} loads again, and the merge queue goes on.`,
    "Load error:",
    "```",
    error,
    "```",
  ].join("\n\n");
}

export function policyLoadFailed(decision: DecisionDocument | null | undefined): boolean {
  return (
    decision?.decision === "blocked" &&
    decision.policy.digest === null &&
    !decision.policy.absent &&
    decision.items.length === 0 &&
    !policyUnread(decision)
  );
}

export async function policyOutageNote(
  store: Db,
  repository: string,
  itemId: string,
  publicUrl: string | null,
  unreadable: MainPolicyError | null = null,
): Promise<string> {
  const current = await store.run((q) => getPolicyOutageSteps(q, repository));
  const outage = current?.path === REPOSITORY_CONFIG_PATH ? null : current;
  const changedBy = unreadable?.commit ?? outage?.changedBy ?? null;
  const changed = changedBy
    ? ` Commit ${changedBy} last changed \`${unreadable?.path ?? outage?.policyPath}\`.`
    : "";
  if (outage === null)
    return `The Closeout policy on main doesn't load, so every task in this repository waits for one fix on main.${changed}`;
  const link = await store.run((q) => questionLinkSteps(q, outage, itemId, publicUrl));
  return `The Closeout policy on main is broken for the whole repository.${changed}${link ? ` One fix on main unblocks every task: [open question](${link}).` : ""}`;
}

function* askableSteps(q: Q, outage: PolicyOutage): Steps<boolean> {
  if (outage.questionId === null) return true;
  if (outage.path === REPOSITORY_CONFIG_PATH) return false;
  return (yield* getQuestionSteps(q, outage.questionId))?.status === "cancelled";
}

function* askAboutPolicySteps(
  q: Q,
  outage: PolicyOutage,
  item: WorkItemRecord,
  now: number,
): Steps<void> {
  const current = yield* getWorkItemSteps(q, item.id);
  if (!current || current.cancelRequested || questionSession(current) === null) return;
  if (outage.path === REPOSITORY_CONFIG_PATH && current.state !== "queued") return;
  const asked = yield* askSteps(
    q,
    {
      itemId: current.id,
      runId: current.currentRunId,
      sessionId: current.sessionId,
      workspace: true,
    },
    "policy-outage",
    policyOutageQuestion(outage, yield* policyPlaceSteps(q, outage.repository)),
    { reason: "policy_outage", now },
  );
  yield* setPolicyOutageQuestionSteps(q, outage.repository, {
    id: asked.question.id,
    itemId: current.id,
  });
}

function* questionLinkSteps(
  q: Q,
  outage: PolicyOutage,
  itemId: string,
  publicUrl: string | null,
): Steps<string | null> {
  if (outage.questionId === null || outage.questionItemId === itemId) return null;
  const status = (yield* getQuestionSteps(q, outage.questionId))?.status;
  if (status !== "open" && status !== "queued") return null;
  const page = `/questions/${encodeURIComponent(outage.questionId)}`;
  return publicUrl ? dashboardUrl(publicUrl, page) : dashboardPath(page);
}
