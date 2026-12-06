import type { SetupResponse } from "../contract";
import { esc } from "./format";
import { routeHref } from "./route";

type Step = {
  title: string;
  help: string;
  done: (setup: SetupResponse) => boolean;
  action?: { label: string; href: string };
  alternative?: { label: string; href: string };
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

const STEPS: readonly Step[] = [
  {
    title: "Connect Linear",
    help: "Paws takes work from issues you delegate to it, and asks its questions there.",
    done: () => true,
  },
  {
    title: "Install the GitHub App on your repositories",
    help: "Paws opens and merges pull requests with it.",
    done: (setup) => setup.github,
    action: {
      label: "Install the GitHub App",
      href: routeHref({ view: "workspace", page: "integrations" }),
    },
  },
  {
    title: "Set up issue VMs",
    help: "Each delegated issue gets a VM of its own. Add a VM host (a Linux machine Paws makes VMs on) or a cloud provider in Settings › Issue VMs.",
    done: (setup) => setup.issueVms || setup.ownRunner,
    action: {
      label: "Set up issue VMs",
      href: routeHref({ view: "workspace", page: "issue-vms" }),
    },
    alternative: {
      label: "Or add a personal runner",
      href: routeHref({ view: "runners", id: null }),
    },
  },
  AGENT_STEP,
  {
    title: "Delegate your first issue in Linear",
    help: "Assign an issue to Paws. It appears on this page within seconds.",
    done: (setup) => setup.delegated,
  },
];

export function renderSetupChecklist(setup: SetupResponse | null | undefined): string {
  if (!setup) return "";
  const steps = setup.role === "admin" ? STEPS : [AGENT_STEP];
  const note =
    setup.role === "member" && !setup.issueVms && !setup.ownRunner
      ? '<span class="muted text-sm">Your issues wait until an admin sets up issue VMs.</span>'
      : "";
  const done = steps.map((step) => step.done(setup));
  if (done.every(Boolean)) return "";
  const next = done.indexOf(false);
  const rows = steps.map((step, index) => {
    const state = done[index] ? "done" : index === next ? "next" : "todo";
    const marker = done[index] ? "✓" : String(index + 1);
    const action =
      index === next && step.action
        ? `<a class="btn primary self-start" href="${step.action.href}">${esc(step.action.label)}</a>`
        : "";
    const alternative =
      index === next && step.alternative
        ? `<a class="self-start text-sm text-primary" href="${step.alternative.href}">${esc(step.alternative.label)}</a>`
        : "";
    return `<li class="flex gap-3 border-t border-border py-3 first:border-t-0${state === "next" ? "" : " text-muted-foreground"}" data-setup-step="${state}"${state === "next" ? ' aria-current="step"' : ""}>
      <span class="grid size-6 shrink-0 place-items-center rounded-full border border-current font-mono text-xs${state === "next" ? " text-state-awaiting" : ""}" aria-hidden="true">${marker}</span>
      <div class="flex min-w-0 flex-col gap-1"><b class="${state === "todo" ? "font-normal" : ""}">${esc(step.title)}</b><span class="muted text-sm">${esc(step.help)}</span>${action}${alternative}${note}</div>
    </li>`;
  });
  const count = done.filter(Boolean).length;
  return `<section class="overview-section" aria-labelledby="setup-heading" data-setup-checklist><h2 id="setup-heading">Set up Paws <span class="cnt">${count} of ${steps.length} done</span></h2><ol class="flex flex-col" role="list">${rows.join("")}</ol></section>`;
}
