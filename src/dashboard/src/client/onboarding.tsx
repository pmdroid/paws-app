import {
  Laptop,
  Code2,
  ChartNoAxesCombined,
  ChevronRight,
  Server,
  ArrowLeft,
  ArrowRight,
  Info,
} from "lucide-react";
import { SIGN_IN_SERVICE } from "./settings-pages";
import { SetupRail } from "./setup-rail";
import { AppearanceControl } from "./appearance";
import { Delivery, NetworkDetails } from "./onboarding-delivery";
import { routeHref } from "./route";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { SETUP_PROVIDERS } from "../../../plugins/shipped";
import { journalCaught } from "../journal";
import { PersonalPlugins } from "./plugin-personal";
import type { SetupAction } from "./plugin-setup";
import { PluginPage } from "./plugin-settings";
import { PluginChoices } from "./onboarding-plugins";
import { MemberAccess, Review } from "./onboarding-review";
import { renderMarkup } from "./theme";
import { Button } from "./ui/button";

function Users({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.85"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="9" cy="8" r="4" />
      <path d="M2 20v-2q0-4 7-4t7 4v2m0-16a4 4 0 0 1 0 8m2 3q4 1 4 5" />
    </svg>
  );
}
function User({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.85"
      strokeLinecap="round"
    >
      <circle cx="12" cy="8" r="4" />
      <path d="M5 20v-2q0-4 7-4t7 4v2" />
    </svg>
  );
}
function Plug({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.85"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M9 3v5m6-5v5M6 8h12v3a6 6 0 1 1-12 0Zm6 9v4" />
    </svg>
  );
}
function X({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.85"
      strokeLinecap="round"
    >
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  );
}
function Host({ size }: { size: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.85"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path
        fill="currentColor"
        stroke="none"
        d="M12 .8a11.5 11.5 0 0 0-3.64 22.41c.58.11.79-.25.79-.56v-2.18c-3.21.7-3.89-1.36-3.89-1.36-.52-1.34-1.29-1.7-1.29-1.7-1.04-.71.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.76 2.7 1.25 3.36.95.1-.75.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.29 1.19-3.1-.12-.29-.52-1.46.12-3.05 0 0 .96-.31 3.16 1.18a11.2 11.2 0 0 1 5.76 0c2.19-1.49 3.15-1.18 3.15-1.18.65 1.59.24 2.76.12 3.05.74.81 1.19 1.84 1.19 3.1 0 4.43-2.69 5.4-5.26 5.68.41.36.78 1.06.78 2.14v3.21c0 .31.21.68.8.56A11.5 11.5 0 0 0 12 .8Z"
      />
    </svg>
  );
}
const { host, tracker } = SETUP_PROVIDERS;
const modes = {
  local: { label: "Local", icon: Laptop },
  host: { ...host, icon: Code2 },
  tracker: { ...tracker, icon: ChartNoAxesCombined },
};
const labels = {
  workflow: "Workflow",
  workspace: "Workspace",
  webhooks: "Webhooks",
  host: host.label,
  tracker: tracker.label,
  agents: "Agents & runner",
  connections: "Connections",
  review: "Review",
};
type Step = keyof typeof labels;
type Preset = keyof typeof modes;
export type GuideProgress = {
  revision: number;
  status: "active" | "paused" | "complete";
  preset: Preset;
  resumeAt: Step;
};
type Viewer = {
  name: string;
  user: string;
  handle?: string | null;
  credit?: string | null;
  role: "admin" | "member";
  workspaceId: string;
  local: boolean;
  csrf: string;
};
type Guide = { progress: GuideProgress; viewer: Viewer };
let current: Guide | null = null;

export function hasGuide() {
  return current !== null;
}
export function initializeGuide(progress: GuideProgress | null | undefined, viewer: Viewer) {
  current = progress ? { progress, viewer } : null;
  removeGuide();
  if (current && progress?.status === "active") show(current);
}
export function clearGuide() {
  current = null;
  removeGuide();
}
function removeGuide() {
  const root = document.getElementById("paws-guide");
  if (!root) return;
  renderMarkup(root, "", { preserveEdits: false });
  root.remove();
}
function show(guide: Guide) {
  const root = document.createElement("div");
  root.id = "paws-guide";
  document.body.append(root);
  renderMarkup(
    root,
    <Walkthrough
      guide={guide}
      dismiss={() => {
        if (root.isConnected) removeGuide();
        window.dispatchEvent(new Event("paws:guide"));
      }}
    />,
  );
}

export function GuideLauncher() {
  const [, refresh] = useState(0);
  useEffect(() => {
    const update = () => refresh((n) => n + 1);
    window.addEventListener("paws:guide", update);
    return () => window.removeEventListener("paws:guide", update);
  }, []);
  if (!current) return null;
  if (current.progress.status === "complete")
    return (
      <Button variant="outline" onClick={() => current && show(current)}>
        Review setup
      </Button>
    );
  return (
    <Button variant="outline" onClick={() => current && show(current)}>
      Resume setup
    </Button>
  );
}

function guideSteps(preset: Preset, local: boolean, member: boolean): Step[] {
  if (member) return ["workspace", "connections", "review"];
  const steps: Step[] = ["workflow", "workspace"];
  if (preset !== "local") {
    steps.push("webhooks");
    if (!local || preset === "host") steps.push("host");
    if (preset === "tracker") steps.push("tracker");
  }
  return [...steps, "agents", "review"];
}

function Workflow({
  local,
  busy,
  choose,
}: {
  local: boolean;
  busy: boolean;
  choose: (mode: Preset) => void;
}) {
  const details = {
    local: [
      local ? "One owner on this computer" : "Without an issue tracker",
      "Choose a local Git folder and sign in to a coding agent. Accepted changes go to a new branch.",
    ],
    host: [
      local ? "Repositories on " + host.label : "An invite-only workspace",
      "Sign in with " +
        host.label +
        ", choose repositories and start work in Paws or from " +
        host.label +
        " Issues.",
    ],
    tracker: [
      "A team working in " + tracker.label,
      "Authorize a " +
        tracker.label +
        " workspace, map teams to " +
        host.label +
        " repositories and delegate an issue.",
    ],
  };
  return (
    <div className="ob-options" role="group" aria-label="Onboarding modes">
      {(Object.keys(modes) as Preset[]).map((key) => {
        const { icon: Icon, label } = modes[key];
        const [sub, detail] = details[key];
        return (
          <button
            type="button"
            className="ob-option"
            key={key}
            data-workflow={key}
            disabled={busy}
            onClick={() => choose(key)}
          >
            <span className="ob-mark">
              <Icon size={19} aria-hidden="true" />
            </span>
            <span>
              <span className="ob-split">
                <strong>{label}</strong>
                <span className="ob-meta">{guideSteps(key, local, false).length} steps</span>
              </span>
              <span className="ob-sub">{sub}</span>
              <small>{detail}</small>
            </span>
            <ChevronRight size={16} aria-hidden="true" />
          </button>
        );
      })}
    </div>
  );
}

function Workspace({ viewer }: { viewer: Viewer }) {
  return (
    <MemberAccess
      account={viewer.handle ? SIGN_IN_SERVICE + " account" : "Your account"}
      identity={viewer.handle ? "@" + viewer.handle : viewer.user}
    />
  );
}

function Account({ viewer }: { viewer: Viewer }) {
  const handle = viewer.handle;
  return (
    <div className="guide-row">
      <Host size={19} />
      <div>
        <strong>{viewer.user}</strong>
        <small>
          {handle && `@${handle} · `}
          {host.label}
        </small>
      </div>
      <span className="guide-success">
        <svg
          width={17}
          height={17}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          stroke="currentColor"
          strokeWidth="1.85"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="12" cy="12" r="9" />
          <path d="m8 12 3 3 5-6" />
        </svg>
        Signed in
      </span>
    </div>
  );
}

function PersonalRows() {
  return (
    <>
      <div className="guide-row">
        <User size={19} />
        <div>
          <strong>Personal settings</strong>
          <small>Choose how Paws connects to your accounts.</small>
        </div>
      </div>
      <div className="guide-row">
        <Users size={19} />
        <div>
          <strong>Team settings</strong>
          <small>Your admin manages plugins, projects and runners.</small>
        </div>
      </div>
    </>
  );
}

type Invitation = {
  configured: boolean;
  prompt: string;
  evidence: boolean;
  signIn: string;
  href: string;
  failure: string;
};
export function renderInvitation(root: Element, props: Invitation) {
  renderMarkup(root, <InvitationPage {...props} />);
}
function InvitationPage({ configured, prompt, evidence, signIn, href, failure }: Invitation) {
  const [later, pause] = useState(false);
  return (
    <section className="guide-signin login-panel">
      <dialog open className="paws-guide setup-guide" aria-labelledby="invite-title">
        <GuideHeader
          action={
            !later && (
              <button className="guide-quiet" aria-label="Pause setup" onClick={() => pause(true)}>
                <X size={18} />
              </button>
            )
          }
        >
          <Users size={14} /> Member · Step 1 of 3
        </GuideHeader>
        <div className="ob-flow">
          <Rail title="Join Paws" steps={["workspace", "connections", "review"]} index={0} />
          <div className="guide-panel">
            <div className="guide-content">
              <h1 id="invite-title">
                {later
                  ? "Setup paused"
                  : evidence
                    ? "Sign in to view this evidence"
                    : "Sign in to Paws"}
              </h1>
              <p className="guide-intro">
                {later
                  ? "Resume when you’re ready to sign in."
                  : "Your team uses Paws to turn issues into reviewed code changes."}
              </p>
              {!later && (
                <>
                  <div className="guide-card">
                    <b>P</b>
                    <div>
                      <strong>Paws</strong>
                      <small>{window.location.host}</small>
                    </div>
                    <span>Member</span>
                  </div>
                  <div className="guide-row">
                    <Host size={19} />
                    <div>
                      <strong>Continue with {host.label}</strong>
                      <small>{prompt}</small>
                    </div>
                  </div>
                  <PersonalRows />
                  {!configured && <p role="status">{failure}</p>}
                </>
              )}
            </div>
            <footer>
              {later ? (
                <button className="guide-primary" onClick={() => pause(false)}>
                  Resume setup
                </button>
              ) : (
                <>
                  <button className="guide-quiet" onClick={() => pause(true)}>
                    Later
                  </button>
                  {configured && (
                    <a className="guide-primary" href={href}>
                      <Host size={17} />
                      {signIn}
                    </a>
                  )}
                </>
              )}
            </footer>
          </div>
        </div>
      </dialog>
    </section>
  );
}

function GuideHeader({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="guide-top">
      <div className="guide-crumbs">
        <div className="workspace-home">
          <span className="ds-brand" aria-hidden="true">
            P
          </span>
          <b>Paws</b>
        </div>
        <span className="ds-crumb-sep" aria-hidden="true">
          /
        </span>
        <span>Onboarding</span>
      </div>
      <div className="view-status" role="status" aria-atomic="true">
        <span className="flag accent">{children}</span>
      </div>
      <div className="guide-tools">
        {action}
        {action && <span className="workspace-divider" aria-hidden="true" />}
        <AppearanceControl />
      </div>
    </div>
  );
}

function Rail({
  title,
  steps,
  index,
  go,
  exit,
}: {
  title: string;
  exit?: () => void;
  steps: Step[];
  index: number;
  go?: (key: Step) => void;
}) {
  return (
    <SetupRail
      guided
      title={title}
      current={index}
      sequence={steps.map((key, i) => ({ id: key, title: labels[key], complete: i < index }))}
      visit={go}
      back={
        exit ? (
          <button className="ob-back" type="button" onClick={exit}>
            <ArrowLeft size={14} />
            Your workspace
          </button>
        ) : go && index > 0 ? (
          <button className="ob-back" type="button" onClick={() => go(steps[0]!)}>
            <ArrowLeft size={14} />
            {labels[steps[0]!]}
          </button>
        ) : undefined
      }
    />
  );
}

function Walkthrough({ guide, dismiss }: { guide: Guide; dismiss: () => void }) {
  const { viewer, progress } = guide;
  const member = viewer.role === "member";
  const [preset, select] = useState(progress.preset);
  const [setupAction, setSetupAction] = useState<SetupAction>("blocked");
  const submitReady = setupAction === "save" || setupAction === "authorize";
  const [plugin, edit] = useState<{ id: string; label: string }>();
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const steps = guideSteps(preset, viewer.local, member);
  const [step, set] = useState<Step>(() =>
    steps.includes(progress.resumeAt) ? progress.resumeAt : steps[0]!,
  );
  const [deliveryAction, setDeliveryAction] = useState<{
    subtitle: string;
    check?: () => void;
    checking: boolean;
  } | null>(null);
  const action = step === "webhooks" ? deliveryAction : null;
  const index = steps.indexOf(step);
  const next = steps[index + 1];
  const previous = steps[index - 1];
  const configure = (id: string, label: string) => edit({ id, label });
  const save = async (
    resumeAt: Step,
    status: GuideProgress["status"] = "active",
    choice = preset,
  ) => {
    if (busy) return;
    wait(true);
    fail("");
    try {
      const response = await fetch("/api/setup/onboarding", {
        method: "PUT",
        headers: { "content-type": "application/json", "x-paws-csrf": viewer.csrf },
        body: JSON.stringify({
          workspaceId: viewer.workspaceId,
          role: viewer.role,
          expectedRevision: guide.progress.revision,
          resumeAt,
          preset: choice,
          status,
        }),
      });
      if (!response.ok) {
        fail(
          response.status === 409
            ? "Setup changed in another tab. Reload to continue."
            : "Couldn’t save progress. Check your access and try again.",
        );
        return;
      }
      guide.progress = (await response.json()) as GuideProgress;
      if (status === "active") {
        select(guide.progress.preset);
        set(resumeAt);
      } else {
        dialog.current?.close();
        dismiss();
        const destination = member
          ? routeHref({ view: "overview" })
          : routeHref({ view: "projects", id: null }) + "?view=setup";
        if (
          status === "complete" &&
          location.pathname.replace(/\/$/, "") !== destination.replace(/\/$/, "")
        )
          window.location.assign(destination);
      }
    } catch (caught) {
      journalCaught(caught, "onboarding.save", null);
      fail("Couldn’t save progress. Try again.");
    } finally {
      wait(false);
    }
  };
  const close = () => (plugin ? edit(undefined) : void save(step, "paused"));
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
    dialog.current?.scrollTo(0, 0);
  }, [step, plugin]);
  const [title, intro] = {
    workflow: ["Where will work start?", "Choose how to configure Paws. Add projects after setup."],
    workspace: member
      ? ["Join " + viewer.name, "You’re signed in to the team workspace."]
      : [
          "Who will use Paws?",
          viewer.local
            ? "This workspace has one owner and stays private."
            : "Your team signs in with an invited account.",
        ],
    webhooks: [
      "How should events arrive?",
      action?.subtitle ?? "Choose how to receive updates. Keep the dashboard private.",
    ],
    host: [
      "Connect " + host.label,
      "Install the code host and configure the app. Choose repositories later.",
    ],
    tracker: [
      "Connect " + tracker.label,
      "Install the tracker and configure workspace access. Add projects later.",
    ],
    agents: [
      "Agents & runner",
      "Choose plugins for this workspace. You can install more and sign in later.",
    ],
    connections: [
      "Your connections",
      host.label + " identifies your work. You can link other accounts now or later.",
    ],
    review: member
      ? [
          "Review your access",
          "You can open the workspace now. Starting work depends on your account and VM allowance.",
        ]
      : ["Review your setup", "Finish to open your workspace. Add projects whenever you’re ready."],
  }[step];
  const mode = modes[preset];
  const provider = step === "host" || step === "tracker" ? SETUP_PROVIDERS[step] : null;
  return (
    <dialog
      ref={dialog}
      className="paws-guide setup-guide"
      aria-labelledby="guide-title"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <GuideHeader
        action={
          <button
            className="guide-quiet"
            disabled={busy}
            aria-label={plugin ? "Back to setup" : "Pause setup"}
            onClick={close}
          >
            <X size={18} />
          </button>
        }
      >
        {step === "workflow" ? (
          <>
            <Info size={14} /> Choose a mode
          </>
        ) : plugin ? (
          plugin.id.startsWith("agent-provider:") ? (
            <>
              <Plug size={18} />
              Coding agents
            </>
          ) : plugin.id.startsWith("network:") || plugin.id.startsWith("vm-provider:") ? (
            <>
              <Server size={18} />
              Virtual machines
            </>
          ) : (
            <>
              <Code2 size={18} />
              Code &amp; issues
            </>
          )
        ) : (
          <>
            <Info size={14} />
            Step {index + 1} of {steps.length}
          </>
        )}
      </GuideHeader>
      {step === "workflow" ? (
        <div className="ob-index">
          <h1 tabIndex={-1} ref={heading} className="sr-only" id="guide-title">
            {title}
          </h1>
          <Workflow
            busy={busy}
            local={viewer.local}
            choose={(key) => void save("workspace", "active", key)}
          />
          {error && <p role="alert">{error}</p>}
          <button className="ob-back" disabled={busy} onClick={close}>
            {busy ? "Saving…" : "Set up later"}
          </button>
        </div>
      ) : (
        <div className="ob-flow">
          <Rail
            title={
              plugin
                ? "Plugin settings"
                : member
                  ? SIGN_IN_SERVICE + " · Member"
                  : mode.label + " setup"
            }
            exit={member && !plugin ? close : undefined}
            steps={steps}
            index={index}
            go={busy || plugin ? undefined : (key) => void save(key)}
          />
          <div className="guide-panel">
            <div className="guide-content">
              <h1 tabIndex={-1} ref={heading} id="guide-title">
                {plugin?.id === host.id ? host.label + " App" : (plugin?.label ?? title)}
              </h1>
              {plugin ? (
                <PluginPage
                  onSetupAction={setSetupAction}
                  key={plugin.id}
                  id={plugin.id}
                  engine={window.location.origin}
                  open={() => edit(undefined)}
                />
              ) : (
                <>
                  {!provider && !(member && step === "workspace") && (
                    <p className="guide-intro">{intro}</p>
                  )}

                  {step === "workspace" && (
                    <>
                      {member ? <Workspace viewer={viewer} /> : <NetworkDetails />}
                      {!member && (
                        <>
                          <h3>Runner network plugin</h3>
                          <PluginChoices kind="network" configure={configure} />
                        </>
                      )}
                    </>
                  )}
                  {step === "connections" && (
                    <>
                      <Account viewer={viewer} />
                      <div className="guide-row">
                        <Code2 size={19} aria-hidden="true" />
                        <div>
                          <strong>Commit credit</strong>
                          <small>{viewer.credit ?? "No verified identity"}</small>
                        </div>
                      </div>
                      <PersonalPlugins engine={window.location.origin} onboarding />
                    </>
                  )}
                  {step === "webhooks" && <Delivery preset={preset} onAction={setDeliveryAction} />}
                  {provider && (
                    <PluginChoices
                      key={step}
                      kind={provider.id.split(":")[0]!}
                      only={provider.id}
                      introduction={intro}
                      editor={
                        <PluginPage
                          key={provider.id}
                          id={provider.id}
                          engine={window.location.origin}
                          onSetupAction={setSetupAction}
                          open={() => void save(step)}
                        />
                      }
                      configure={configure}
                    />
                  )}
                  {step === "agents" && (
                    <>
                      <PluginChoices kind="agent-provider" configure={configure} />

                      <PluginChoices kind="vm-provider" configure={configure} />
                    </>
                  )}
                  {step === "review" && (
                    <Review
                      member={member}
                      name={viewer.name}
                      identity={viewer.handle ? "@" + viewer.handle : viewer.user}
                      team={!viewer.local}
                      workflow={mode.label + (preset === "local" ? " · dashboard intake" : "")}
                      provider={preset !== "local"}
                    />
                  )}
                </>
              )}
            </div>
            {error && <p role="alert">{error}</p>}
            <footer>
              {plugin ? (
                <>
                  <button className="guide-quiet" onClick={close}>
                    Back to setup
                  </button>
                  {submitReady && (
                    <button type="submit" form="setup-plugin-form" className="guide-primary">
                      {setupAction === "authorize" ? "Authorize workspace" : "Save & check"}
                    </button>
                  )}
                </>
              ) : (
                <>
                  <button
                    className="guide-quiet"
                    disabled={busy}
                    onClick={() =>
                      previous && step !== "agents" && !action?.check
                        ? void save(previous)
                        : close()
                    }
                  >
                    {previous && step !== "agents" && !action?.check && (
                      <ArrowLeft size={14} aria-hidden="true" />
                    )}
                    {previous && step !== "agents" && !action?.check ? "Back" : "Set up later"}
                  </button>
                  {provider && submitReady ? (
                    <button
                      key="submit"
                      type="submit"
                      form="setup-plugin-form"
                      className="guide-primary"
                    >
                      {setupAction === "authorize"
                        ? "Authorize workspace"
                        : step === "host"
                          ? "Connect & continue"
                          : "Save & check"}
                    </button>
                  ) : (
                    <button
                      className="guide-primary"
                      key="advance"
                      disabled={busy || action?.checking || (!!provider && setupAction !== "ready")}
                      onClick={
                        action?.check ??
                        (() => void save(next ?? step, next ? "active" : "complete"))
                      }
                    >
                      {busy
                        ? "Saving…"
                        : action?.checking
                          ? "Checking…"
                          : action?.check
                            ? "Check Funnel"
                            : !next
                              ? member
                                ? "Open workspace"
                                : "Finish setup"
                              : provider
                                ? "Continue"
                                : next === "review" && !member
                                  ? "Review setup"
                                  : index < 1 || member
                                    ? "Continue"
                                    : "Continue to " + labels[next]}
                      {next && !busy && !action?.check && (
                        <ArrowRight size={14} aria-hidden="true" />
                      )}
                    </button>
                  )}
                </>
              )}
            </footer>
          </div>
        </div>
      )}
    </dialog>
  );
}
