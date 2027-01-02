# Set up Paws with no issue source

Paws can run without Linear. People sign in with GitHub, only the people an admin invited get in, and work starts from the **New work** form in the dashboard. You can [connect Linear later](#connect-linear-later).

## Create or change the GitHub App

Create the App as [GitHub App](github-app.md#create-the-app) describes, with the same permissions and webhook events. Register three callback URLs on your Paws HTTPS origin:

- `https://YOUR-PAWS-HOST/auth/github/callback` for sign-in.
- `https://YOUR-PAWS-HOST/auth/github-app/callback` for choosing repositories.
- `https://YOUR-PAWS-HOST/auth/github-attribution/callback` for the credit link.

An App you already use with Paws needs only the sign-in callback added.

## Configure Paws

Start Paws with the public dashboard. You can omit `PAWS_SIGN_IN=github` because GitHub is the default.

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

`PAWS_PUBLIC_URL` must be an `https:` origin with no path, or Paws refuses to start. `PAWS_SIGN_IN=github` without `PAWS_PUBLIC_DASHBOARD=1` stops startup too. Behind a proxy that ends HTTPS, use `PAWS_PUBLIC_TLS=proxy` instead of the TLS paths ([Behind a proxy](workspace-access.md#behind-a-proxy)). To use Paws alone on your own computer, [open it for one owner](workspace-access.md#open-paws-on-your-own-computer) instead.

`bun run paws install secrets` prints the sign-in callback URL to add to the App ([`paws install secrets`](configuration.md#paws-install-secrets)).

## The address

Sign-in sends the browser to GitHub and back to `/auth/github/callback`, so the address only has to be reachable from the browsers of the people who sign in. An address that only your tailnet reaches is enough.

GitHub's servers send webhooks to `/webhooks/github`. They need a public address, or a tunnel that is open to the internet ([A public address for webhooks](webhook-address.md)).

## First sign-in

Until a workspace exists, Paws prints `Paws is ready for its first admin. Run "paws setup-link" for the setup link.` Run `paws setup-link` on the server and open the private link it prints. [Enter the GitHub App credentials](github-app.md#configure-paws) in the browser and select **Sign in with GitHub**. Paws creates the workspace with that GitHub account as its first admin, and the setup link stops working.

## Invites

Only people an admin invited can sign in. A GitHub account without an invite is refused, even when it can write to a connected repository.

Admins manage invites on `/api/workspaces/invites` from a signed-in dashboard session:

- `POST {"login": "octocat", "role": "member"}` invites a GitHub login as `member` or `admin`.
- `GET` lists open invites.
- `PUT {"inviteId": "…", "revoked": true}` withdraws one.

An invited person opens the dashboard and selects **Sign in with GitHub**. Their first sign-in uses up the invite. After that, Paws knows them by their GitHub account, even if they change their login.

Admins change roles, revoke access and restore it on Workspace › Members, as described in [workspace access](workspace-access.md). A revoked member is refused until an admin restores them.

## Repositories

[Install the GitHub plugin](plugins.md#install-our-plugins) and restart Paws. Then open **Workspace › Plugins › GitHub**, select **Sign in with GitHub**, and choose the repositories Paws can work on. Every invited member can see and start work on every repository you choose; repositories are not split by team. Paws opens and merges pull requests with the App.

## Set up issue VMs

Each piece of work runs in a VM of its own. Add a VM host or a cloud provider in Workspace › Virtual machines ([Issue VMs](create-vm.md#issue-vms)). Until one is set up, work waits and says so. [Install a coding agent](plugins.md#choose-the-provider-of-an-agent) with its provider, then sign in to it in Settings › Agent accounts. Overview lists these steps until each is done. The repository [names its agents](configuration.md#choose-the-agents-in-pawsyaml) and [its VM providers](create-vm.md#choose-providers-for-a-repository) in `.agents/paws.yaml`.

## Start the first work item

Open **New work** on the Issues page. Fill in a title and a brief, and optionally acceptance criteria. Choose a repository, or leave it on **Choose later** and Paws asks which repository to use. Then select **Start work**. Paws gives the item a Paws key and opens its page.

The person who started an item and the workspace's admins decide on its questions; other members cannot.

## Check the setup

Workspace › Health shows the prerequisite checks under Prerequisites. While Linear is not connected, there are no Linear rows. The `workspace` check fails until the first admin has signed in with GitHub.

## Connect Linear later

First [install the Linear plugin](plugins.md) and restart Paws. Then create an OAuth app in Linear, with the callback URL `https://<your Paws address>/api/settings/issue-sources/linear/callback`. An admin can now open **Workspace › Plugins › Linear**, save the app's client ID and secret and select **Connect**. Authorize the app in the Linear organization you want to use. Each organization can connect to only one workspace. If authorization fails, you can keep working and try again later.

If you use webhooks, copy the **Webhook URL** from the same page into the Linear app, save the webhook signing secret in Paws and turn on **Take webhooks**. Without webhooks, Paws polls Linear.

Everyone still signs in with GitHub. Connecting Linear imports no members and leaves existing work unchanged. Each member must link their own tracker account before delegating an issue. New delegations start separate work. Disconnecting Linear stops new delegations. Work already running can finish in Paws, and **New work** remains available.

## Link your tracker account later

Once an admin connects a supported issue source on its page in **Workspace › Plugins**, open **Settings › Connections**. Select **Link your account** under that source and sign in to your own tracker account within ten minutes. Paws uses the account ID to recognize issues you delegate and discards the sign-in token. Each tracker account can belong to only one member in the workspace.

Select **Unlink your account** in the same place to remove the link. This leaves your Paws sign-in unchanged.

Paws credits work to the GitHub account you sign in with unless you link another account or remove the link in [Settings › Connections](github-app.md#credit-link).

## Choose the place for new issues

With a tracker connected, Paws needs to know where the issue of new work goes that doesn't come from one. An admin chooses it under **Place for new issues** on the page of the tracker in **Workspace › Plugins**: a team in Linear, a project and an issue type in Jira, or the repository of the work in GitHub Issues. A workspace has one such place, so with several trackers this also says which one Paws uses.

Paws finds the place in this order:

1. If Linear is the chosen tracker, or the only one, and the repository belongs to exactly one of its teams, that team.
2. The place that the admin chose.
3. Without a choice, the only place there is.

If there are several places and no choice, or the chosen one is gone, the tracker's page says so. The choice ends when the tracker is disconnected. GitHub Issues counts only for repositories where **Take issues** is on. Issues that a plugin [creates beside another one](plugins.md#create-issues) stay next to that one.

## Issues for work that begins in Paws

With a tracker connected, work that begins in Paws gets its own issue there right before it starts. That counts for **New work**, a schedule, a plugin's report, a workflow, a connected app and an MCP client, whether a person starts it or it starts by itself. From then on it is work on that issue: it has the issue's key, branch and status, and its labels and team pick its [flow](issue-flows.md). The first Paws key still opens it. In a workspace of a Linear organization, only the people of the issue's Linear team see the work from then on.

- Nothing leaves Paws before the start. A saved proposal, a report or a schedule run that nobody started makes no issue.
- The issue holds the title, the text, the acceptance criteria and a link to the work. Paws creates it, nobody is assigned and it names no person. Names in the text of a plugin or an app notify nobody. Assigning the issue to Paws later starts nothing twice.
- Follow-ups, review findings and the parts of a [split](issue-flows.md#sub-issues) stay in Paws and get no issue.
- In a repository where no connected tracker has a place for it, the work starts without an issue.

Until the issue exists, the backlog says what the work waits for, and its agent doesn't start. When the tracker doesn't answer, Paws tries again after 1, 5 and 15 minutes and then every hour. **Try now** does it at once. When somebody has to do something first, such as choosing the place, the backlog says what. Select **Start** again after that.

If the tracker's answer got lost, Paws looks for the issue before it makes another. If it finds none, or the issue was closed before Paws read it, it can't be sure, and a person decides with **Name the issue** in the backlog: enter the key or address of the issue that is there, or select **Make a new issue**.

## Start work from GitHub Issues

An admin first [installs the plugin](plugins.md#install-a-plugin) `@pmdroid/paws-plugin-github-issues`. Then open **Workspace › Plugins › GitHub Issues**, select **Edit** next to a repository, turn on **Take issues** and save. The table lists the repositories of your GitHub connection. The GitHub App needs read and write access to Issues and a subscription to Issues events. Paws checks this when you save, and the repository stays off with the reason in its row if something is missing. Use the same App for sign-in, installation and webhook delivery. Save the App credentials and webhook secret in **Workspace › Plugins › GitHub**.

The same page has the three labels for the workspace, and a repository can have labels of its own. Select [**Restart Paws**](plugins.md#restart-paws) there after you turn a repository on or change a label. Turning a repository off stops new issues and status updates at once. Only labels that someone adds after you turned the repository on start work. Rotate the webhook secret on the GitHub page there.

When the connection to GitHub changes, such as another App, another installation or another choice of repositories, every repository shows **Check again** and takes no issues until you select it and restart Paws. A repository that you rename on GitHub keeps its switch and labels once you choose it again under its new name. A repository that leaves the connection has no row, and its settings stay stored.

An active workspace member with write access can add the `paws:start` label to an open issue. Paws posts one session link, applies `paws:started` and later `paws:in-review`, and closes the issue on merge. Cancellation leaves the issue open. Ask and answer questions in Paws. Blocker labels, project merge lanes, planning sessions and Linear updates do not apply.
