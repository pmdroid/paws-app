import type { SetupResponse } from "../contract";
import { esc } from "./format";
import { setupStep } from "./page-states";
import { routeHref } from "./route";

type Step = {
  title: string;
  hint: string;
  done: (setup: SetupResponse) => boolean;
  /** What a finished step says at the end of its row. */
  result: (setup: SetupResponse) => string;
  action?: { label: string; href: string };
  runnerHref?: string;
};

const AGENT_STEP: Step = {
  title: "Add your agent account",
  hint: "The Claude or Codex account your issues run on.",
  done: (setup) => setup.agent,
  result: () => "Added",
  action: {
    label: "Add account",
    href: routeHref({ view: "settings", page: "agent-accounts" }),
  },
};

const STANDALONE_AGENT_STEP: Step = {
  ...AGENT_STEP,
  hint: "The Claude or Codex account your work runs on.",
};

const GITHUB_STEP: Step = {
  title: "Connect the GitHub App",
  hint: "Needed to read repositories and open pull requests.",
  done: (setup) => setup.github,
  result: () => "Connected",
  action: {
    label: "Connect GitHub",
    href: routeHref({ view: "workspace", page: "integrations" }),
  },
};

const ISSUE_VM_STEP: Step = {
  title: "Set up issue VMs",
  hint: "Runs each issue on your Linux machine or a cloud provider.",
  done: (setup) => setup.issueVms || setup.ownRunner,
  result: (setup) => (setup.issueVms ? "Ready" : "Using your own runner"),
  action: {
    label: "Set up VMs",
    href: routeHref({ view: "workspace", page: "issue-vms" }),
  },
  runnerHref: routeHref({ view: "runners", id: null }),
};

const FIRST_WORK_DONE = {
  done: (setup: SetupResponse) => setup.delegated,
  result: () => "Started",
};

/** The last step of each list is the first work: it can only start once the others are done. */
const STEPS: readonly Step[] = [
  {
    title: "Connect Linear",
    hint: "",
    done: () => true,
    result: (setup) => (setup.workspace ? `Connected as ${setup.workspace}` : "Connected"),
  },
  GITHUB_STEP,
  ISSUE_VM_STEP,
  AGENT_STEP,
  {
    ...FIRST_WORK_DONE,
    title: "Delegate your first issue in Linear",
    hint: "Assign an issue to Paws. It appears on this page within seconds.",
  },
];

/** First-run setup for a workspace with no Linear: people sign in with GitHub and start work here. */
const STANDALONE_STEPS: readonly Step[] = [
  {
    title: "Sign in with GitHub",
    hint: "",
    done: () => true,
    result: () => "Only people you invite get in",
  },
  {
    ...GITHUB_STEP,
    title: "Connect the GitHub App and choose repositories",
    hint: "Every member works on every repository you choose.",
  },
  { ...ISSUE_VM_STEP, hint: "Runs each piece of work on your Linux machine or a cloud provider." },
  STANDALONE_AGENT_STEP,
  {
    ...FIRST_WORK_DONE,
    title: "Start your first work",
    hint: "Open New work on the Issues page, describe the change and pick a repository.",
    action: { label: "Start work", href: routeHref({ view: "issues", id: null }) },
  },
];

const COUNTS = ["", "One thing is", "Two things are", "Three things are"];

export function renderSetupChecklist(setup: SetupResponse | null | undefined): string {
  if (!setup) return "";
  const admin = setup.role === "admin";
  const [all, own] = setup.linear ? [STEPS, AGENT_STEP] : [STANDALONE_STEPS, STANDALONE_AGENT_STEP];
  const steps = admin ? all : [own];
  const done = steps.map((step) => step.done(setup));
  const next = done.indexOf(false);
  if (next === -1) return "";
  const note =
    !admin && !setup.issueVms && !setup.ownRunner
      ? ` Your ${setup.linear ? "issues wait" : "work waits"} until an admin sets up issue VMs.`
      : "";
  const last = admin ? steps.length - 1 : steps.length;
  const left = done.slice(0, last).filter((finished) => !finished).length;
  const goal = admin
    ? setup.linear
      ? "take work from Linear"
      : "start work"
    : setup.linear
      ? "run your issues"
      : "run your work";
  const lede = left ? `${COUNTS[left]} left before Paws can ${goal}.` : `Paws is ready to ${goal}.`;
  const rows = steps.map((step, index) => {
    if (done[index])
      return setupStep({ state: "done", title: step.title, side: esc(step.result(setup)) });
    const current = index === next;
    const runner = step.runnerHref
      ? ` <a href="${step.runnerHref}">Or add a personal runner</a>`
      : "";
    return setupStep({
      state: current ? "next" : "todo",
      title: step.title,
      hint: esc(step.hint + note) + runner,
      side:
        step.action && (current || index < last)
          ? `<a class="btn${current ? " primary" : ""}" href="${step.action.href}">${esc(step.action.label)}</a>`
          : "",
    });
  });
  return `<section class="setup" aria-labelledby="setup-heading" data-setup-checklist><h2 id="setup-heading">Finish setting up Paws</h2><p class="setup-lede">${lede}</p><ol role="list">${rows.join("")}</ol>${admin ? `<p class="ds-hint">Optional · <a href="${routeHref({ view: "workspace", page: "agents" })}">Set up background helpers</a></p>` : ""}</section>`;
}
