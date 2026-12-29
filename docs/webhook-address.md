# A public address for webhooks

GitHub, Linear, Jira and Sentry send webhooks to an address on the internet. Paws builds that address from `PAWS_WEBHOOK_URL`, or from `PAWS_PUBLIC_URL` when that is unset, and shows it with a **Copy** button under **Links and addresses** on each plugin's page in **Workspace › Plugins**.

Your dashboard doesn't have to be public for this. Set `PAWS_WEBHOOK_URL` to an address that leads only to the webhook paths, such as a Cloudflare Tunnel or a Tailscale Funnel in front of the [example proxy](#let-only-the-webhooks-in).

| Setting             | What it is                                                                                                                              |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `PAWS_WEBHOOK_URL`  | The public `https:` origin, without a path, that services send webhooks to. It turns the webhook routes on.                             |
| `PAWS_WEBHOOK_PORT` | A second port on `127.0.0.1` that takes only signed webhooks. Optional, but required in a Paws without sign-in. Point the tunnel at it. |
| `PAWS_PUBLIC_URL`   | The dashboard's own public address. Webhook addresses use it when `PAWS_WEBHOOK_URL` is unset, except in a Paws without sign-in.        |

A Paws without sign-in never takes webhooks on its dashboard's port, because whoever reaches that port is its owner. Point `PAWS_WEBHOOK_URL` at `PAWS_WEBHOOK_PORT` there, as [Let webhooks in](standalone.md#let-webhooks-in) shows.

## The paths

Every delivery is a signed `POST`, and Paws refuses one without a valid signature.

| Path                                     | From                                                                                                                                                                            |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/webhooks/github`                       | The GitHub App                                                                                                                                                                  |
| `/webhooks/issues/<instance>`            | Linear, Jira and GitHub Issues. The plugin's page shows the whole address.                                                                                                      |
| `/webhooks/linear`                       | The shared Linear app of a Paws with sign-in ([agent sessions](linear-agent-sessions.md)), on the dashboard's port only. On `PAWS_WEBHOOK_PORT`, use `/webhooks/issues/linear`. |
| `/webhooks/events/<workspace-id>/<name>` | Event sources, such as Sentry                                                                                                                                                   |

## Let only the webhooks in

[`examples/webhook-proxy/Caddyfile`](../examples/webhook-proxy/Caddyfile) is a [Caddy](https://caddyserver.com) proxy on `127.0.0.1` that passes those paths to Paws and answers `404` to everything else. It drops `Authorization` and `Cookie` headers, limits a delivery to 1 MB and logs no headers.

1. Start Caddy with the address it passes to. That is the dashboard of a Paws with sign-in, or `PAWS_WEBHOOK_PORT` of one without:

   ```sh
   PAWS_UPSTREAM=http://127.0.0.1:8787 caddy run --config examples/webhook-proxy/Caddyfile
   ```

   `PAWS_PROXY_PORT` changes the proxy's port from `8789`, and `PAWS_PROXY_LOG` the file of its access log.

2. Make the proxy's port public with one of these:

   - **Tailscale Funnel:** `tailscale funnel --bg 8789`. The address is `https://<full-magicdns-name>`.
   - **Cloudflare Tunnel:** a tunnel with a public hostname whose service is `http://127.0.0.1:8789`. The address is `https://<hostname>`.

3. Set `PAWS_WEBHOOK_URL` to that address and restart Paws.
4. Copy each **Webhook URL** from the plugin pages into GitHub, Linear or Jira.

Point the tunnel at the proxy's port, never at the dashboard's.
