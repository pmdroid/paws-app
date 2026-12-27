# Set up Paws with no issue source

Paws can run without Linear. People sign in with GitHub, only the people an admin invited get in, and work starts from the **New work** form in the dashboard. To use Linear instead, follow [workspace access](workspace-access.md).

## Create or change the GitHub App

Create the App as [GitHub App](github-app.md#create-the-app) describes, with the same permissions and webhook events. Register three callback URLs on your Paws HTTPS origin:

- `https://YOUR-PAWS-HOST/auth/github/callback` for sign-in.
- `https://YOUR-PAWS-HOST/auth/github-app/callback` for Integrations.
- `https://YOUR-PAWS-HOST/auth/github-attribution/callback` for the credit link.

An App you already use with Paws needs only the sign-in callback added.

## Configure Paws

Set the App on the server before you start Paws: `GITHUB_APP_ID`, `PAWS_GITHUB_CLIENT_ID`, `PAWS_GITHUB_CLIENT_SECRET` and `GITHUB_APP_PRIVATE_KEY_PATH` ([Configure Paws](github-app.md#configure-paws)). Sign-in uses the App's client ID and secret, and Paws reads them when it starts, so the first person can't sign in before they are set. Saving the App in Workspace › Integrations needs a signed-in admin, so it can't replace these values for the first sign-in.

Then start Paws with the public dashboard. GitHub is the default sign-in of a new Paws, and `PAWS_SIGN_IN=github` sets it for a Paws that signed in with Linear. Keep it set there, because without it such a Paws goes back to Linear sign-in:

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

`PAWS_PUBLIC_URL` must be an `https:` origin with no path, or Paws refuses to start. `PAWS_SIGN_IN=github` without `PAWS_PUBLIC_DASHBOARD=1` stops startup too. With `github`, Paws starts without Linear credentials and offers no Linear sign-in. Behind a proxy that ends HTTPS, use `PAWS_PUBLIC_TLS=proxy` instead of the TLS paths ([Behind a proxy](workspace-access.md#behind-a-proxy)). To try Paws on your own computer without a GitHub App, [open it for one owner](workspace-access.md#open-paws-on-your-own-computer) instead.

With GitHub sign-in, `bun run paws install secrets` leaves Linear out and prints the sign-in callback URL to add to the App ([`paws install secrets`](configuration.md#paws-install-secrets)).

## The address

Sign-in sends the browser to GitHub and back to `/auth/github/callback`, so the address only has to be reachable from the browsers of the people who sign in. An address that only your tailnet reaches is enough.

GitHub's servers send webhooks to `/webhooks/github`. They need a public address, or a tunnel that is open to the internet.

## First sign-in

Until a workspace exists, Paws prints `Paws is ready for its first admin. Run "paws setup-link" for the setup link.` Run `paws setup-link` on the server and open the link it prints. Select **Sign in with GitHub**. Paws creates the workspace with that GitHub account as its first admin, and the setup link stops working.

## Invites

Only people an admin invited can sign in. A GitHub account without an invite is refused, even when it can write to a connected repository.

Admins manage invites on `/api/workspaces/invites` from a signed-in dashboard session:

- `POST {"login": "octocat", "role": "member"}` invites a GitHub login as `member` or `admin`.
- `GET` lists open invites.
- `PUT {"inviteId": "…", "revoked": true}` withdraws one.

An invited person opens the dashboard and selects **Sign in with GitHub**. Their first sign-in uses up the invite. After that, Paws knows them by their GitHub account, even if they change their login.

Admins change roles, revoke access and restore it on Workspace › Members, as described in [workspace access](workspace-access.md). A revoked member is refused until an admin restores them.

## Repositories

[Install the GitHub plugin](plugins.md#install-our-plugins) and restart Paws. Then open **Workspace › Integrations**, select **Connect GitHub**, and choose the repositories Paws can work on. Every invited member can see and start work on every repository you choose; repositories are not split by team. Paws opens and merges pull requests with the App.

## Set up issue VMs

Each piece of work runs in a VM of its own. Add a VM host or a cloud provider in Workspace › Issue VMs ([Issue VMs](create-vm.md#issue-vms)). Until one is set up, work waits and says so. [Install the plugin of a coding agent](plugins.md#install-our-plugins), then add the agent account the work runs on in Settings › Agent accounts. Overview lists these steps until each is done.

## Start the first work item

Open **New work** on the Issues page. Fill in a title and a brief, and optionally acceptance criteria. Choose a repository, or leave it on **Choose later** and Paws asks which repository to use. Pick a mode, then select **Start work**. Paws gives the item a Paws key and opens its page.

The person who started an item and the workspace's admins decide on its questions; other members cannot.

## Check the setup

Workspace › Integrations shows the prerequisite checks under Prerequisites. While Linear is not connected, there are no Linear rows. The `workspace` check fails until the first admin has signed in with GitHub.

## Connect Linear later

First [install the Linear plugin](plugins.md) and restart Paws. Until then Paws offers no Linear sign-in, connection or setting. Then create an OAuth app in Linear, with the callback URL `https://<your Paws address>/api/settings/issue-sources/linear/callback`. An admin can now open **Workspace › Integrations**, save the app's client ID and secret and select **Connect** for Linear. Authorize the app in the Linear organization you want to use. Each organization can connect to only one workspace. If authorization fails, you can keep working and try again later.

If you use webhooks, copy the **Webhook URL** shown for Linear in **Workspace › Integrations** into the Linear app and save the webhook secret in Paws. Without webhooks, Paws polls Linear.

Everyone still signs in with GitHub. Connecting Linear imports no members and leaves existing work unchanged. Each member must link their own tracker account before delegating an issue. New delegations start separate work. Disconnecting Linear stops new delegations. Work already running can finish in Paws, and **New work** remains available.

## Link your tracker account later

Once an admin connects a supported issue source in **Workspace › Integrations**, open **Settings › Your account › Tracker accounts**. Select **Link** for that source and sign in to your own tracker account within ten minutes. Paws uses the account ID to recognize issues you delegate and discards the sign-in token. Each tracker account can belong to only one member in the workspace.

Select **Unlink** in the same place to remove the link. This leaves your Paws sign-in unchanged. Workspaces using [Linear sign-in](workspace-access.md) can still match members by email.

Sign-in with GitHub asks GitHub only who the person is. It does not link their GitHub account for commit credit; that stays the separate, optional [credit link](github-app.md#credit-link).

## Start work from GitHub Issues

An admin first [installs the plugin](plugins.md#install-a-plugin) `@pmdroid/paws-plugin-github-issues`. Then opt in each connected repository under **Workspace › Integrations › GitHub Issues**. The GitHub App needs read and write access to Issues and a subscription to Issues events. Check Doctor for missing access. Use the same App for sign-in, installation and webhook delivery. If you configure the App ID through the environment, configure its webhook secret there too.

Change the trigger and status labels under **Workspace › Plugins**. Then select [**Restart Paws**](plugins.md#restart-paws) there after enabling a repository or changing labels. After you change the webhook secret in the environment, stop Paws and start it again. Reconnects that change the installation require turning the switch off and on again. Turning off a repository stops intake and status updates immediately.

An active workspace member with write access can add the `paws:start` label to an open issue. Paws posts one session link, applies `paws:started` and later `paws:in-review`, and closes the issue on merge. Cancellation leaves the issue open. Ask and answer questions in Paws. Linear label presets, blocker labels, project merge lanes, planning sessions and Linear updates do not apply.
