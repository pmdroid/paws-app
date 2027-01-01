# A public address for webhooks

GitHub, Linear, Jira and Sentry send webhooks to an address on the internet. Paws builds that address from `PAWS_WEBHOOK_URL`, or from `PAWS_PUBLIC_URL` when that is unset, and shows it with a **Copy** button under **Links and addresses** on each plugin's page in **Workspace › Plugins**.

Your dashboard doesn't have to be public for this. Set `PAWS_WEBHOOK_PORT`, a port that takes only signed webhooks, and point a Cloudflare Tunnel or a Tailscale Funnel at it, as [Let only the webhooks in](#let-only-the-webhooks-in) shows.

| Setting             | What it is                                                                                                                              |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `PAWS_WEBHOOK_URL`  | The public `https:` origin, without a path, that services send webhooks to. It turns the webhook routes on.                             |
| `PAWS_WEBHOOK_PORT` | A second port on `127.0.0.1` that takes only signed webhooks. Optional, but required in a Paws without sign-in. Point the tunnel at it. |
| `PAWS_PUBLIC_URL`   | The dashboard's own public address. Webhook addresses use it when `PAWS_WEBHOOK_URL` is unset, except in a Paws without sign-in.        |

A Paws without sign-in never takes webhooks on its dashboard's port, because whoever reaches that port is its owner. Point `PAWS_WEBHOOK_URL` at `PAWS_WEBHOOK_PORT` there, as [Let webhooks in](standalone.md#let-webhooks-in) shows.

## Configure delivery in Set up Paws

On a single host, open **Webhooks** in the GitHub or Linear setup flow. The dashboard and runner keep their private addresses. Deployment settings take precedence and appear read-only.

1. Choose **Tailscale Funnel** and **Check Funnel**, or select **Existing HTTPS** and enter the public origin. Checking Funnel reads this host's network status without changing routes.
2. Choose the receivers you need, confirm the destination and save. Restart Paws. If the listener fails to start, use the same private dashboard to fix the settings.
3. For Funnel, check again once the listener is ready. The host operator must confirm the policy and run the displayed command. For an existing HTTPS tunnel, forward it to `http://127.0.0.1:8790`. Leave unrelated routes alone.
4. Copy the receiver URLs into the integrations. Use **Check deliveries** after a provider sends a signed event. Paws verifies each receiver separately. You can finish setup while you wait. Enable GitHub Issues later on each project.

To remove access, select **Paws dashboard only** for GitHub, then **Off**, or **Polling** for Linear. Confirm **Disable delivery**. The listener immediately refuses requests. Remove its public mapping on the host before restarting Paws. Setup never creates or deletes a tunnel for you.

## The paths

Every delivery is a signed `POST`, and Paws refuses one without a valid signature.

| Path                                     | From                                                                                                                                                                            |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/webhooks/github`                       | The GitHub App                                                                                                                                                                  |
| `/webhooks/issues/<instance>`            | Linear, Jira and GitHub Issues. The plugin's page shows the whole address.                                                                                                      |
| `/webhooks/linear`                       | The shared Linear app of a Paws with sign-in ([agent sessions](linear-agent-sessions.md)), on the dashboard's port only. On `PAWS_WEBHOOK_PORT`, use `/webhooks/issues/linear`. |
| `/webhooks/events/<workspace-id>/<name>` | Plugins that take signed messages, such as Sentry                                                                                                                               |

## Let only the webhooks in

`PAWS_WEBHOOK_PORT` listens on `127.0.0.1` and answers only the paths above. It refuses every delivery without a valid signature and answers `404` to everything else, so a tunnel can point straight at it.

1. Add two lines to your Paws settings, such as `~/paws.env`, and restart Paws:

   ```sh
   PAWS_WEBHOOK_PORT=8790
   PAWS_WEBHOOK_URL=https://<public-hostname>
   ```

2. Make that port public with one of these, and use its address as `PAWS_WEBHOOK_URL`:

   - **Tailscale Funnel:** `tailscale funnel --bg 8790`. The address is `https://<full-magicdns-name>`. If the Funnel uses public port `8443` or `10000`, add it to the address.
   - **Cloudflare Tunnel:** a tunnel with a public hostname whose service is `http://127.0.0.1:8790`. The address is `https://<hostname>`.

3. Copy each **Webhook URL** from the plugin pages into GitHub, Linear or Jira.

Point the tunnel at `PAWS_WEBHOOK_PORT`, never at the dashboard's port.
