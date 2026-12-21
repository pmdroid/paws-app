import type { SetupResponse } from "../contract";
import { esc } from "./format";
import { routeHref } from "./route";

type Step = {
  title: string;
  help: string;
  done: (setup: SetupResponse) => boolean;
  action?: { label: string; href: string };
  runnerHref?: string;
};

const AGENT_STEP: Step = {
  title: "Add your agent account",
  help: "The Claude or Codex account your issues run on.",
  done: (setup) => setup.agent,
  action: {
    label: "Add your agent account",
    href: routeHref({ view: "settings", page: "agent-accounts" }),
  },
};

const GITHUB_STEP: Step = {
  title: "Install the GitHub App on your repositories",
  help: "Paws opens and merges pull requests with it.",
  done: (setup) => setup.github,
  action: {
    label: "Install the GitHub App",
    href: routeHref({ view: "workspace", page: "integrations" }),
  },
};

const ISSUE_VM_STEP: Step = {
  title: "Set up issue VMs",
  help: "Each delegated issue gets a VM of its own. Add a VM host (a Linux machine Paws makes VMs on) or a cloud provider in Settings › Issue VMs.",
  done: (setup) => setup.issueVms || setup.ownRunner,
  action: {
    label: "Set up issue VMs",
    href: routeHref({ view: "workspace", page: "issue-vms" }),
  },
  runnerHref: routeHref({ view: "runners", id: null }),
};

const STEPS: readonly Step[] = [
  {
    title: "Connect Linear",
    help: "Paws takes work from issues you delegate to it, and asks its questions there.",
    done: () => true,
  },
  GITHUB_STEP,
  ISSUE_VM_STEP,
  AGENT_STEP,
  {
    title: "Delegate your first issue in Linear",
    help: "Assign an issue to Paws. It appears on this page within seconds.",
    done: (setup) => setup.delegated,
  },
];

/** First-run setup for a workspace with no Linear: people sign in with GitHub and start work here. */
const STANDALONE_STEPS: readonly Step[] = [
  {
    title: "Sign in with GitHub",
    help: "People sign in with GitHub, and only the people you invite get in.",
    done: () => true,
  },
  {
    ...GITHUB_STEP,
    title: "Install the GitHub App and choose repositories",
    help: "Every member works on every repository you choose. Paws opens and merges pull requests with the App.",
  },
  {
    ...ISSUE_VM_STEP,
    help: "Each piece of work gets a VM of its own. Add a VM host (a Linux machine Paws makes VMs on) or a cloud provider in Settings › Issue VMs.",
  },
  AGENT_STEP,
  {
    title: "Start your first work",
    help: "Open New work on the Issues page, describe the change and pick a repository.",
    done: (setup) => setup.delegated,
    action: { label: "Start work", href: routeHref({ view: "issues", id: null }) },
  },
];

export function renderSetupChecklist(setup: SetupResponse | null | undefined): string {
  if (!setup) return "";
  const steps = setup.role === "admin" ? (setup.linear ? STEPS : STANDALONE_STEPS) : [AGENT_STEP];
  const note =
    setup.role === "member" && !setup.issueVms && !setup.ownRunner
      ? '<span class="muted text-sm">Your issues wait until an admin sets up issue VMs.</span>'
      : "";
  const done = steps.map((step) => step.done(setup));
  const next = done.indexOf(false);
  if (next === -1) return "";
  const rows = steps.map((step, index) => {
    const state = done[index] ? "done" : index === next ? "next" : "todo";
    const marker = done[index] ? "✓" : String(index + 1);
    const action =
      index === next && step.action
        ? `<a class="btn primary self-start" href="${step.action.href}">${esc(step.action.label)}</a>`
        : "";
    const alternative =
      index === next && step.runnerHref
        ? `<a class="self-start text-sm text-primary" href="${step.runnerHref}">Or add a personal runner</a>`
        : "";
    return `<li class="flex gap-3 border-t border-border py-3 first:border-t-0${state === "next" ? "" : " text-muted-foreground"}" data-setup-step="${state}"${state === "next" ? ' aria-current="step"' : ""}>
      <span class="grid size-6 shrink-0 place-items-center rounded-full border border-current font-mono text-xs${state === "next" ? " text-state-awaiting" : ""}" aria-hidden="true">${marker}</span>
      <div class="flex min-w-0 flex-col gap-1"><b class="${state === "todo" ? "font-normal" : ""}">${esc(step.title)}</b><span class="muted text-sm">${esc(step.help)}</span>${action}${alternative}${note}</div>
    </li>`;
  });
  const count = done.filter(Boolean).length;
  return `<section class="overview-section" aria-labelledby="setup-heading" data-setup-checklist><h2 id="setup-heading">Set up Paws <span class="cnt">${count} of ${steps.length} done</span></h2><ol class="flex flex-col" role="list">${rows.join("")}</ol></section>`;
}
