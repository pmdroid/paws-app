import { MAX_MCP_SIGN_IN_QUERY } from "../workspace";

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const STYLE = `
body{font:15px/1.5 system-ui,sans-serif;margin:0;background:#f6f6f4;color:#1b1b1a}
main{max-width:520px;margin:48px auto;padding:28px;background:#fff;border:1px solid #e3e2de;border-radius:10px}
h1{font-size:20px;margin:0 0 12px}p{margin:8px 0}
label{display:block;margin:14px 0 4px;font-weight:600}
input[type=text],select{width:100%;box-sizing:border-box;padding:8px;border:1px solid #d1d0cb;border-radius:6px;font:inherit}
fieldset{border:1px solid #e3e2de;border-radius:6px;margin:14px 0;padding:8px 12px}
fieldset label{font-weight:400;margin:4px 0}
.actions{display:flex;gap:10px;margin-top:20px}
button{padding:8px 16px;border-radius:6px;border:1px solid #1b1b1a;background:#1b1b1a;color:#fff;font:inherit;cursor:pointer}
button.secondary{background:#fff;color:#1b1b1a}
.muted{color:#5f5e5a;font-size:13px}.error{color:#a3261b}
`;

export const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "x-frame-options": "DENY",
  "referrer-policy": "same-origin",
};

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;
}

export function htmlResponse(html: string, status = 200, formTarget?: string): Response {
  const headers = new Headers(PAGE_HEADERS);
  if (formTarget !== undefined)
    headers.set(
      "content-security-policy",
      PAGE_HEADERS["content-security-policy"].replace(
        "form-action 'self'",
        `form-action 'self' ${formTarget}`,
      ),
    );
  return new Response(html, { status, headers });
}

export function messagePage(title: string, message: string, status = 400): Response {
  return htmlResponse(
    page(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`),
    status,
  );
}

export function signInPage(signInPath: string, query: string): Response {
  const resume = query && query.length <= MAX_MCP_SIGN_IN_QUERY;
  const link = resume ? `${signInPath}?mcp=${encodeURIComponent(query)}` : signInPath;
  const next = resume
    ? "Sign in to review the app’s request."
    : "Sign in to Paws in this browser, then start the connection again from the app.";
  return htmlResponse(
    page(
      "Sign in to Paws",
      `<h1>Sign in to Paws first</h1><p>An app is asking to read your Paws work. ${next}</p><p><a href="${escapeHtml(link)}">Sign in to Paws</a></p>`,
    ),
    401,
  );
}

export interface ConsentPageInput {
  clientName: string;
  pluginLabel: string;
  clientHost: string;
  redirectUri: string;
  repositories: readonly string[];
  write?: boolean;
  control?: boolean;
  hidden: Record<string, string>;
  csrfToken: string;
  error?: string;
}

export function consentPage(input: ConsentPageInput): Response {
  const redirect = new URL(input.redirectUri);
  const hidden = Object.entries(input.hidden)
    .map(
      ([name, value]) =>
        `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`,
    )
    .join("");
  const repositories =
    input.repositories.length === 0
      ? `<p class="muted">You can't see any repositories yet, so the app will see no work until you can.</p>`
      : input.repositories
          .map(
            (name) =>
              `<label><input type="checkbox" name="repository" value="${escapeHtml(name)}"> ${escapeHtml(name)}</label>`,
          )
          .join("");
  const write = input.write === true;
  const startRepositories = input.repositories
    .map(
      (name) =>
        `<label><input type="checkbox" name="start_repository" value="${escapeHtml(name)}"> ${escapeHtml(name)}</label>`,
    )
    .join("");
  const writeChoice = write
    ? `<fieldset><legend>Adding work</legend>
<label><input type="checkbox" name="write" value="allow"> Let it add work and ask to start work. Starts still wait for your approval unless you approve a repository in advance below.</label>
${startRepositories === "" ? "" : `<p class="muted">Approve starts in advance in these repositories:</p>${startRepositories}`}
</fieldset>`
    : "";
  const control = input.control === true;
  const controlChoice = control
    ? `<fieldset><legend>Pause, resume and stop</legend>
<p>The app also asks to pause, resume and stop work you started. It can't do this from a read-only connection.</p>
<label><input type="checkbox" name="control" value="allow"> Also let it ask to pause, resume and stop work I started</label>
<p class="muted">Each request waits for your approval in Paws unless you pre-approve that action for a repository. Stopping ends the work for good and may close its pull request.</p>
</fieldset>`
    : "";
  const body = `
<h1>Let ${escapeHtml(input.clientName)} ${write ? "use" : "read"} your Paws work?</h1>
<p>The app at <strong>${escapeHtml(input.clientHost)}</strong> wants to connect through the <strong>${escapeHtml(input.pluginLabel)}</strong> plugin and read the state of the work you can see in Paws: queued and running work, waits, attempts, checks and capacity. ${
    write && control
      ? "It also asks to add work and to start it, and to pause, resume and stop work you started. It can't answer or change anything else."
      : write
        ? "It also asks to add work and to start it. It can't stop, answer or change anything else."
        : control
          ? "Reading alone can't change anything."
          : "It can't start, stop, answer or change anything."
  }</p>
<p class="muted">After you allow it, your browser returns to ${escapeHtml(redirect.host)}. You can disconnect it any time in Paws under Settings › Connections › MCP connections.</p>
${input.error ? `<p class="error">${escapeHtml(input.error)}</p>` : ""}
<form method="post" action="/oauth/authorize">
${hidden}
<input type="hidden" name="csrf" value="${escapeHtml(input.csrfToken)}">
<label for="label">Name for this connection</label>
<input type="text" id="label" name="label" maxlength="80" value="${escapeHtml(input.clientName)}">
<label for="days">Ends after</label>
<select id="days" name="days"><option value="7">7 days</option><option value="30" selected>30 days</option><option value="90">90 days</option></select>
<fieldset><legend>Repositories</legend>
<label><input type="radio" name="access" value="all" checked> Every repository I can see, now and later</label>
<label><input type="radio" name="access" value="selected"> Only the ones I pick</label>
${repositories}
</fieldset>
${writeChoice}
${controlChoice}
<div class="actions"><button type="submit" name="decision" value="allow">${write ? "Allow" : "Allow reading"}</button><button type="submit" name="decision" value="deny" class="secondary">Don't allow</button></div>
</form>`;
  // Why: Chrome applies form-action to the redirect that answers the form, which returns to the app.
  return htmlResponse(page("Connect an app to Paws", body), 200, redirect.origin);
}
