# Install a new Paws

This guide sets up an empty Paws where people sign in with GitHub, from a commit of this repository to the first pull request. To use Paws alone on one computer without GitHub, follow [Run Paws on your own](standalone.md) instead.

A new Paws takes nothing over from an earlier one. If you have none, start at [Install Paws](#install-paws).

## Shut down an earlier Paws

Paws deletes only the VMs in its own database. A VM that is left when the earlier Paws stops keeps running, and you keep paying for it.

1. Start no new work. Finish or cancel everything on the Issues page.
2. On GitHub, merge or close the pull requests that this Paws still has open, and delete its `paws/…` branches. A new Paws counts from `PAWS-1` again, and an issue from a tracker keeps its key, so new work can get the name of an old branch. It fails if that branch has an open pull request, and can pick up the old commits if it has none.
3. In **Workspace › Integrations**, disconnect Jira, so that it stops sending to this Paws. Disconnect Linear too if the earlier installation allows it.
4. In **Workspace › Issue VMs**, set **Sleeping VMs** to **Deleted after 1 hour**. Wait until **Issue VMs in use** lists nothing, or only failed VMs.
5. In the account of each provider that you used, check that no VM of this Paws is left, and delete what is. VM names start with `paws-`, and the names of Boat snapshots that Paws made start with `paws-runner-`. At Hetzner, also delete the project's firewall and IP addresses that Paws made. Every Paws uses the same names. If another Paws uses the account, delete only what you know belongs to this one. On your own VM host, `systemctl list-units 'paws-issue-vm@*'` must list nothing.
6. Stop the earlier Paws, and make sure that it doesn't start again with the computer. For a package installation, that is `sudo systemctl disable --now paws.service`.

The new Paws can't share these with an earlier one:

| Shared by both        | What goes wrong                                                          | For the new Paws                                                                                       |
| --------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| GitHub App            | It sends webhooks to one address, and both would act as the same bot.    | Create a new App. Or change the webhook and callback addresses of the old one after the steps above.   |
| Linear app            | It sends webhooks to one address, and both would start the same issues.  | Create a new app. Or change the addresses of the old one after the steps above.                        |
| Hetzner project       | Paws expects a project that no other Paws uses.                          | Use a new project.                                                                                     |
| VM host               | A machine belongs to one Paws, which stops the VMs that it doesn't know. | Use a computer that never had a runner. Setting up the disks stops when it finds an earlier disk pool. |
| `PAWS_HOME`, database | The new Paws would open the old data.                                    | Use a new folder or an empty database.                                                                 |

VM names never clash, because each contains an ID of its own.

## Install Paws

Install Bun 1.4.4 or newer and Git on the computer that will run Paws. Clone this repository, check out the commit that you want, then install the dependencies and build the dashboard. All commands in this guide run from the repository folder.

```sh
git clone https://github.com/pmdroid/paws-app.git && cd paws-app
git checkout <commit>
bun install --frozen-lockfile
bun run build:dashboard
```

Choose the address that people open, such as `https://paws.example.com:8787`. It must use HTTPS. The browsers of the people who sign in must reach it, and GitHub must reach `/webhooks/github` on it. Your VMs must reach it too, and the runner port, 8788 below.

Create a [GitHub App](github-app.md#create-the-app) for that address, with its three callback addresses, its webhook and a private key. Install it on the repositories that Paws will work on.

Save the settings as `~/paws.env`:

```sh
PAWS_PUBLIC_DASHBOARD=1
PAWS_PUBLIC_URL=https://paws.example.com:8787
PAWS_HOST=0.0.0.0
PAWS_PORT=8787
PAWS_TLS_KEY_PATH=/home/you/paws-tls/tls.key
PAWS_TLS_CERT_PATH=/home/you/paws-tls/tls.crt
PAWS_RUNNER_HOST=0.0.0.0
PAWS_RUNNER_PORT=8788
```

- Run `chmod 600` on this file and the TLS key. Paws refuses to start when other users can read the TLS key.
- Paws keeps its data in `~/.paws`. If an earlier Paws used that folder, set `PAWS_HOME` to the full path of a new one, such as `/home/you/.paws-new`. For a database of your own, set `PAWS_DATABASE_URL` as in [Postgres](postgres.md).
- Behind a proxy that ends HTTPS, see [Behind a proxy](workspace-access.md#behind-a-proxy).
- If only your tailnet reaches Paws, see [Paws reachable only on Tailscale](create-vm.md#paws-reachable-only-on-tailscale).

Start Paws:

```sh
bun --env-file="$HOME/paws.env" run paws
```

It is ready when it prints `Paws is ready for its first admin.` If your hosting provider restarts programs that fail a check, let it check only that the port accepts connections. `/health` is for alerts: it answers 503 when something needs a look, for example when GitHub has sent no webhook for an hour. A restart doesn't fix that.

## Install plugins

Paws comes with no plugins. It needs the GitHub plugin to change code, open pull requests and merge them, and at least one coding agent to work: Claude, Codex or OpenCode. Changes to code need a reviewer too: a second agent, or another model of the same one. You [choose both in a file](#choose-the-agents). It also needs [somewhere to run](#give-paws-somewhere-to-run), such as Boat. A tracker is optional: without one, work starts from **New work** in the dashboard. The other plugins in this repository are up to you.

1. Stop Paws with Ctrl+C. The built-in database takes no plugin while Paws runs.
2. Name the folder of each plugin that you want. Paws builds each one into a file and installs it. For GitHub, Boat, Claude and Codex without a tracker:

   ```sh
   bun --env-file="$HOME/paws.env" run paws plugin install packages/plugin-github packages/plugin-boat packages/plugin-claude packages/plugin-codex
   ```

3. Start Paws again with the same command as before.

You can also do this [on the Plugins page](plugins.md#install-our-plugins) after you sign in: select **Install** next to each plugin, then **Restart Paws** once. Signing in with GitHub works before its plugin is installed. To install on another computer than the one you build on, make the files with `bun run paws plugin pack <folder>` at the same commit and [choose them on the Plugins page](plugins.md#install-a-plugin-from-a-file) after you sign in.

## Sign in

While Paws runs, open a second terminal in the repository folder:

```sh
bun --env-file="$HOME/paws.env" run paws setup-link
```

Open the private link, [enter the GitHub App credentials](github-app.md#configure-paws) in the browser and sign in with GitHub. The first person who does is the admin, and the link stops working. If you ever can't sign in, [make an admin link](workspace-access.md#when-nobody-can-sign-in).

Then set up the rest in the dashboard:

1. In **Workspace › Integrations**, connect GitHub and choose the repositories. Before Paws changes code in one, it needs [`.agents/paws.yaml`](#choose-the-agents) and a [Closeout policy](closeout-policy.md) in `.agents/closeout.yaml` on its main branch.
2. In **Settings › Agent accounts**, add an account for each agent that you installed.

## Choose the agents

Paws takes its agents from files, not from a setting in the dashboard. For Claude as the implementer and Codex as the reviewer, both files can hold the same text:

```yaml
version: 1
agents:
  implementer:
    agent: claude
  reviewer:
    agent: codex
```

1. Save it as `~/.paws/paws.yaml` on the computer that runs Paws, or as `paws.yaml` in your `PAWS_HOME`. Work without a repository uses it: questions, plans and files. It needs no restart.
2. Commit it as `.agents/paws.yaml` on the main branch of each repository where Paws changes code. That file can hold [more settings](closeout-policy.md#configure-a-repository-in-agentspawsyaml).

To set a model or an effort, or to use only one agent, see [Choose the agents in paws.yaml](configuration.md#choose-the-agents-in-pawsyaml). Overview lists this step until the first file is there. Work that finds no agents, or one that isn't installed, waits and says what to change.

## Give Paws somewhere to run

Work runs in VMs. Set up one of these:

- **Boat:** [install its plugin](#install-plugins), `packages/plugin-boat`. Boat's trial plan doesn't work with Paws, and zero data retention must be off in the Boat account. Then save a [key](create-vm.md#boat) on the Boat page under **Workspace › Plugins**.

  You don't need to make a snapshot. The first VM installs the runner itself, which takes a few minutes. Paws then [makes its own snapshot](create-vm.md#issue-vms), with the runner and your agents in it. For that it starts two small VMs, one after the other, and deletes both. Boat bills their time, at $0.018 an hour for each VM when Paws last checked its prices on December 6, 2026.

- **exe.dev:** [install its plugin](#install-plugins), `packages/plugin-exe-dev`. Then save a [token that may also run `share show`](create-vm.md#give-paws-an-exedev-token) on the exe.dev page under **Workspace › Plugins**.
- **Hetzner Cloud:** [install its plugin](#install-plugins), `packages/plugin-hetzner`. Then follow [its steps](create-vm.md#hetzner-cloud-issue-vms) with a project of its own.
- **Your own computer with KVM:**
  1. On that computer, install the [host tools](standalone.md#what-you-need) and clone this repository at the same commit.
  2. [Build and check the base disk](../deploy/issue-vm/README.md#build) there. It gets the runner that this Paws needs.
  3. [Add the computer](runner-enrollment.md#add-the-host) in **Runners**.
  4. Set up [the disks](../deploy/issue-vm/README.md#disks) and [the VMs](../deploy/issue-vm/README.md#vms) on it as root.
  5. Run `sudo systemctl restart paws-runner.service`, then select **Refresh runners** and **Turn on** in **Runners**.

Once cloud VMs have cost $50 in a month, Paws starts no new ones for work. The two VMs for the Boat snapshot don't count. To change the limit, open **Workspace › Issue VMs** and set **Monthly limit**.

## Check that it works

1. **Integrations:** in **Workspace › Integrations**, no check under **Prerequisites** is missing. The one for GitHub webhooks passes after the first delivery. Push a commit to a chosen repository to cause one.
2. **A question:** select **New work**, choose **Answer a question** and start it without a repository. A VM appears in **Workspace › Issue VMs**, and the answer appears on the page of the work.
3. **A change:** start a small code change in one repository. Paws opens a pull request for it.
4. **The VMs:** after the work is finished, its VM goes to sleep and is deleted a few seconds later. Then it is gone from **Issue VMs in use** and from your provider's account.

## Add Linear later

1. In **Workspace › Plugins**, select **Install** next to Linear, then **Restart Paws**.
2. Create an OAuth app in Linear and [connect it](setup-without-an-issue-source.md#connect-linear-later) in **Workspace › Integrations**.
3. In **Settings › Your account › Tracker accounts**, link your own Linear account. Paws starts issues only for people who did.

Everyone still signs in with GitHub, and the work that Paws already has stays as it is.
