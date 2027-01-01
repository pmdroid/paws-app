# Workspace access

People sign in to Paws with GitHub. The first person to use the setup link becomes the first admin. After that, an admin invites each person by GitHub login and chooses their role in Paws. Connecting a tracker grants nobody access.

To use Paws on your own without a GitHub account, [open Paws on your own computer](#open-paws-on-your-own-computer).

## Start with a private setup link

On a **new Linux installation** you can opt into guided setup. For your own account, use this from a login session with a systemd user manager.

```sh
curl -fsSL https://get.paws.boo | sudo sh -s -- --setup
```

This starts `paws-personal.service` under your account. It uses `~/.paws` and can see the same checkouts as you. It runs while your systemd user manager runs. Back up that home before upgrades. For a team, use `--team-setup` instead. The team service uses the restricted `paws` account and `/var/lib/paws`. Set up your HTTPS reverse proxy first. Preserve the original Host and Origin headers and forward requests to `127.0.0.1:8787`. Paws checks that your browser can reach this listener through the proxy before it enables GitHub sign-in. Keep the personal dashboard off the proxy.

If you already have the standalone executable and a fresh home, run `paws setup` as the user who will run Paws. Keep the terminal open. After setup, start it with `paws` using the same home. The chosen access mode stays with this workspace.

Open the private link on the installing computer within 15 minutes. On a remote personal host, forward both ports with `ssh -L 8788:127.0.0.1:8788 -L 8787:127.0.0.1:8787 <server>`. For a team only forward 8788. Keep the link private. You can recover an unused link with `paws setup-link` as the owner or `sudo -u paws env PAWS_HOME=/var/lib/paws paws setup-link` for a team.

If you close the tab before choosing access, restart setup for a fresh link. Use `systemctl --user restart paws-personal.service` for a packaged personal installation or `sudo systemctl restart paws.service` for a team. After choosing access, return to the dashboard or use the team setup link to finish GitHub sign-in. Existing installations use their usual upgrade and sign-in process.

## Finish setup

Pick Local to start work in the dashboard, GitHub for repositories and pull requests, or Linear to delegate issues. Choose delivery before connecting each provider. Leave public delivery off for a private installation. [Webhook setup](webhook-address.md) covers the separate listener, Tailscale Funnel and verification.

Install the plugins you want. You can defer agent sign-in and runner preparation. Keep the tab open if Paws asks to restart. Finish opens **Projects**, even when the workspace has no repositories. Select **Add project** to inspect a folder or repository. Review any proposed policy changes before creating a setup branch or pull request.

Invited members sign in with the invited GitHub account. The member guide shows their workspace, personal connections and access. It can be resumed from Overview. A member can enter the workspace with no VM allowance or agent account.

## Settings of a person and of the workspace

**My costs** shows paid usage recorded against your work, including agent charges, runner time and VMs. Grouping by project still shows only your share. Reassigning an issue does not move past charges. **Workspace costs** lets admins compare members, see unused runner time and include the estimated value of subscription usage. Dates use UTC.

**Settings** has what counts only for you: **Account**, **Agent accounts**, **Connections** and **VM costs**. **VM costs** only shows: your own VMs, how many you have in use and can have at once, and what they cost this month. **Workspace** has what counts for everyone. Only admins can open it:

| Group    | Pages                                                                             |
| -------- | --------------------------------------------------------------------------------- |
| People   | Members, Agent accounts, Audit history                                            |
| Plugins  | Plugins, with [a page for each plugin](plugins.md#find-a-plugin-and-its-settings) |
| Work     | Agent instructions, Merging, Queue and limits, Item limits, Background helpers    |
| Machines | Virtual machines                                                                  |
| System   | Health, Storage, Alerts, Webhooks, Experimental                                   |

**Overview** opens first and links to all of them.

## Set up GitHub sign-in

[Create a GitHub App](github-app.md#create-the-app). Register `https://YOUR-PAWS-HOST/auth/github/callback` for sign-in. This works before you install the GitHub plugin for repository access.

Give Paws a valid TLS certificate and its matching private key. The key must be readable by the Paws process and have mode `0400` or `0600`.

```sh
PAWS_PUBLIC_DASHBOARD=1 \
PAWS_SIGN_IN=github \
PAWS_PUBLIC_URL=https://paws.example.com:8787 \
PAWS_HOST=0.0.0.0 \
PAWS_PORT=8787 \
PAWS_TLS_KEY_PATH=/etc/paws/tls.key \
PAWS_TLS_CERT_PATH=/etc/paws/tls.crt \
bun run paws
```

GitHub is the default for the public dashboard, so you can omit `PAWS_SIGN_IN=github`. Paws accepts only `github` and `local` for this setting.

When Paws says it is ready for the first admin, run `paws setup-link` on the server. Keep the link private. Open it, [enter the GitHub App credentials](github-app.md#configure-paws) in your browser and select **Sign in with GitHub**. Once Paws creates the workspace, the link stops working.

### Behind a proxy

When a proxy in front of Paws terminates HTTPS, such as a Render web service, set `PAWS_PUBLIC_TLS=proxy` and leave out `PAWS_TLS_KEY_PATH` and `PAWS_TLS_CERT_PATH`. `PAWS_PUBLIC_URL` stays the `https:` origin the browser sees. Paws loads no certificate and serves plain HTTP on `PAWS_HOST`:`PAWS_PORT`. It treats each request as arriving on that HTTPS origin and keys the sign-in limits on the last `X-Forwarded-For` entry, which the proxy appends, falling back to the socket peer when the header is missing. Proxy mode trusts that the proxy is the only route to `PAWS_PORT` and that the last `X-Forwarded-For` entry is the client; anything that reaches the port directly can choose its own address. Runners join and work through the same HTTPS origin, so the proxy must pass on `/v1/` and `/api/runner-enrollments` with the headers of each request and answer. A runner treats a 401, 403 or 404 without Paws' `x-paws-runner-answer` header as an outage of the proxy and tries again. To keep runners off the proxy, give them [a private enrollment address](runner-enrollment.md#a-private-enrollment-address).

## Invite people and manage access

An admin [invites a GitHub login](setup-without-an-issue-source.md#invites) as `member` or `admin`. The invited person opens the dashboard and selects **Sign in with GitHub**. Their first sign-in uses the invitation. Paws recognizes their account even if they change their GitHub login.

In **Workspace › Members**, an admin can filter active or revoked members, change roles, revoke access or restore it. Before revoking access, review the runners and work that will stop. Restoring access doesn't restore runners or [MCP connections](#mcp-connections). You can't revoke your own access or remove the last active admin. **Workspace › Audit history** records changes.

Paws keeps your GitHub no-reply address and uses it for work you start unless you choose another account or remove the link in [Settings › Connections](github-app.md#credit-link). Paws never needs your private email address.

### When nobody can sign in

Run `paws admin-link` on the server as the user Paws runs as, with the same `PAWS_HOME`, `PAWS_DATABASE_URL` and `PAWS_PUBLIC_URL`. On the built-in database, stop Paws first, run the command, then start Paws and open the link.

If there are several admins, use the GitHub no-reply address the command lists for the admin who needs access.

```sh
paws admin-link 12345+ada@users.noreply.github.com
```

The link signs in an active admin once, within 15 minutes. **Workspace › Audit history** records its use.

If you previously supplied GitHub App credentials through the environment, use this link to open **Workspace › Plugins › GitHub**. Install the GitHub plugin if it is missing. Enter the existing App ID, client ID, client secret, private key and webhook secret, then confirm with the same admin’s GitHub account. Paws uses only the credentials saved in the UI. Existing credentials saved in the UI continue to work.

## Link your Linear account

You can [start work from the dashboard](setup-without-an-issue-source.md#start-the-first-work-item) without a tracker. To delegate issues in Linear, first ask a Paws admin to [connect Linear](setup-without-an-issue-source.md#connect-linear-later) in **Workspace › Plugins › Linear**.

1. Sign in to Paws with GitHub and open **Settings › Connections**.
2. Select **Link your account** under Linear and authorize your own account. Paws keeps your Linear account ID and discards the sign-in token.
3. Delegate an issue in Linear. Paws uses the link to find your Paws membership and agent accounts. If you delegated before linking, the session shows a link to **Connections** and no work starts. After linking, delegate again.

Select **Unlink your account** in the same place to remove your link. An admin can disconnect or reconnect the workspace's Linear in **Workspace › Plugins › Linear**. These changes leave GitHub sign-in and Paws roles alone.

## Open Paws on your own computer

A new Paws can open for one owner on the computer it runs on, with no sign-in, HTTPS certificate or GitHub App:

```sh
PAWS_SIGN_IN=local bun run paws
```

Open `http://127.0.0.1:8787`. Paws creates the workspace and its owner at that first start and remembers the choice, so later starts work without the setting. [Run Paws on your own](standalone.md) covers the whole installation, with issue VMs on the same computer.

An empty Paws opens on **New work**. Paws changes code, so work needs a repository or a [folder on this computer](standalone.md#work-on-a-folder-of-this-computer), and Paws refuses to start without one. You can save a draft right away. To run it, sign in to an agent in **Settings › Agent accounts** and add a machine in **Workspace › Virtual machines**. A VM host can join without a GitHub App or a public address ([private enrollment address](runner-enrollment.md#a-private-enrollment-address)). Doctor shows Linear and GitHub as not connected, and that is not a failure.

- Only your own browser on this computer can use it, at the address and port that Paws prints or at `localhost` with the same port. The setting can't be combined with `PAWS_PUBLIC_DASHBOARD=1`.
- For access from another device, list its private network under **Workspace › Virtual machines › Network**, or choose an installed network plugin. Save and restart Paws. Serve HTTPS with `PAWS_HOST=0.0.0.0`, `PAWS_TLS_KEY_PATH`, `PAWS_TLS_CERT_PATH` and a matching `PAWS_PUBLIC_URL` such as `https://paws.wg.internal:8787`. Open that exact address. Every device on an allowed network that reaches the port can use Paws as its owner. Restrict access with your firewall or VPN policy. Plain HTTP works only on this computer.
- It answers 403 through a reverse proxy, a tunnel or a forwarded port with another number, and refuses everything that arrives through Tailscale Funnel or Serve. Webhooks come in on [a port of their own](standalone.md#let-webhooks-in) instead. Without that port, Linear and Jira are still checked for changes every few minutes.
- Other websites and other ports on this computer can link to its pages, but can't read or change anything. The dashboard needs a browser that sends `Sec-Fetch-Site`, as current versions of Chrome, Firefox and Safari do. A script or `curl` gets 403 from `/api`.
- You can connect [Linear](standalone.md#work-from-linear) and [GitHub](standalone.md#work-with-github) and link your own accounts there. Only what you delegate or label yourself starts work. Connecting them doesn't turn on sign-in, and there are no invites.
- A Paws that already has a workspace, an invite, an installation or a saved sign-in credential can't open this way. Use a new `PAWS_HOME` or an empty database.

A Paws where people sign in never opens without sign-in. If its sign-in settings go missing, every page answers 503 until `PAWS_PUBLIC_DASHBOARD=1` and those settings are back. Without `PAWS_SIGN_IN=local` or the public dashboard, a new Paws answers 503 as well.

Earlier versions also opened on `127.0.0.1` with neither setting. After the update, such a Paws answers 503 and says what to set. Its data stays:

- If it never had a workspace or a saved sign-in credential, start it once with `PAWS_SIGN_IN=local`.
- Otherwise set up the public dashboard with sign-in. `PAWS_PUBLIC_URL` can be an HTTPS address that only your network reaches.

## Repository access

An admin [chooses repositories on the GitHub plugin's page](github-app.md#choose-repositories). If a delegation cannot use a repository, ask an admin to check that the GitHub App has access to it and that the workspace includes it, then delegate again.

## MCP connections

With the [MCP access plugin](mcp.md) installed, an MCP client connects to `/requests/mcp-access` after a member signs in to Paws and allows it on the consent page. A connection always reads the work the member can see (`paws:runtime:read`). When the client also asks for `paws:work:write`, the consent page shows a separate box; the connection can change work only if the member ticks it.

With that permission the `set_dependencies` tool replaces the work items that one work item waits for. Give the work item's key and `depends_on`, a list of up to 20 work item keys; an empty list clears them. Only the member who added the work can change it, and once it has started only the member who started it. Each blocker must be a work item on a repository the connection can read. Paws refuses a set that would make a work item wait for itself, directly or through others, with `dependency_cycle`, and finished work with `work_finished`. It refuses work that came from an issue with `managed_relation`: change what blocks that work in the issue's source. A missing key and work out of reach both answer `not_found`. Paws starts the work once every blocker has merged, or completed when it only answers. Every call, accepted or refused, is recorded in the workspace access audit.
