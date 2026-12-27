# Workspace access

A new Paws signs people in with GitHub ([Set up Paws with no issue source](setup-without-an-issue-source.md)). To sign in with Linear instead, install the Linear plugin first, then set `PAWS_SIGN_IN=linear`. A Paws where people already sign in with Linear keeps that without the setting: Paws finds its Linear workspace or saved Linear setup at the start and remembers it.

Linear doesn't ship with Paws, so a new Paws with `PAWS_SIGN_IN=linear` creates its database, says that the Linear plugin is missing and stops. Then install the plugin from [a file or the source](plugins.md#install-a-plugin-from-a-file) and start Paws again:

```sh
paws plugin install pmdroid-paws-plugin-linear-<version>.tgz
```

Configure a Linear OAuth app with these callback URLs for your Paws HTTPS origin:

- `/auth/linear/callback` for personal sign-in.
- `/auth/linear/install/callback` for the workspace app authorization.

Set `LINEAR_CLIENT_ID` and `LINEAR_CLIENT_SECRET` on the server. Until a workspace exists, `paws setup-link` prints a setup link, and the Linear admin who signs in through it claims the instance for their organization. Optionally set `LINEAR_ORGANIZATION_ID` to the ID of the Linear workspace this Paws instance will serve; Paws then refuses installation for any other organization. Set the GitHub App credentials described in [GitHub App](github-app.md) so workspace admins can connect repositories in Integrations.

Give Paws a valid TLS certificate and its matching private key. The key must be readable by the Paws process and have mode `0400` or `0600`.

```sh
PAWS_PUBLIC_DASHBOARD=1 \
PAWS_SIGN_IN=linear \
PAWS_PUBLIC_URL=https://paws.example.com:8787 \
PAWS_HOST=0.0.0.0 \
PAWS_PORT=8787 \
PAWS_TLS_KEY_PATH=/etc/paws/tls.key \
PAWS_TLS_CERT_PATH=/etc/paws/tls.crt \
bun run paws
```

Until a workspace exists, Paws starts in setup mode and prints `Setup is open: run "paws setup-link" to get the link`, never the link itself. Run `paws setup-link` on the server to print the setup link, `<PAWS_PUBLIC_URL>/setup?token=…`. Without `LINEAR_CLIENT_ID`, open it to enter the Linear app values in the browser; with the client set on the server, it goes straight to **Sign in with Linear**. The link stays the same across restarts until Linear setup finishes; once it does, `paws setup-link` prints `Setup is complete.` Other pages say that setup is needed and point to `paws setup-link`.

### Behind a proxy

When a proxy in front of Paws terminates HTTPS, such as a Render web service, set `PAWS_PUBLIC_TLS=proxy` and leave out `PAWS_TLS_KEY_PATH` and `PAWS_TLS_CERT_PATH`. `PAWS_PUBLIC_URL` stays the `https:` origin the browser sees. Paws loads no certificate and serves plain HTTP on `PAWS_HOST`:`PAWS_PORT`. It treats each request as arriving on that HTTPS origin and keys the sign-in limits on the last `X-Forwarded-For` entry, which the proxy appends, falling back to the socket peer when the header is missing. Proxy mode trusts that the proxy is the only route to `PAWS_PORT` and that the last `X-Forwarded-For` entry is the client; anything that reaches the port directly can choose its own address. Runner control (`PAWS_RUNNER_HOST`) needs its own certificate and is not available in proxy mode yet.

Open the setup link, or the dashboard once a workspace exists, and select **Sign in with Linear**. A Linear workspace admin completes the personal sign-in and approves installing Paws into that same workspace. Paws rechecks their admin membership through the new app authorization, stores encrypted credentials, creates the workspace with that person as its first Paws admin, and starts the connected service automatically. The admin continues to **Integrations** to connect GitHub and map repositories to Linear teams. Once the GitHub App is installed, a Paws admin connects GitHub and adds any repository the installation covers and their GitHub account can read; after that, a Paws admin changes repositories without signing in to GitHub ([GitHub App](github-app.md#integrations)). Installing the App on an organization is done on GitHub by an organization owner.

If Linear revokes the app authorization, the dashboard offers **Reconnect Linear**. A workspace admin signs in and authorizes the same installation again. Paws preserves the workspace and its roles. The stored workspace binds reconnection to its organization. If `LINEAR_ORGANIZATION_ID` is set, it must match that stored organization.

### When Linear doesn't work

A Paws that already has its workspace and Linear app settings starts and opens without Linear. What still works depends on what is wrong:

| Linear                    | Who gets in                                                       | What to do                                                     |
| ------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------- |
| doesn't answer            | people who are signed in                                          | nothing, Paws asks again by itself                             |
| refuses the saved sign-in | people who are signed in; everyone else sees **Reconnect Linear** | a Linear workspace admin opens `<PAWS_PUBLIC_URL>/auth/linear` |
| removed the app           | admins who are signed in; everyone else sees **Reconnect Linear** | the same                                                       |
| has no plugin             | people who are signed in                                          | [install the Linear plugin](plugins.md) and restart Paws       |

Nobody new can sign in with Linear until it works again, and work from Linear waits. All but the first also show as an alert, and a refused sign-in or a removed app shows in Doctor too. A session still ends at its next membership check, at most 6 hours after the last one. [An admin link](#when-nobody-can-sign-in) works in every case. While people sign in with Linear, **Integrations** can't disconnect it, because that would lock everyone out.

Subsequent members use **Sign in with Linear** to open the workspace. A connected instance verifies each user's current membership against its installed Linear workspace.

Paws has two workspace roles: `admin` and `member`. Admins assign roles on Workspace > Members lists workspace members and lets administrators filter active or revoked access, change roles, revoke access and restore it. Before revoking someone, review the confirmation naming the runners and work it will stop. Changes appear in Workspace > Audit history.

You cannot revoke yourself or remove the last active administrator. Restoring a member does not restore their runners. Their new work runs in issue VMs. Ask an administrator to change members or roles.

### When nobody can sign in

An admin gets in without Linear or GitHub from the server Paws runs on:

```sh
paws admin-link ada@example.com
```

It prints a link that signs that person in once, within 15 minutes. Run it as the user Paws runs as, with the same `PAWS_HOME`, `PAWS_DATABASE_URL` and `PAWS_PUBLIC_URL`. Leave out the email when there is one admin. On the built-in database, stop Paws first, run the command, then start Paws and open the link. The link works only for someone who is already an active admin, and Workspace > Audit history records it.

Paws still asks Linear first, so someone removed there stays out. Only when Linear doesn't answer does the link stand in for that membership check. Without Linear, a sign-in lasts until the next check, at most 6 hours after the last one. After that, make another link.

## Sign in with GitHub, without Linear

Paws can also run with no Linear installation. Without `PAWS_SIGN_IN`, or with `PAWS_SIGN_IN=github`, people sign in with GitHub and only the people an admin invited get in. [Set up Paws with no issue source](setup-without-an-issue-source.md) covers the App callback, the first sign-in, invites and starting work from the dashboard. Linear is optional: a workspace that never connects Linear starts and runs, and Doctor shows no Linear rows for it. A workspace that does connect Linear later keeps the same webhook address and sign-in when its Linear deliveries move to the Linear plugin ([Move Linear to the Linear plugin](linear-agent-sessions.md#move-linear-to-the-linear-plugin)).

Work started in Paws runs, pushes, opens its pull request and merges with no Linear connected. Paws holds every start when neither Linear nor GitHub sign-in is set up. With Linear connected too, work started in Paws does not wait for Linear changes to sync; work from Linear still does.

Sign-in with GitHub asks GitHub only who the person is. Paws keeps that account's GitHub no-reply address, never a private one. Paws uses it for work you start unless you choose another account or revoke consent in [GitHub credit](github-app.md#credit-link). To delegate work from Linear, link your Linear account once in **Settings > Your account > Tracker accounts**.

## Open Paws on your own computer

A new Paws can open for one owner on the computer it runs on, with no sign-in, HTTPS certificate or GitHub App:

```sh
PAWS_SIGN_IN=local bun run paws
```

Open `http://127.0.0.1:8787`. Paws creates the workspace and its owner at that first start and remembers the choice, so later starts work without the setting. [Run Paws on your own](standalone.md) covers the whole installation, with issue VMs on the same computer.

An empty Paws opens on **New work**. Ask a question, or have Paws make a file or write a plan: none of these needs a repository. Changing code does, so Paws refuses that until it has one. You can save a draft right away. To run it, add an agent account in **Settings › Agent accounts** and a machine in **Workspace › Issue VMs**. A VM host can join without a GitHub App or a public address ([private enrollment address](runner-enrollment.md#a-private-enrollment-address)). Doctor shows Linear and GitHub as not connected, and that is not a failure.

- Only your own browser on this computer can use it, at the address and port that Paws prints or at `localhost` with the same port. The setting can't be combined with `PAWS_PUBLIC_DASHBOARD=1`.
- To open it from your other devices on Tailscale, serve it over HTTPS at the computer's MagicDNS name. Make its certificate with `tailscale cert`, then start Paws with `PAWS_HOST=0.0.0.0`, `PAWS_TLS_KEY_PATH` and `PAWS_TLS_CERT_PATH` set to the key and certificate, and `PAWS_PUBLIC_URL=https://<computer>.<tailnet>.ts.net:8787`. Open that address. Paws answers that name only from Tailscale addresses (`100.64.0.0/10` and `fd7a:115c:a1e0::/48`), this computer included. Every device on your tailnet that reaches the port opens Paws as its owner, so use Tailscale's access rules to choose which devices reach it. Plain HTTP works only on this computer: browsers don't send `Sec-Fetch-Site` to it from other addresses.
- It answers 403 through a reverse proxy, a tunnel or a forwarded port with another number, and refuses everything that arrives through Tailscale Funnel or Serve. Webhooks come in on [a port of their own](standalone.md#let-webhooks-in) instead. Without that port, Linear and Jira are still checked for changes every few minutes.
- Other websites and other ports on this computer can link to its pages, but can't read or change anything. The dashboard needs a browser that sends `Sec-Fetch-Site`, as current versions of Chrome, Firefox and Safari do. A script or `curl` gets 403 from `/api`.
- You can [connect Linear](standalone.md#work-from-linear) and link your own Linear account. Only the issues that you delegate start work. Connecting Linear doesn't turn on sign-in.
- It can't connect GitHub yet, so it can't work on a GitHub repository. If a GitHub App credential is set or saved, Paws refuses to start and names it.
- A Paws that already has a workspace, an invite, an installation or a saved sign-in credential can't open this way. Use a new `PAWS_HOME` or an empty database.

A Paws where people sign in never opens without sign-in. If its sign-in settings go missing, every page answers 503 until `PAWS_PUBLIC_DASHBOARD=1` and those settings are back. Without `PAWS_SIGN_IN=local` or the public dashboard, a new Paws answers 503 as well.

Earlier versions also opened on `127.0.0.1` with neither setting. After the update, such a Paws answers 503 and says what to set. Its data stays:

- If it never had a workspace or a saved sign-in credential, start it once with `PAWS_SIGN_IN=local`.
- Otherwise set up the public dashboard with sign-in. `PAWS_PUBLIC_URL` can be an HTTPS address that only your network reaches.

## Admission

There is one admission mode: automatic. No admin approves a new member. When a person signs in with Linear, Paws reads their current Linear membership and creates their Paws membership as `member`; a Linear workspace admin becomes `admin`. A role an admin set by hand survives later syncs.

Who may delegate an issue to Paws is decided when the delegation arrives, with the person's live Linear membership. Each refusal ends the session with an error that starts "Paws did not start this work.":

| Delegator                      | Reason in the error                                                      |
| ------------------------------ | ------------------------------------------------------------------------ |
| Inactive Linear account        | Your Linear account is not active.                                       |
| Linear guest                   | Linear guests can't use Paws.                                            |
| Not in the issue's Linear team | You are not a member of this issue's Linear team.                        |
| Inactive Paws membership       | Your Paws workspace membership is not active.                            |
| Never signed in to Paws        | Paws could not start work. Link your tracker in Settings › Your account. |

## A first delegation

A Linear member signs in to Paws once before delegating an issue. If they haven't, Paws doesn't start and the Linear session shows a link to **Settings › Your account**. After signing in, delegate the issue again.

### Repository access

Repository access comes from the Linear team to repository mapping in Integrations. A team with mappings uses only those repositories; a team without any may use any repository in the catalog. A delegation Paws cannot place ends with one response that says why, instead of "Cancelled from Linear.":

- "<team> has no repository in Paws yet. Ask <admins> to map one in Integrations, then delegate again."
- "<owner/repo> isn't mapped to <team> in Paws."
- "You're not a member of <team> in Paws."

## MCP connections

An MCP client connects to `/mcp` after a member signs in to Paws and allows it on the consent page. A connection always reads the work the member can see (`paws:runtime:read`). When the client also asks for `paws:work:write`, the consent page shows a separate box; the connection can change work only if the member ticks it.

With that permission the `set_dependencies` tool replaces the work items that one work item waits for. Give the work item's key and `depends_on`, a list of up to 20 work item keys; an empty list clears them. Only the member who added the work can change it, and once it has started only the member who started it. Each blocker must be a work item on a repository the connection can read. Paws refuses a set that would make a work item wait for itself, directly or through others, with `dependency_cycle`, and finished work with `work_finished`. It refuses work that came from an issue with `managed_relation`: change what blocks that work in the issue's source. A missing key and work out of reach both answer `not_found`. Paws starts the work once every blocker has merged, or completed when it only answers. Every call, accepted or refused, is recorded in the workspace access audit.
