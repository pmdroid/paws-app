import { dashboardStylesheet } from "../assets";
import { registrationForHost } from "../dashboard-links";
import { validateGitHubAppFields, type GitHubAppFields } from "../config";
import { createBodyReader } from "../webhook-body";

const readForm = createBodyReader({ slots: 4 });
const policy =
  "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://github.com";
const escape = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

type HostNames = Readonly<{ label: string; app?: string }>;
/* Why: A new Paws shows this page before any plugin is installed. */
const NOT_INSTALLED: HostNames = { label: "GitHub", app: "GitHub App" };

function frame(member: boolean, title: string, content: string, footer: string) {
  const css = dashboardStylesheet();
  const steps = member
    ? ["Workspace", "Connections", "Review"]
    : ["Workflow", "Workspace", "Team sign-in"];
  const active = member ? 0 : 2;
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · Paws</title>${css ? `<link rel="stylesheet" href="/dashboard/assets/${css}">` : ""}</head>
<body class="guide-standalone"><main><dialog open class="paws-guide" aria-labelledby="guide-title">
<div class="guide-rail"><div class="guide-brand"><b>P</b>${member ? "Join Paws" : "Set up Paws"}</div>
<nav aria-label="Setup steps">${steps.map((label, i) => `<button disabled class="guide-step" ${i === active ? 'aria-current="step"' : ""}><i>${i < active ? "✓" : i + 1}</i>${label}</button>`).join("")}</nav></div>
<div class="guide-panel"><div class="guide-top">${member ? "Member · Step 1 of 3" : "Workspace · Team sign-in"}</div>
<div class="guide-content"><h1 id="guide-title">${title}</h1>${content}</div>
<footer>${footer}</footer></div></dialog></main></body></html>`;
}
export function invitationRefused(login: string) {
  return new Response(
    frame(
      true,
      "This account has no invitation",
      `
 <p class="guide-intro">Sign in with the GitHub account your admin invited.</p>
 <div class="guide-row"><div><strong>GitHub account</strong><small>@${escape(login)}</small></div></div>
 <p class="guide-notice warning">${escape(login)} has not been invited to this Paws workspace. Ask a workspace admin to invite your GitHub account.</p>`,
      '<a class="guide-primary" href="/auth/github">Use the invited account</a>',
    ),
    {
      status: 403,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": policy,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      },
    },
  );
}

export function githubSetupPage(
  origin: string,
  token: string,
  names: HostNames = NOT_INSTALLED,
  error?: string,
): Response {
  const host = escape(origin);
  const label = escape(names.label);
  const app = escape(names.app ?? `${names.label} app`);
  const registration = registrationForHost(
    "https://github.com",
    origin,
    {
      webhookUrl: null,
      events: [],
      permissions: { contents: "write", pull_requests: "write", checks: "write", issues: "write" },
    },
    false,
  )!;
  const body = frame(
    false,
    `Set up your ${app}`,
    `
<p class="guide-intro">Enter the credentials from your ${app}, then sign in with the ${label} account that should be the first Paws admin.</p>
<div class="setup-plugin">
<a class="guide-quiet" href="${escape(registration.url)}" target="_blank" rel="noreferrer">Register ${app} ↗</a>
<details><summary>Callback URLs and permissions</summary>
<code>${host}/auth/github/callback</code>
<code>${host}/auth/github-app/callback</code>
<code>${host}/auth/github-attribution/callback</code>
<p>Read and write contents, pull requests, checks and issues. Read statuses, merge queues and actions. Leave webhooks off until you have a separate public listener.</p>
</details>
<form id="setup-plugin-form" action="/setup" method="post" enctype="multipart/form-data" autocomplete="off">
${error ? `<p role="alert">${escape(error)}</p>` : ""}
<input type="hidden" name="token" value="${escape(token)}">
<div class="setup-plugin-grid">
<label>App ID<input name="appId" inputmode="numeric" pattern="[1-9][0-9]{0,19}" required></label>
<label>Client ID<input name="clientId" spellcheck="false" required></label>
<label>Client secret<input name="clientSecret" type="password" required></label>
<label>Webhook secret<input name="webhookSecret" type="password" required></label>
</div>
<label>Private key (PEM)<input type="file" accept=".pem" name="privateKeyPem" required></label>
</form></div>`,
    `<button form="setup-plugin-form" class="guide-primary">Sign in with ${label}</button>`,
  );
  return new Response(body, {
    status: error ? 400 : 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": policy,
      "cache-control": "no-store",
      "referrer-policy": "strict-origin",
      "x-content-type-options": "nosniff",
    },
  });
}

export async function githubSetupForm(request: Request): Promise<URLSearchParams | Response> {
  const contentType = request.headers.get("content-type") ?? "";
  const type = contentType.split(";")[0]?.trim();
  if (type !== "multipart/form-data" && type !== "application/x-www-form-urlencoded")
    return new Response("Expected a form.", { status: 415 });
  const body = await readForm(request, 16 * 1024);
  if (body instanceof Response)
    return new Response("Could not read the setup form.", { status: body.status });
  if (type !== "multipart/form-data") return new URLSearchParams(body.toString());
  const invalid = () => new Response("Choose a non-empty .pem file up to 8 KB.", { status: 400 });
  try {
    const entries = await new Response(new Uint8Array(body), {
      headers: { "content-type": contentType },
    }).formData();
    const fields = new URLSearchParams();
    for (const [name, value] of entries) {
      if (name === "privateKeyPem") {
        if (
          typeof value === "string" ||
          !value.size ||
          value.size > 8192 ||
          !/\.pem$/i.test(value.name)
        )
          return invalid();
        fields.append(name, await value.text());
      } else if (typeof value === "string") fields.append(name, value);
      else return invalid();
    }
    return fields;
  } catch {
    return invalid();
  }
}

export function githubSetupFields(form: URLSearchParams): GitHubAppFields {
  form.delete("token");
  if (form.size !== 5) throw new Error("Enter all five GitHub App fields.");
  return validateGitHubAppFields(Object.fromEntries(form));
}
