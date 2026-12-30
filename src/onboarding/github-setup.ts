import { validateGitHubAppFields, type GitHubAppFields } from "../config";
import { createBodyReader } from "../webhook-body";

const readForm = createBodyReader({ slots: 4 });
const policy =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://github.com";
const escape = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

type HostNames = Readonly<{ label: string; app?: string }>;
/* Why: A new Paws shows this page before any plugin is installed. */
const NOT_INSTALLED: HostNames = { label: "GitHub", app: "GitHub App" };

export function githubSetupPage(
  origin: string,
  token: string,
  names: HostNames = NOT_INSTALLED,
  error?: string,
): Response {
  const host = escape(origin);
  const label = escape(names.label);
  const app = escape(names.app ?? `${names.label} app`);
  const body = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Set up ${label} · Paws</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#f7f8f9;color:#202326;font:15px/1.5 system-ui,sans-serif}
main{max-width:640px;margin:auto;padding:32px 20px 56px}
h1{font-size:26px;letter-spacing:-.03em;line-height:1.2;margin:8px 0}
p{margin:8px 0 20px;color:#4e5865}
form,details{background:white;border:1px solid #dadee3;border-radius:12px;padding:18px 22px;margin-top:16px}
summary{cursor:pointer;font-weight:600}
code{display:block;overflow-wrap:anywhere;font-size:13px;margin:4px 0}
label{display:block;font-weight:600;margin-bottom:14px}
input,button{width:100%;border:1px solid #b6bfc9;font:inherit;padding:9px 12px;border-radius:7px;margin-top:5px}
button{background:#202326;color:white;cursor:pointer;font-weight:600}
[role=alert]{color:#a23420}
</style></head><body><main>
<strong>Paws</strong>
<h1>Set up your ${app}</h1>
<p>Enter the credentials from your ${app}, then sign in with the ${label} account that should be the first Paws admin.</p>
<details><summary>URLs to register in ${label}</summary>
<p>Callback URLs</p>
<code>${host}/auth/github/callback</code>
<code>${host}/auth/github-app/callback</code>
<code>${host}/auth/github-attribution/callback</code>
<p>Webhook URL</p><code>${host}/webhooks/github</code>
</details>
<form action="/setup" method="post" enctype="multipart/form-data" autocomplete="off">
${error ? `<p role="alert">${escape(error)}</p>` : ""}
<input type="hidden" name="token" value="${escape(token)}">
<label>App ID<input name="appId" inputmode="numeric" pattern="[1-9][0-9]{0,19}" required></label>
<label>Client ID<input name="clientId" spellcheck="false" required></label>
<label>Client secret<input name="clientSecret" type="password" required></label>
<label>Webhook secret<input name="webhookSecret" type="password" required></label>
<label>Private key (PEM)<input type="file" accept=".pem" name="privateKeyPem" required></label>
<button>Sign in with ${label}</button>
</form></main></body></html>`;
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
