import type { SetupResponse } from "../contract";
import { agentsExample, pastAgentName } from "./agents";
import { esc } from "./format";
import { setupStep } from "./page-states";
import { pluginHref, routeHref } from "./route";
import { runningCodeHost } from "./running-code-host";

type Step = {
  title: string;
  hint: string | ((setup: SetupResponse) => string);
  example?: () => string;
  done: (setup: SetupResponse) => boolean;
  result: (setup: SetupResponse) => string;
  action?: { label: string; href: string };
};

const AGENT_STEP: Step = {
  title: "Add your agent account",
  hint: "A login for your agent, or a provider key. Your issues run on it.",
  done: (setup) => setup.agent,
  result: () => "Added",
  action: {
    label: "Add account",
    href: routeHref({ view: "settings", page: "agent-accounts" }),
  },
};

const STANDALONE_AGENT_STEP: Step = {
  ...AGENT_STEP,
  hint: "A login for your agent, or a provider key. Your work runs on it.",
};

/* Why: The step reads as the running code host calls its app, and leads to its page. */
function codeHostStep(standalone: boolean): Step {
  const guide = runningCodeHost()?.guide;
  const connect = `Connect ${guide?.app ? `the ${guide.app}` : (guide?.label ?? "the code host")}`;
  return {
    title: standalone ? `${connect} and choose repositories` : connect,
    hint: standalone
      ? "Every member works on every repository you choose."
      : "Needed to read repositories and open pull requests.",
    done: (setup) => setup.github,
    result: () => "Connected",
    action: guide
      ? { label: `Connect ${guide.label}`, href: pluginHref(guide.id) }
      : { label: "Open Plugins", href: PLUGINS_ACTION.href },
  };
}

const NO_ALLOWANCE = "You have no issue VM allowance. Set one in Workspace › Virtual machines.";

const ISSUE_VM_STEP: Step = {
  title: "Set up issue VMs",
  hint: (setup) =>
    setup.issueVmAllowance
      ? "Work can't run yet. Set up a VM host or a cloud provider in Workspace › Virtual machines."
      : NO_ALLOWANCE,
  done: (setup) => setup.issueVms,
  result: () => "Ready",
  action: {
    label: "Set up VMs",
    href: routeHref({ view: "workspace", page: "virtual-machines" }),
  },
};

const memberVmHint = (setup: SetupResponse) =>
  setup.issueVmAllowance
    ? "Your work waits until an admin sets up issue VMs."
    : "You have no issue VM allowance. An admin must give you one before your work can run.";

const MEMBER_ISSUE_VM_STEP: Step = {
  title: "Get an issue VM",
  hint: memberVmHint,
  done: (setup) => setup.issueVms,
  result: () => "Ready",
};

const PLUGINS_ACTION = {
  label: "Choose plugins",
  href: routeHref({ view: "workspace", page: "plugins" }),
};

const RESTART = "It's installed. Restart Paws to start it.";

const pluginAction = (state: "restart" | "missing") =>
  state === "missing" ? PLUGINS_ACTION : { ...PLUGINS_ACTION, label: "Restart Paws" };

function codeHostPluginStep(state: "restart" | "missing"): Step {
  return {
    title: "Install a code host plugin",
    hint:
      state === "restart"
        ? RESTART
        : "Needed to read repositories and open pull requests. Then connect it on its page.",
    done: () => false,
    result: () => "",
    action: pluginAction(state),
  };
}

function agentPluginStep(state: "restart" | "missing", admin: boolean): Step {
  return {
    title: "Add a coding agent",
    hint: !admin
      ? "An admin has to add a coding agent."
      : state === "restart"
        ? RESTART
        : "Paws has no coding agent yet, so work waits. Install one first.",
    done: () => false,
    result: () => "",
    ...(admin ? { action: pluginAction(state) } : {}),
  };
}

function placePluginStep(state: "restart" | "missing"): Step {
  return {
    title: "Add a place to run work",
    hint:
      state === "restart"
        ? RESTART
        : "Install a cloud VM plugin. Your own Linux machine needs none: add it in Workspace › Virtual machines.",
    done: (setup) => setup.issueVms,
    result: () => "Ready",
    action: pluginAction(state),
  };
}

const FIRST_WORK_DONE = {
  done: (setup: SetupResponse) => setup.delegated,
  result: () => "Started",
};

const trackerSteps = (codeHost: Step): readonly Step[] => [
  {
    title: "Connect Linear",
    hint: "",
    done: () => true,
    result: (setup) => (setup.workspace ? `Connected as ${setup.workspace}` : "Connected"),
  },
  codeHost,
  ISSUE_VM_STEP,
  AGENT_STEP,
  {
    ...FIRST_WORK_DONE,
    title: "Delegate your first issue in Linear",
    hint: "Assign an issue to Paws. Its repository needs a .agents/paws.yaml that names the agents. The issue appears on this page within seconds.",
    example: agentsExample,
  },
];

const standaloneSteps = (codeHost: Step): readonly Step[] => [
  {
    title: "Sign in with GitHub",
    hint: "",
    done: () => true,
    result: () => "Only people you invite get in",
  },
  codeHost,
  {
    ...ISSUE_VM_STEP,
    hint: (setup) =>
      setup.issueVmAllowance
        ? "Runs each piece of work on your Linux machine or a cloud provider."
        : NO_ALLOWANCE,
  },
  STANDALONE_AGENT_STEP,
  {
    ...FIRST_WORK_DONE,
    title: "Start your first work",
    hint: "Open New work on the Issues page, describe the change and pick a repository. Its .agents/paws.yaml names the agents.",
    example: agentsExample,
    action: { label: "Start work", href: routeHref({ view: "issues", id: null }) },
  },
];

const LOCAL_STEPS: readonly Step[] = [
  ISSUE_VM_STEP,
  STANDALONE_AGENT_STEP,
  {
    ...FIRST_WORK_DONE,
    title: "Start your first work",
    hint: "Open New work on the Issues page, choose a Git folder and describe the change. The folder needs a committed .agents/paws.yaml that names the agents.",
    example: agentsExample,
    action: { label: "Start work", href: routeHref({ view: "issues", id: null }) },
  },
];

const TYPES = {
  either: "Sign in with a subscription, or save a key under Providers.",
  api_key: "Save a key under Providers.",
  subscription: "Sign in with a subscription.",
};
const REASONS = {
  wrong_type: "Your account is of another type. ",
  expired: "Your sign-in expired. ",
  missing: "",
};
const COUNTS = ["", "One thing is", "Two things are", "Three things are", "Four things are"];

export function renderSetupChecklist(setup: SetupResponse | null | undefined): string {
  if (!setup) return "";
  const admin = setup.role === "admin";
  const { codeHost = "ready", agent: agentPlugin = "ready", place = "ready" } = setup.plugins ?? {};
  const tracker = setup.linear;
  const hostStep = codeHost === "ready" ? codeHostStep(!tracker) : codeHostPluginStep(codeHost);
  const [all, own] = tracker
    ? [trackerSteps(hostStep), AGENT_STEP]
    : [setup.local ? LOCAL_STEPS : standaloneSteps(hostStep), STANDALONE_AGENT_STEP];
  const needs = setup.accountNeeds?.map(({ agent, type, state }): Step => {
    const refusedKey = type === "api_key" && state === "expired";
    const label = refusedKey ? "Save a new key" : "Sign in again";
    return {
      ...own,
      title: "Connect " + pastAgentName(agent),
      hint: refusedKey
        ? "The provider refused your key. Save a new key under Providers."
        : REASONS[state] + TYPES[type],
      action: { ...own.action!, label: state === "expired" ? label : "Add account" },
      done: () => false,
    };
  });
  if (setup.workspacePays && !admin)
    return setup.delegated && agentPlugin === "ready"
      ? ""
      : `<section class="setup" aria-label="Agent accounts" data-setup-checklist><p class="setup-lede">Your workspace pays for agent work.${agentPlugin === "ready" ? "" : " An admin has to add a coding agent."}${setup.issueVms ? "" : ` ${esc(memberVmHint(setup))}`}</p></section>`;
  const steps = (admin ? all : [own, MEMBER_ISSUE_VM_STEP]).flatMap((step) => {
    if (step === own) {
      if (agentPlugin !== "ready") return [agentPluginStep(agentPlugin, admin)];
      return setup.workspacePays ? [] : (needs ?? [step]);
    }
    if (step.title === ISSUE_VM_STEP.title && place !== "ready" && !setup.issueVms)
      return [placePluginStep(place)];
    return [step];
  });
  const done = steps.map((step) => step.done(setup));
  const next = done.indexOf(false);
  if (next === -1) return "";
  const last = admin ? steps.length - 1 : steps.length;
  const left = done.slice(0, last).filter((finished) => !finished).length;
  const goal = admin
    ? setup.linear
      ? "take work from Linear"
      : "start work"
    : setup.linear
      ? "run your issues"
      : "run your work";
  const lede = left
    ? `${COUNTS[left] ?? left + " things are"} left before Paws can ${goal}.`
    : `Paws is ready to ${goal}.`;
  const rows = steps.map((step, index) => {
    if (done[index])
      return setupStep({ state: "done", title: step.title, side: esc(step.result(setup)) });
    const current = index === next;
    return setupStep({
      state: current ? "next" : "todo",
      title: step.title,
      hint: esc(typeof step.hint === "string" ? step.hint : step.hint(setup)),
      code: step.example?.() ?? "",
      side:
        step.action && (current || index < last)
          ? `<a class="btn${current ? " primary" : ""}" href="${step.action.href}">${esc(step.action.label)}</a>`
          : "",
    });
  });
  return `<section class="setup" aria-labelledby="setup-heading" data-setup-checklist><h2 id="setup-heading">Finish setting up Paws</h2><p class="setup-lede">${lede}</p><ol role="list">${rows.join("")}</ol>${admin ? `<p class="ds-hint">Optional · <a href="${routeHref({ view: "workspace", page: "helpers" })}">Set up background helpers</a></p>` : ""}</section>`;
}
