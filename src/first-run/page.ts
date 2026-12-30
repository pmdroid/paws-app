import { SETUP_PROVIDERS } from "../plugins";
import { readFileSync } from "node:fs";
import { assetPath } from "../assets";

const assets = "src/dashboard/dist/assets/";
export function bootstrapAsset(path: string) {
  const name = path.slice("/bootstrap/assets/".length);
  if (name === "start.js")
    return new Response(Bun.file(assetPath("src/first-run/client.js")), {
      headers: { "content-type": "text/javascript; charset=utf-8" },
    });
  if (name === "theme.css") {
    const html = readFileSync(assetPath("src/dashboard/dist/index.html"), "utf8");
    const file = html.match(/href="assets\/(app-[a-f0-9]+\.css)"/)?.[1];
    if (file) return new Response(Bun.file(assetPath(assets + file)));
  }
  if (["onboarding.svg", "inter.woff2", "geist-mono.woff2"].includes(name))
    return new Response(Bun.file(assetPath(assets + name)));
  return new Response("Unavailable", { status: 404 });
}

export function bootstrapPage() {
  return new Response(
    `<!doctype html><html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Set up Paws</title><link rel="stylesheet" href="/bootstrap/assets/theme.css">
<style>
body{background:var(--g2)}
[hidden]{display:none!important}
.guide-panel>[role=alert]:empty{display:none}
.guide-top>span{display:flex;align-items:center;gap:9px}
.guide-top>span svg{color:var(--accent-fg)}
.tabs{background:var(--g2);padding:3px;border-radius:8px;display:flex;gap:3px;margin:4px 0 14px}
.tabs button{flex:1;padding:6px 4px;border-radius:7px;font-size:14px;color:var(--g7);font-weight:540}
.tabs [aria-pressed=true]{background:var(--g0);color:var(--g9);box-shadow:0 1px 4px #17172218}
.tabs button:disabled{opacity:.5}
.guide-row>svg{margin-right:2px}
.guide-row>.badge{color:var(--ok-text);font-size:13px}
.guide-row>.badge:before{content:'✓ ';font-weight:600}
#address{border:1px solid var(--g4);padding:10px 12px;border-radius:7px;width:100%;margin:5px 0}
#team label{font-size:14px;font-weight:600}
.guide-note{align-items:flex-start;background:var(--tint);padding:12px;border-radius:8px;margin-top:16px}
.guide-note svg{flex:none}
#workflow .guide-note{background:none;padding:0;margin-top:24px;align-items:center;gap:9px}
#pause{padding:6px}
.guide-primary{box-shadow:inset 0 1px #ffffff24,0 1px 3px #0001}
.guide-panel details{font-size:14px;padding:14px 0 0}
.guide-panel summary{cursor:pointer;color:var(--accent-fg)}
.guide-panel details p,#team p{font-size:13px;color:var(--g7);margin:8px 0 14px}
</style></head><body>
<dialog class="paws-guide" aria-labelledby="title">
<div class="guide-rail"><div class="guide-brand"><b>P</b>Set up Paws</div><nav aria-label="Setup steps"></nav></div>
<div class="guide-panel"><div class="guide-top"><span id="counter"></span><button aria-label="Pause setup" class="guide-quiet" id="pause"><svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M6 6l12 12M18 6 6 18"/></svg></button></div>
<div class="guide-content"><h1 id="title" tabindex="-1">Opening setup…</h1><p class="guide-intro"></p>
<section id="workflow" hidden>
<div class="guide-choices">
<button class="guide-choice" data-preset="local"><span class="guide-symbol local"><svg aria-hidden="true" width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4M6 8l2 2-2 2m5 0h4"/></svg></span><span><strong>Local</strong><small>Use Paws on this computer without a tracker.</small></span><i></i></button>
<button class="guide-choice" data-preset="tracker"><span class="guide-symbol tracker"><svg aria-hidden="true" width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><g fill="currentColor" stroke="none"><path d="M2.1 11.5 12.5 21.9A10 10 0 0 1 2.1 11.5Zm.24-2.23 12.39 12.39a10 10 0 0 0 1.8-.71L3.05 7.47a10 10 0 0 0-.71 1.8Zm1.59-3.18 13.98 13.98a10 10 0 0 0 1.38-1.16L5.09 4.71a10 10 0 0 0-1.16 1.38Zm2.5-2.5 13.98 13.98A10.06 10.06 0 0 0 6.43 3.59Z"/></g></svg></span><span><strong>${SETUP_PROVIDERS.tracker.label}</strong><small>Delegate issues to Paws from ${SETUP_PROVIDERS.tracker.label}.</small></span><i></i></button>
<button class="guide-choice" data-preset="host"><span class="guide-symbol host"><svg aria-hidden="true" width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path fill="currentColor" stroke="none" d="M12 .8a11.5 11.5 0 0 0-3.64 22.41c.58.11.79-.25.79-.56v-2.18c-3.21.7-3.89-1.36-3.89-1.36-.52-1.34-1.29-1.7-1.29-1.7-1.04-.71.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.76 2.7 1.25 3.36.95.1-.75.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.29 1.19-3.1-.12-.29-.52-1.46.12-3.05 0 0 .96-.31 3.16 1.18a11.2 11.2 0 0 1 5.76 0c2.19-1.49 3.15-1.18 3.15-1.18.65 1.59.24 2.76.12 3.05.74.81 1.19 1.84 1.19 3.1 0 4.43-2.69 5.4-5.26 5.68.41.36.78 1.06.78 2.14v3.21c0 .31.21.68.8.56A11.5 11.5 0 0 0 12 .8Z"/></svg></span><span><strong>GitHub</strong><small>Work on GitHub repositories and pull requests.</small></span><i></i></button>
</div><p class="guide-note"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3v5m6-5v5M6 8h12v3a6 6 0 1 1-12 0Zm6 9v4"/></svg><span></span></p></section>
<section id="workspace" hidden>
<div class="tabs"><button data-mode="local">Just me</button><button data-mode="team">My team</button></div>
<div id="personal"><div class="guide-row"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 1 1 8 0v3m-4 5v2"/></svg><div><strong>Private dashboard</strong><small class="address"></small></div><span class="badge">Local only</span></div>
<div class="guide-row"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="7" rx="1"/><rect x="3" y="14" width="18" height="7" rx="1"/><path d="M7 6.5h1M7 17.5h1"/></svg><div><strong>Database</strong><small>PGlite on this computer</small></div><span class="badge">Ready</span></div>
<p class="guide-note"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-9v.3"/></svg><span id="hint"></span></p></div>
<div id="team"><p>The first GitHub sign-in creates the admin. Only invited accounts can join.</p>
<label>Public dashboard URL<input type="url" autocomplete="off" id="address" placeholder="https://paws.example.com"></label>
<div class="guide-row"><strong>HTTPS termination</strong><span>Existing reverse proxy</span></div>
<p>The proxy must preserve the Host header and forward to <span class="address"></span>. Paws will check the connection before activating sign-in.</p></div>
<details><summary>Advanced network settings</summary><p>The browser uses the dashboard origin for API requests. Configure runner access and optional webhook delivery after creating the workspace.</p></details>
<p class="guide-note"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 1 1 8 0v3m-4 5v2"/></svg><span id="warning"></span></p>
</section></div>
<p role="alert"></p><footer><button class="guide-quiet" id="back" hidden>Back</button><button class="guide-primary" id="next" hidden>Continue</button></footer>
</div></dialog>
<script src="/bootstrap/assets/start.js"></script></body></html>`,
    {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy":
          "default-src 'none'; script-src 'self'; connect-src 'self' https:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
        "referrer-policy": "no-referrer",
        "cache-control": "no-store",
      },
    },
  );
}
