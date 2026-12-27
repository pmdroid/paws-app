# GitHub App

Paws reaches GitHub through one credential: a GitHub App. Every clone, push, pull request and merge uses a short-lived installation token, and commits are authored by the App bot, `<app-slug>[bot]`. No member needs their own GitHub access to a repository. With Linear, a member reaches a repository when Integrations maps it to a Linear team they work in; Linear intake and questions are described in [Linear agent sessions](linear-agent-sessions.md). Without Linear, people sign in to Paws with GitHub and every invited member reaches every repository Integrations connected ([Set up Paws with no issue source](setup-without-an-issue-source.md)).

## Create the App

Create a GitHub App under **Settings > Developer settings > GitHub Apps**. Register these callback URLs on your configured Paws HTTPS origin:

- `https://YOUR-PAWS-HOST/auth/github-app/callback` for Integrations.
- `https://YOUR-PAWS-HOST/auth/github-attribution/callback` for the credit link.
- `https://YOUR-PAWS-HOST/auth/github/callback` for sign-in, when people sign in with GitHub, the default.

Grant repository **Contents**, **Pull requests**, **Checks**, **Issues**, **Workflows** and **Actions** permissions with **Read and write** access, and **Commit statuses** and **Merge queues** with **Read-only** access. GitHub grants **Metadata** read access automatically. Each agent turn on a runner gets a read-only token for the task's repository, with Contents, Metadata, Actions, Checks, Commit statuses, Pull requests and Issues read, so the agent reads CI with `gh run view --log-failed`; see [The agent's read-only GitHub token](runner-enrollment.md#the-agents-read-only-github-token). Push, pull request and merge tokens also ask for Actions read so Paws can read failed job logs; an installation without Actions gets them without it. **Actions** write lets `rerun_ci` re-run a head commit's failed jobs once, with a token that holds Actions write and Metadata read. The same token cancels an item's older `paws-ci/` candidate run that is still queued or running when Paws pushes a newer candidate for that item; without Actions write the older run keeps going unless the CI workflow cancels it itself, for example with a concurrency group per branch. With only **Read-only** Actions, `rerun_ci` answers that the App lacks Actions write permission, so the agent asks a person instead. Grant **Workflows** only after the release key is set up as described in [Security considerations](security-considerations.md).

Under **Webhook**, check **Active** and set the URL to your HTTPS origin followed by `/webhooks/github`. Choose a webhook secret and set `GITHUB_WEBHOOK_SECRET`, or enter it when you save the App in Settings. Subscribe to **Check runs**, **Check suites**, **Statuses**, **Pull requests**, **Pull request reviews**, **Pull request review comments**, **Issue comments**, **Merge groups**, **Pushes**, **Releases**, **Installations** and **Installation repositories**.

Generate a client secret and a private key. Install the App on the repositories Paws will work on.

## Configure Paws

Set these on the Paws server:

| Variable                      | Value                                                       |
| ----------------------------- | ----------------------------------------------------------- |
| `GITHUB_APP_ID`               | The App ID.                                                 |
| `PAWS_GITHUB_CLIENT_ID`       | The App client ID.                                          |
| `PAWS_GITHUB_CLIENT_SECRET`   | The App client secret.                                      |
| `GITHUB_APP_PRIVATE_KEY_PATH` | Path to the private key, mode `0600`.                       |
| `GITHUB_APP_INSTALLATION_ID`  | Optional. Integrations finds the installation when omitted. |

You can instead save the App in Workspace › Integrations, where Paws stores it encrypted. Each variable that is set wins over the saved value, and Settings shows that field as read-only. When `GITHUB_APP_PRIVATE_KEY_PATH` is set, Paws reads the key only from that path. If that file is missing or isn't a valid private key, GitHub access stops and Paws doesn't use the saved key. Paws imports an older `~/.paws/secrets/github-app.json` and `github-webhook` once, on its first start without a saved App.

Paws needs no GitHub credential besides the App.

## Integrations

[Install the GitHub plugin](plugins.md#install-our-plugins), start Paws, sign in as a workspace admin, and open **Workspace > Integrations**.

1. Select **Continue with GitHub** and authorize the App.
2. If the App needs repository access, choose **Choose repositories on GitHub**, select the repositories on GitHub, then return to Paws and refresh the list.
3. Check the Linear teams that can use each repository. A repository can match several teams. Without Linear, there are no teams: check the repositories every member can work on.
4. Choose **Save repository access**.

Installing the App on an organization is done on GitHub by an organization owner. Once it is installed, a Paws admin connects GitHub, first time or later, without being a GitHub organization admin: the picker lists every repository on the installation that their GitHub account can read. Setup checks that the account can read each chosen repository, that the App is installed and not suspended on the repository and that GitHub issues the App a token for it. A refused save names the cause, such as `Your GitHub account can't read acme/widgets.`

Once the workspace maps a repository, a Paws admin changes repositories without signing in to GitHub. The picker then lists the App installation's repositories, except archived and disabled ones, from a list Paws keeps in memory: it reads it on the first request after a start, again every 10 minutes, and right away when an `installation` or `installation_repositories` webhook arrives. A save checks that each repository is in that list, that the App is installed and not suspended on it, and that GitHub issues the App a token for it, such as `The GitHub App is not installed on acme/widgets, or the installation is suspended.` for one that isn't.

Paws keeps App credentials and temporary authorization tokens on the server. Integrations links back to this picker.

## Check the setup

Workspace › Integrations shows the prerequisite checks under Prerequisites. These are the GitHub checks:

| Check                     | Passes when                                                                 |
| ------------------------- | --------------------------------------------------------------------------- |
| `github-app`              | The App ID and a private key at mode `0600` or `0400` are configured.       |
| `github-app-installation` | The App is installed on `github.repo` and the installation is active.       |
| `github-app-push`         | Paws can mint a write token for that repository with the App's grants.      |
| `github-rate`             | The installation has at least 100 core REST calls left.                     |
| `github-app-events`       | The App subscribes to every webhook event Paws acts on, including comments. |
| `github-webhook`          | A signed GitHub webhook delivery has arrived. Shown once one is expected.   |

Each failing check prints one fix.

## Credit link

Every commit is authored and committed by the App bot. To be credited, a member links a GitHub identity once in **Settings > Account > GitHub credit**:

1. Check the consent box for public commit and pull request credit.
2. Select **Link GitHub identity** and approve the App on GitHub.

Until the GitHub App is configured on the server, the section shows that prerequisite and **Refresh attribution** instead of the consent box.

When that member delegates an issue, each commit of the run carries one `Co-authored-by: <name> <id+login@users.noreply.github.com>` trailer with their GitHub noreply address, and the pull request body credits their GitHub login. Paws reads the stored link at run start and makes no Linear or GitHub request for it. Work started in Paws has no Linear delegator and credits the person who started it the same way: their linked identity, or else the GitHub account they signed in to Paws with. A member who has not linked and did not sign in with GitHub, or who revoked the link with **Revoke attribution consent**, gets no trailer, and the run starts without waiting. The link also decides whose pull request feedback Paws follows: a review or comment reaches the agent only from a linked member who can push to the repository ([Ignored PR comments](configuration.md#merging)). The runner refuses a candidate whose new commits are not authored by the App bot or whose trailers differ from the run's credit.

### Open pull requests as me

The same section has an **Open pull requests as me** box, off by default. Checking it runs the same App authorization again. Paws then keeps the user token, the refresh token and their expiry times from that exchange, sealed in `~/.paws/secrets` next to the envelope key. The file is tied to the member and to the verified GitHub id. The tokens never go into the database, a log line or an agent or runner environment. Paws refreshes the user token when it has less than five minutes left. Paws deletes the stored tokens when the member unchecks the box or revokes attribution. It also deletes them when GitHub refuses a refresh, the stored file is damaged, or the linked GitHub id changes. Relinking without the box keeps them. A GitHub outage or rate limit during a refresh keeps them too, and the next call tries again. If GitHub answers a link or a refresh with tokens Paws cannot read, the GitHub identity is still linked but no tokens are kept, and the box shows unchecked.

When the member who delegated the issue has the box checked and a usable token, Paws creates that issue's pull request with their token, so GitHub shows it as opened by them with Paws. Only opening the pull request uses it. Pushing, title and body updates, comments, review requests, CI reruns, reviews and merging keep the App token. Paws does not ask the member to review a pull request they opened. If GitHub refuses the member's token with 401, 403 or 404, for example because the member cannot reach the repository, the App opens the pull request and the Linear session gets one line: "Opened as Paws: GitHub refused <login>'s token (<status>)." A delegator without the box, without a linked GitHub account, or whose token can't be refreshed gets a pull request opened by the App.

## Screenshots on the pull request

Pull requests include the latest images counted by Closeout, up to 20 images of at most 10 MB each. Videos and larger images link back to Paws. Images stored in GitHub are visible to people with repository read access. Do not delete `refs/paws/evidence`, which older pull request images rely on.

## Webhook deliveries

GitHub deliveries let Paws react to CI results and reviews promptly. Workspace > Integrations shows the last delivery. If delivery stops, check the App's webhook configuration and the Paws service's reachability.
