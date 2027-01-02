# GitHub App

Members sign in to Paws with GitHub. Every workspace member can start work on any repository an admin selects on the GitHub plugin's page, even without personal access to that repository on GitHub. Linking a [Linear account](linear-agent-sessions.md) lets a member delegate issues to Paws.

Paws uses short-lived GitHub App installation tokens to clone, push, open pull requests and merge. The App bot, `<app-slug>[bot]`, authors the commits. Members can also [open pull requests under their own GitHub account](#open-pull-requests-as-me).

## Create the App

Create a GitHub App under **Settings > Developer settings > GitHub Apps**. Register these callback URLs on your configured Paws HTTPS origin. A Paws [on your own computer](standalone.md#work-with-github) uses other addresses:

- `https://YOUR-PAWS-HOST/auth/github-app/callback` for choosing repositories.
- `https://YOUR-PAWS-HOST/auth/github-attribution/callback` for the credit link.
- `https://YOUR-PAWS-HOST/auth/github/callback` for sign-in.

Grant repository **Contents**, **Pull requests**, **Checks**, **Issues**, **Workflows** and **Actions** permissions with **Read and write** access, and **Commit statuses** and **Merge queues** with **Read-only** access. GitHub grants **Metadata** read access automatically. During a turn the agent can read the task's repository through Paws with `gh`, such as failed CI logs with `gh run view --log-failed`. Paws uses only read permissions for this: Contents, Metadata, Actions, Checks, Commit statuses, Pull requests and Issues. See [What the agent can read on GitHub](runner-enrollment.md#what-the-agent-can-read-on-github). Push, pull request and merge tokens also ask for Actions read so Paws can read failed job logs; an installation without Actions gets them without it. **Actions** write lets `rerun_ci` re-run a head commit's failed jobs once, with a token that holds Actions write and Metadata read. With only **Read-only** Actions, `rerun_ci` answers that the App lacks Actions write permission, so the agent asks a person instead. Grant **Workflows** only after the release key is set up as described in [Security considerations](security-considerations.md).

Paws opens draft pull requests so pull request workflows can run during verification. On public repositories, code may be visible before agent reviews finish. Private repositories need GitHub Team or Enterprise Cloud for drafts. Where drafts are unavailable, Paws opens a regular pull request and still waits for the ready setting before merging.

Under **Webhook**, check **Active** and set the URL to the **Webhook URL** on the GitHub plugin's page in **Workspace › Plugins**: your HTTPS origin, or `PAWS_WEBHOOK_URL` ([A public address for webhooks](webhook-address.md)), followed by `/webhooks/github`. Choose a webhook secret and keep it for the Paws setup form. Subscribe to **Check runs**, **Check suites**, **Statuses**, **Pull requests**, **Pull request reviews**, **Pull request review comments**, **Issue comments**, **Merge groups**, **Pushes**, **Releases**, **Installations** and **Installation repositories**. For [GitHub Issues](setup-without-an-issue-source.md#start-work-from-github-issues), add **Issues**.

Generate a client secret and a private key. Install the App on the repositories Paws will work on.

## Configure Paws

Start Paws and run `paws setup-link` on the server. Keep the link private. Open it in your browser and enter the App ID, OAuth client ID, OAuth client secret, private key (the PEM contents) and webhook secret. Sign in with GitHub to become the first admin. Paws stores the settings encrypted after sign-in succeeds.

For an existing workspace, use **Workspace › Plugins › GitHub** to update the App. Paws keeps previously saved App settings and finds the installation when you connect repositories. Environment variables, private key paths and legacy App files cannot configure the App. If your workspace relied on those and you cannot sign in, [make an admin link](workspace-access.md#when-nobody-can-sign-in) and configure the App on that page.

## Choose repositories

[Install the GitHub plugin](plugins.md#install-our-plugins), start Paws, sign in as a workspace admin, and open **Workspace › Plugins › GitHub**. The first setup shows the same steps after you save the App.

1. Select **Sign in with GitHub** and authorize the App.
2. If the App needs repository access, choose **Choose repositories on GitHub**, select the repositories on GitHub, then return to Paws and refresh the list.
3. Select the repositories that every workspace member can work on.
4. Choose **Save repository access**.

Installing the App on an organization is done on GitHub by an organization owner. Once it is installed, a Paws admin connects GitHub, first time or later, without being a GitHub organization admin: the picker lists every repository on the installation that their GitHub account can read. Setup checks that the account can read each chosen repository, that the App is installed and not suspended on the repository and that GitHub issues the App a token for it. A refused save names the cause, such as `Your GitHub account can't read acme/widgets.`

Once the workspace maps a repository, a Paws admin changes repositories without signing in to GitHub. The picker then lists the App installation's repositories, except archived and disabled ones, from a list Paws keeps in memory: it reads it on the first request after a start, again every 10 minutes, and right away when an `installation` or `installation_repositories` webhook arrives. A save checks that each repository is in that list, that the App is installed and not suspended on it, and that GitHub issues the App a token for it, such as `The GitHub App is not installed on acme/widgets, or the installation is suspended.` for one that isn't.

If the App lacks a permission for a chosen repository, the page names both and links to GitHub, where you change it. If GitHub doesn't answer, the page still shows the repositories you saved, and Paws keeps them.

Paws keeps App credentials and temporary authorization tokens on the server.

## Check the setup

Workspace › Health shows the prerequisite checks under Prerequisites. These are the GitHub checks, in the GitHub plugin's section. Without the GitHub plugin they don't show, and a chosen repository fails `code-host` instead:

| Check                     | Passes when                                                                 |
| ------------------------- | --------------------------------------------------------------------------- |
| `github-app`              | An App ID and a usable RSA private key are saved in Paws.                   |
| `github-app-installation` | The App is installed on `github.repo` and the installation is active.       |
| `github-app-push`         | Paws can mint a write token for that repository with the App's grants.      |
| `github-rate`             | The installation has at least 100 core REST calls left.                     |
| `github-app-events`       | The App subscribes to every webhook event Paws acts on, including comments. |
| `github-webhook`          | A signed GitHub webhook delivery has arrived. Shown once one is expected.   |
| `deploy-lag`              | A note when Paws can't compare the running version with `main`.             |

Each failing check prints one fix.

## Credit link

The App bot authors and commits the agent's changes. Paws credits the person who started the work, including work started through a linked Linear account. By default, Paws uses the GitHub account you signed in with. To choose a GitHub account for credit, open **Settings › Connections › GitHub**. You don't need to be an admin.

1. Select **Link GitHub account** and confirm that Paws may name you in public.
2. Approve the App on GitHub.

The section then shows your account and the public name that Paws uses for credit. Until an admin sets up the GitHub App, it says that instead.

Your linked GitHub account takes precedence over the one you signed in with. Paws reads the account at run start and adds one `Co-authored-by: <name> <id+login@users.noreply.github.com>` trailer per commit and a credit line in the pull request body. If you have neither account or select **Unlink GitHub account**, work continues without credit. The runner checks the App bot identity and the credit trailers on the agent's new commits.

Paws uses the same account to recognize your commits on the branch and your [pull request feedback](configuration.md#merging). You must be an active workspace member and have push access for feedback to reach the agent. Unlinking also stops Paws from recognizing either account for these purposes.

### Open pull requests as me

The same section has **Open pull requests as me**, off by default. Turn it on and save, then link your account, or select **Link again** if it is linked already. Until then the section says that Paws can't open them yet. Paws then keeps the user token, the refresh token and their expiry times from that exchange, sealed in `~/.paws/secrets` next to the envelope key. The file is tied to the member and to the verified GitHub id. The tokens never go into the database, a log line or an agent or runner environment. Paws refreshes the user token when it has less than five minutes left. Paws deletes the stored tokens when the member turns it off or unlinks the account. It also deletes them when GitHub refuses a refresh, the stored file is damaged, or the linked GitHub id changes. A GitHub outage or rate limit during a refresh keeps them too, and the next call tries again. If GitHub answers a link or a refresh with tokens Paws cannot read, the GitHub identity is still linked but no tokens are kept, and the section asks you to link again.

If you started the work and turned this on, Paws uses your linked account's token to open the pull request. GitHub shows you as the author and Paws skips requesting your review. If it is off, the link is missing, the token is unavailable or GitHub refuses it with 401, 403 or 404, the App opens the pull request. Pushing, title and body updates, comments, review requests, CI reruns, reviews and merging always use the App token.

## The Paws row in the checks list

The GitHub plugin can show a report from Paws as one row named **Paws** in a commit's checks list. This release doesn't send reports yet, so you won't see the row.

The App writes the row with its own token, also on a pull request that Paws opened under your account. This needs **Checks** with **Read and write** access, which the App already asks for. The row is in progress while Paws works, and then shows success, failure or skipped. Its **Details** lead to the work in Paws when your dashboard has an `https` address, and otherwise to the checks of the commit. If the checks run again on the same commit, GitHub shows the newest row.

## Screenshots and videos on the pull request

After Paws publishes a pull request, it uploads each picture and video of the work to GitHub, one by one: pictures up to 10 MiB and videos up to 100 MiB. Rejected and replaced files are left out. An upload never holds up the pull request or its merge. When the uploads have settled, Paws adds their links to its own section of the pull request, or to its own comment if you opened the pull request. In a private repository, only people with access to it can open these links.

The dashboard's evidence list shows the state of each file under **Pull request**:

- **Uploaded** links to the file on GitHub.
- **Upload failed** gives the reason and **Try again**.
- **Not supported** means that GitHub doesn't take the file, for example because it is too large.
- **Upload uncertain** means that the upload broke off and GitHub can't tell whether it has the file. Paws doesn't send it again, so that the file doesn't appear twice.

Until the uploads have settled, the pull request shows up to 20 of the latest images from `refs/paws/evidence`. Do not delete that ref: images without an upload rely on it.

## Webhook deliveries

GitHub deliveries let Paws react to CI results and reviews promptly. The GitHub plugin's page shows the last delivery. If delivery stops, check the App's webhook configuration and the Paws service's reachability.
