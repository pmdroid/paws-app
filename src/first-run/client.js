const element = (selector) => document.querySelector(selector);
const page = element("dialog");
const next = element("#next");
const back = element("#back");
const warning = element("[role=alert]");
const pause = element("#pause");
const label = {
  local: "Local",
  tracker: document.querySelector('[data-preset="tracker"] strong').textContent,
  host: "GitHub",
};
let state,
  preset = "local",
  access = "local",
  workspace = false,
  paused = false;
const capability = location.hash.slice(1);
history.replaceState(null, "", "/bootstrap");
document.documentElement.classList.toggle(
  "dark",
  matchMedia("(prefers-color-scheme: dark)").matches,
);
page.showModal();

async function request(path, body) {
  const response = await fetch(
    "/bootstrap/" + path,
    body
      ? {
          method: "POST",
          headers: { "content-type": "application/json", "x-paws-csrf": state?.csrf ?? "" },
          body: JSON.stringify(body),
        }
      : {},
  );
  const value = await response.json();
  if (!response.ok) throw new Error(value.error);
  return value;
}

function draw() {
  const team = access === "team";
  const steps = [
    "Workflow",
    "Workspace",
    ...(preset === "local" ? [] : ["Webhooks"]),
    ...(preset === "host" || team ? ["GitHub"] : []),
    ...(preset === "tracker" ? [label.tracker] : []),
    "Agents & runner",
    "Review",
  ];
  const current = workspace ? 1 : 0;
  const nav = element("nav");
  nav.replaceChildren();
  steps.forEach((step, i) => {
    const button = document.createElement("button");
    button.className = "guide-step";
    button.disabled = paused || i >= current;
    if (i === current) button.setAttribute("aria-current", "step");
    const marker = document.createElement("i");
    marker.textContent = i < current ? "✓" : String(i + 1);
    button.append(marker, step);
    button.onclick = () => back.click();
    nav.append(button);
  });
  element("#counter").textContent =
    (workspace ? label[preset] + " · " : "") + "Step " + (current + 1) + " of " + steps.length;
  if (workspace) {
    const icon = element('[data-preset="' + preset + '"] svg').cloneNode(true);
    icon.setAttribute("width", "16");
    icon.setAttribute("height", "16");
    element("#counter").prepend(icon);
  }
  const title = element("#title");
  title.textContent = paused
    ? "Setup paused"
    : workspace
      ? "Who will use Paws?"
      : "Where will work start?";
  element(".guide-intro").textContent = paused
    ? "Resume in this tab before the private session expires."
    : workspace
      ? preset === "local"
        ? "This workspace has one owner and stays private."
        : "Choose who can open the dashboard before creating the workspace."
      : "Choose how to configure Paws. Add projects after setup.";
  element("#workflow").hidden = paused || workspace;
  element("#workspace").hidden = paused || !workspace;
  back.hidden = paused;
  back.textContent = workspace ? "Back" : "Set up later";
  next.hidden = false;
  next.textContent = paused
    ? "Resume setup"
    : workspace
      ? team
        ? "Verify and continue"
        : "Create workspace"
      : "Continue";
  for (const choice of document.querySelectorAll("[data-preset]")) {
    choice.hidden = !state.modes.includes("local") && choice.dataset.preset === "local";
    choice.setAttribute("aria-pressed", choice.dataset.preset === preset);
  }
  element("#workflow .guide-note span").textContent = {
    local: "No issue tracker or code host required",
    tracker: label.tracker + " plugin · polls for new issues by default",
    host: "GitHub plugin · GitHub Issues is optional",
  }[preset];
  element(".tabs").hidden = preset === "local";
  for (const mode of document.querySelectorAll("[data-mode]")) {
    mode.disabled = !state.modes.includes(mode.dataset.mode);
    mode.setAttribute("aria-pressed", mode.dataset.mode === access);
  }
  element("#team").hidden = !team;
  element("#personal").hidden = team;
  for (const field of document.querySelectorAll(".address"))
    field.textContent = "http://127.0.0.1:" + state.port;
  element("#hint").textContent = {
    local:
      "Paws runs as your user and only works on folders you choose. No GitHub or " +
      label.tracker +
      " account required.",
    tracker: "Paws can poll " + label.tracker + " without a GitHub account or public address.",
    host: "Connect a GitHub App without opening your dashboard to the internet. Only your linked account can trigger work.",
  }[preset];
  element("#warning").textContent = team
    ? "This database will always require sign-in."
    : "Sharing later requires a new workspace.";
  warning.textContent = "";
  title.focus();
}
function choose(value) {
  preset = value;
  access = state.modes.length === 1 ? state.modes[0] : preset === "host" ? "team" : "local";
  draw();
}
for (const button of document.querySelectorAll("[data-preset]"))
  button.onclick = () => choose(button.dataset.preset);
for (const button of document.querySelectorAll("[data-mode]"))
  button.onclick = () => {
    access = button.dataset.mode;
    draw();
  };
pause.onclick = () => {
  if (state && !next.disabled) {
    paused = true;
    draw();
  }
};
page.oncancel = (event) => {
  event.preventDefault();
  pause.click();
};
back.onclick = () => {
  if (!workspace) return pause.click();
  workspace = false;
  draw();
};
async function handoff(operationId) {
  for (let i = 0; i < 180; i++) {
    const result = await request("operations/" + operationId);
    if (result.phase === "applied") {
      location.replace(result.destination);
      return;
    }
    if (result.phase === "failed") break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("Paws could not start. Check the service and run paws setup-link.");
}
next.onclick = async () => {
  if (paused) {
    paused = false;
    draw();
    return;
  }
  if (!workspace) {
    workspace = true;
    draw();
    return;
  }
  warning.textContent = "";
  const buttons = page.querySelectorAll("button:not(:disabled)");
  for (const button of buttons) button.disabled = true;
  next.textContent = "Checking…";
  try {
    const settings = { preset, access };
    if (access === "team") settings.origin = element("#address").value.trim();
    const checked = await request("validate", { settings, expectedRevision: state.revision });
    state.revision = checked.revision;
    const confirmation = { expectedRevision: state.revision, operationId: checked.operationId };
    if (access === "team") {
      const response = await fetch(checked.settings.origin + "/.well-known/paws-setup", {
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error("Check the HTTPS proxy and try again.");
      confirmation.proof = await response.text();
    }
    await request("apply", confirmation);
    next.textContent = "Starting…";
    await handoff(checked.operationId);
  } catch (error) {
    for (const button of buttons) button.disabled = false;
    draw();
    warning.textContent =
      error instanceof TypeError ? "Check the HTTPS proxy and try again." : error.message;
  }
};
async function start() {
  if (capability) await request("exchange", { capability });
  state = await request("status");
  if (state.phase === "starting" || state.phase === "applied") return handoff(state.operationId);
  if (state.settings) {
    preset = state.settings.preset;
    access = state.settings.access;
    workspace = true;
    element("#address").value = state.settings.origin ?? "";
    draw();
  } else choose(state.modes.includes("local") ? "local" : "host");
}
start().catch((error) => {
  element("#title").textContent = "Setup unavailable";
  warning.textContent = error.message + " Restart setup if your session has expired.";
});
