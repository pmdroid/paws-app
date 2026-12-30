import type { AgentSignInView } from "../agents";
import { esc, httpsHref } from "./format";
import { settingsStatus } from "./settings-markup";
import { optionRow, settingsRow } from "./ui/design-markup";

export function secretForm(
  field: { id: string; name: string; placeholder: string; save: string },
  attribute: string,
  busy: string,
): string {
  return `<form class="acct-form" ${attribute}><input id="${field.id}" type="password" name="${field.name}" required maxlength="512" autocomplete="off" spellcheck="false" aria-describedby="${field.id}-hint" placeholder="${field.placeholder}"><button class="btn compact primary" type="submit"${busy}>${field.save}</button></form>`;
}

export type OpenBrowser = {
  /* Why: Null until an admin accepted the notice and the plugin made the address. */
  url: string | null;
  accepted: boolean;
  admin: boolean;
};

function browserControls(
  method: AgentSignInView,
  { url, accepted, admin }: OpenBrowser,
  field: string,
  busy: string,
): string {
  const { notice: terms } = method;
  const termsHref = terms && httpsHref(terms.url);
  const signInHref = url && httpsHref(url);
  const notice = terms
    ? `<p class="ds-hint" data-sign-in-notice>${esc(terms.text)} ${termsHref ? `<a href="${esc(termsHref)}" target="_blank" rel="noopener noreferrer">${esc(termsHref)}</a>` : esc(terms.url)}</p>`
    : "";
  const cancel = `<button class="btn compact" type="button" data-account-action="browser-cancel">Cancel</button>`;
  if (terms && !accepted) {
    const accept = admin
      ? `<button class="btn compact primary" type="button" data-account-action="browser-accept"${busy}>I accept for this account</button>`
      : "";
    const wait = admin
      ? ""
      : `<p class="ds-hint" data-sign-in-admin>An admin must accept these terms first.</p>`;
    return `${notice}${wait}<div class="acct-buttons">${accept}${cancel}</div>`;
  }
  const link = signInHref
    ? `<a class="btn compact primary" href="${esc(signInHref)}" target="_blank" rel="noopener noreferrer" data-sign-in-link>Open the sign-in page</a>`
    : "";
  return `${notice}${link}<form class="acct-form" data-sign-in-address><p class="ds-hint" id="${esc(field)}-address">Paste the address your browser shows after signing in (it starts with http://127.0.0.1).</p><input id="${esc(field)}" name="address" required maxlength="4096" autocomplete="off" spellcheck="false" aria-describedby="${esc(field)}-address" placeholder="http://127.0.0.1…"><button class="btn compact primary" type="submit"${busy}>Finish sign-in</button>${cancel}</form>`;
}

/* Invariant: Paws draws every option the same way. What it says about one comes from the agent's plugin. */
export function signInOption(
  agent: { id: string; label: string },
  method: AgentSignInView,
  state: { busy: boolean; personal?: boolean; signedIn?: boolean; browser?: OpenBrowser | null },
): string {
  const busy = state.busy ? " disabled" : "";
  const field = `sign-in-${agent.id}-${method.id}`;
  const text = state.signedIn ? "Sign in again" : "Sign in";
  let controls = `<button class="btn compact${state.signedIn ? "" : " primary"}" type="button" data-account-action="${method.kind === "browser" ? "browser" : "sign-in"}" aria-label="${text} to ${esc(agent.label)} with ${esc(method.label)}"${busy}>${text}</button>`;
  let controlId: string | undefined;
  if (method.kind === "token") {
    controlId = field;
    const save = state.signedIn ? "Replace token" : "Save token";
    controls = secretForm(
      { id: esc(field), name: "token", placeholder: "Token", save },
      "data-account-token",
      busy,
    );
  } else if (method.kind === "browser" && state.browser) {
    if (!method.notice || state.browser.accepted) controlId = field;
    controls = browserControls(method, state.browser, field, busy);
  }
  if (method.kind === "token" && state.personal && !state.signedIn) {
    const href = httpsHref(method.link.url);
    const help = href
      ? ` <a href="${esc(href)}" target="_blank" rel="noopener noreferrer" data-option-link>${esc(method.link.label)}</a>`
      : "";
    const identity = settingsRow({ label: "Sign in with" }, esc(method.label));
    const editor = `<details id="${esc(field)}-edit" class="personal-token"><summary><span>Add</span><span>Cancel</span></summary>${controls}</details>`;
    const token = settingsRow(
      { label: "Setup token", controlId: field, hint: method.label },
      `${settingsStatus("off", "Not set")}${editor}`,
    );
    return `<div data-sign-in-option="${esc(method.id)}"><p class="acct-method-note">${esc(method.description)}${help}</p>${identity}${token}</div>`;
  }
  return `<div data-sign-in-option="${esc(method.id)}"${method.kind === "browser" && state.browser ? " data-browser-sign-in" : ""}>${optionRow(method, controls, { controlId })}</div>`;
}
