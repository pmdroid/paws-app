# Run Paws on your own

A standalone Paws runs on one Linux computer for one person. It needs no Paws account, no GitHub App and no Linear workspace, though you can add [Linear](#work-from-linear) and [GitHub](#work-with-github): you open the dashboard, install the plugin of one coding agent, sign that agent in, and Paws changes code in a copy of a [folder on the computer](#work-on-a-folder-of-this-computer). Once you accept a finished change, Paws adds it to the folder as a new branch. Each piece of work runs in an issue VM on the same computer. Changes and transcripts stay in Paws's own folder.

[What a standalone Paws can't do yet](#what-a-standalone-paws-cant-do-yet) lists the limits. To check a whole installation step by step, use the [checklist](#check-the-installation) at the end.

## What you need

- A computer with Ubuntu 24.04, `amd64` or `arm64`, root access and a working `/dev/kvm`.
- By default Paws keeps 4 CPUs and 8 GB of memory for the host and gives each issue VM 2 CPUs and 4 GB. Two VMs at once need 8 CPUs and 16 GB that the system reports as usable, three need 10 CPUs and 20 GB. A computer sold with 16 GB reports a little less, so there keep less for the host. You choose the size of a VM when you add the machine, and what the host keeps later in **Workspace › Virtual machines**.
- Free disk space for the VMs: 150 GB is enough for three.
- A browser on that computer, or on another device of your tailnet ([Open Paws on your own computer](workspace-access.md#open-paws-on-your-own-computer)). On a server without Tailscale, forward the same port over SSH: `ssh -L 8787:127.0.0.1:8787 <server>`, then open `http://127.0.0.1:8787`.
- An account for one coding agent: Claude, Codex or OpenCode.

Install the host tools:

```sh
sudo apt-get update
sudo apt-get install -y curl git jq openssl unzip qemu-utils dosfstools mtools nftables openssh-client polkitd
```

## Install Paws

1. Install Bun 1.4.4 or newer, clone this repository, then install dependencies and build the dashboard. The commands in this guide run from the repository folder.

   ```sh
   bun install
   bun run build:dashboard
   ```

2. Download the three files of [Build without GitHub](../deploy/issue-vm/README.md#build-without-github) for your computer into `/srv/paws-files`.

These downloads, and Bun's own installer, are the only steps that use GitHub. Everything after them works with GitHub and Linear blocked.

## Make a certificate for the issue VMs

The dashboard listens on `127.0.0.1` unless `PAWS_HOST` names another address for your tailnet. The computer and its issue VMs reach Paws through another address, which needs HTTPS. Use the computer's own network address, `192.168.1.20` here. An issue VM can't read the computer's `/etc/hosts` and asks public DNS for names, so an address works where a name of your own like `paws.home.arpa` wouldn't. Don't use `127.0.0.1` or `127.0.1.1`: an issue VM can't reach those. Give the computer a fixed address, or make a new certificate when the address changes.

To skip the certificate, use plain HTTP for that address instead: in [Start Paws](#start-paws), set `PAWS_RUNNER_ENROLLMENT_URL=http://192.168.1.20:8789` and leave out the three lines that name `paws-tls`. The runners' tokens and the agents' sign-ins then cross your network unencrypted ([Plain HTTP](runner-enrollment.md#plain-http)).

Make a private CA and a certificate for that address:

```sh
mkdir -m 700 ~/paws-tls && cd ~/paws-tls
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \
  -keyout ca.key -out ca.crt -subj "/CN=Paws private CA" \
  -addext "keyUsage=critical,keyCertSign"
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
  -keyout runner.key -out runner.csr -subj "/CN=192.168.1.20"
printf 'subjectAltName=IP:192.168.1.20\nextendedKeyUsage=serverAuth\n' > runner.ext
openssl x509 -req -in runner.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
  -days 365 -extfile runner.ext -out runner.crt
chmod 600 ca.key runner.key
```

The certificate lasts a year. Make a new one with the last two `openssl` commands and restart Paws before it runs out.

## Start Paws

Save these settings as `~/paws.env`, with your own folder in the last three lines:

```sh
PAWS_SIGN_IN=local
PAWS_RUNNER_ENROLLMENT_HOST=0.0.0.0
PAWS_RUNNER_ENROLLMENT_PORT=8789
PAWS_RUNNER_ENROLLMENT_URL=https://192.168.1.20:8789
PAWS_TLS_KEY_PATH=/home/you/paws-tls/runner.key
PAWS_TLS_CERT_PATH=/home/you/paws-tls/runner.crt
PAWS_RUNNER_CA_PATH=/home/you/paws-tls/ca.crt
```

[Open Paws on your own computer](workspace-access.md#open-paws-on-your-own-computer) and [A private enrollment address](runner-enrollment.md#a-private-enrollment-address) explain them. Start Paws from the repository folder, as your own user:

```sh
bun --env-file="$HOME/paws.env" run paws
```

Open `http://127.0.0.1:8787`. An empty Paws opens on **New work** without asking for an account. To restart Paws, select **Restart Paws** under **Workspace › Plugins**, or stop it with Ctrl+C and run the same command. After you change `~/paws.env`, use Ctrl+C. Everything it stores is in `~/.paws`, so back that folder up while Paws is stopped.

## Add this computer as the machine

1. In Paws, open **Runners**, select **Add a machine**, enter a name, then select **Create command**.
2. Run the command on this computer within ten minutes. It installs the newest runner from `https://get.paws.boo` and connects it.
3. Make this computer a VM host. This builds the base disk that every issue VM starts from, which takes a while and downloads Ubuntu packages, and restarts the runner. If the computer runs Docker, let its firewall forward `pawsimg0` first ([Build](../deploy/issue-vm/README.md#build)).

   ```sh
   sudo PAWS_IMAGE_FILES=/srv/paws-files /opt/paws-runner/bin/paws-runner runner vm-host init --build
   ```

4. Add the network rules of [Network for microVMs](../deploy/issue-vm/README.md#network-for-microvms), with the line that opens port `8789`, because Paws runs on this computer. Without them a VM can't enroll.
5. In **Runners**, select **Refresh runners**, then **Turn on**. A new machine stays paused until you do.

Keep Paws and the runner on releases that belong together. A Paws that is newer than the newest runner in the package repository can fail at step 2 with apt's `Conflicting values set for option Signed-By`. When you publish your own releases, publish the runner before the dashboard, or together with it.

## Install one agent and sign it in

A new Paws has no coding agent. Open **Workspace › Plugins**, select **Install** next to Claude, Codex or OpenCode under **Available**, and [choose the provider](plugins.md#choose-the-provider-of-an-agent) that runs its models, such as Anthropic for Claude. Paws [builds both plugins](plugins.md#install-our-plugins) from the repository folder that it runs from and starts them.

Then open **Settings › Agent accounts** and sign in with a plan or save an API key. For the Claude plan, run `claude setup-token` and paste the token. The plans for Codex and OpenCode show a code to enter in the browser. One agent is enough: a second model of it can review its changes. Paws stores the sign-in encrypted and gives it only to the issue VMs that work for you, which keep it in memory.

## Choose your agents

Paws takes its agents from the folder that it changes, from a file named `.agents/paws.yaml`. This one is for Claude alone, with a second Claude model as the reviewer:

```yaml
version: 1
agents:
  implementer:
    agent: claude
  reviewer:
    agent: claude
    model: claude-sonnet-5-6
vm:
  providers: [host]
```

`vm.providers` says [where the work's VMs run](create-vm.md#choose-providers-for-a-repository). `host` is the VM host that you set up on this computer, and without the list work waits.

You commit the file in [the next step](#work-on-a-folder-of-this-computer). A change to it applies to new work once it is committed, without a restart. [Choose the agents in paws.yaml](configuration.md#choose-the-agents-in-pawsyaml) lists what you can set.

## Work on a folder of this computer

Paws can work on a Git repository that is on the same computer. It makes its own copy of one branch and works there. It writes to your folder only when you accept a change, and then it adds one new branch.

1. Commit two files to the branch: `.agents/paws.yaml`, which [names the agents and the VM host](#choose-your-agents), and a [Closeout policy](closeout-policy.md) in `.agents/closeout.yaml`. Work on code waits until the branch has both.
2. Open **New work**. Under **Folders on this computer**, select **Choose a folder**. The list starts in the home folder of the user that Paws runs as. Select a name to open that folder, or **Up** to leave it.
3. Folders marked **Git folder** hold a repository. Select **Use** next to one, and Paws adds it and chooses it as the repository of the new work. If Paws can already see that it can't use a Git folder, the list says why.

Paws takes the branch that is checked out. For another one, enter its name under **Branch** before you select **Use**. Hidden folders aren't in the list, and it shows at most 500 folders at a time. A network or shared disk is marked, and Paws looks inside only when you open it. Links to such a disk aren't in the list. For any other folder, enter its full path and select **Add folder**.

Paws has another agent or model review each change: the reviewer in the folder's `.agents/paws.yaml`. Paws installs an agent that the file names if it is one of [our own](plugins.md#plugins-that-paws-installs-itself), and you sign in to each. Without the file, or with an agent in it that Paws can't install, the work waits and says what to change. Paws doesn't write the file for you.

4. Describe the change and select **Start work**. The first work takes longer, because Paws starts a VM for it.

You can have 2 issue VMs at once, so a third piece of work waits until one is free. **Settings › VM costs** shows how many are in use. To change that, open **Workspace › Virtual machines** and set **Each member**. New work can also start in a VM that finished earlier work of yours and is asleep. Transcripts are stored encrypted in `~/.paws/runner-transcripts`. Open one from the work's page.

What you can rely on:

- **Only committed work is copied.** Changed, staged and new files stay out until you commit them. Paws reads new commits of the branch each time work starts.
- **What you have stays as it is.** Paws changes none of your files, branches and settings, and starts none of the programs that the folder's Git settings and hooks name.
- **The path stays in Paws.** Runners, agents, transcripts and logs see the folder's name, never where it is. The list to choose from shows folders, never files, and only on the dashboard of a Paws that runs without sign-in. Everyone with an account on this computer can open that dashboard, and so can the devices of your tailnet if you opened Paws to it. There they can see the names of your folders too.

Commits that Paws makes there have the author `Paws <paws@paws.invalid>`.

**Remove** takes a folder off the list. No new work can start on it, and work that already uses it goes on with Paws' copy. Accept finished changes before you remove a folder. Later you can add the same folder again and then accept them.

Paws refuses a folder that it can't copy safely and says why. It checks this again before each use, and the folder works again once you remove the cause:

| Paws refuses                                             | What helps                                                                           |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| A folder without its own `.git` directory                | Give the top folder of a normal clone, not a bare repository or a linked worktree    |
| Links to other places inside `.git`, or borrowed objects | Make a full clone, without `--shared` or `--reference`                               |
| A shallow or partial clone                               | Make a full clone                                                                    |
| A branch with submodules or Git LFS files                | Choose a branch without them                                                         |
| `include`, `includeIf` or `hook` in `.git/config`        | Move these settings to your own `~/.gitconfig`                                       |
| Replaced commits, or a repository format it can't read   | Remove the replacements, or clone the repository in Git's default format             |
| A folder of another user                                 | Run Paws as the user that owns the folder                                            |
| A damaged or very large repository                       | Repair it with a new clone. Paws reads at most 2 million files and folders in `.git` |

If Paws runs in a container, it sees only folders that are mounted there. Choose the folder where it is inside the container. Paws can work on a folder that is mounted read-only, but to accept a change it must be able to write there, as the user that owns the folder.

### Review and accept a change

When work on a folder is finished and its final checks passed, its page shows **Change to** the folder: the commits, the files and the changed lines. Characters that you couldn't see otherwise are written out, like `[U+202E]`.

- **Accept as a new branch** adds one branch to your folder, at exactly the last commit that the page shows. Your open branch, your files and work that isn't committed stay as they are. Look at the branch with `git log <branch>`, and merge it like any other branch.
- **Ask for more work** starts new work that goes on from this change. You then review both together. The first change can still be accepted on its own.

Work that waits for this work starts once you accept the change, usually within a minute.

Paws writes nothing and says why when:

| Paws says that                         | What helps                                                                                                                    |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Your branch has new commits            | Ask for more work. The agent brings the new commits in, and the final checks run again                                        |
| The name is taken, or Git can't use it | Choose another name. A branch `labels` and a branch `labels/new` can't exist together                                         |
| The page showed an older state         | Read the change again, then accept it                                                                                         |
| A lock file is there                   | Wait until the other Git program is done. If none is running, delete the file that Paws names. Paws never deletes a lock file |
| It can't write to the folder           | Let the user that runs Paws write in `.git`                                                                                   |
| The folder can't be used any more      | Remove the cause, as in the table above                                                                                       |

Accepting twice is safe. If Paws or the computer stops while it writes, Paws finds out after the restart whether the branch is there.

Good to know:

- Paws brings the commits into the folder before it adds the branch. If the last step is refused, they stay there unused, and Git cleans them up by itself after some time.
- Paws checks the folder right before it writes. A program that runs as you could still swap the folder in that moment. Don't use a folder that programs you don't trust can change.

## Work from Linear

Delegate an issue to Paws in Linear, and it starts work on a [folder of this computer](#work-on-a-folder-of-this-computer). Only your own issues start work: Paws stays open without sign-in for you alone, and refuses anyone in Linear who isn't linked to you.

1. Add at least one folder under **New work**, as [above](#work-on-a-folder-of-this-computer).
2. Open **Workspace › Plugins**, select **Install** next to Linear under **Available**, and [restart Paws](#start-paws).
3. In Linear, open **Settings › API** and create an OAuth application. You need to be an admin of the Linear workspace. The callback URL is the address where you open Paws, followed by a fixed path:

   ```text
   http://127.0.0.1:8787/api/settings/issue-sources/linear/callback
   ```

   If you open Paws at its MagicDNS name, start with `https://<full-magicdns-name>:8787` instead.

4. In **Workspace › Plugins › Linear**, save the app's client ID and client secret, and select **Connect**. Approve Paws in Linear.
5. Open **Settings › Connections**, select **Link your account** under Linear, and sign in with your own Linear account. Until you do, Paws starts nothing and adds a link to this page to the issue instead.

Paws now checks Linear for new issues by itself. To have them arrive at once, [let webhooks in](#let-webhooks-in).

With one folder, Paws works there. With several, it asks in the Linear session which one to use, and you answer with its name. The finished change waits on the work's page, where you [review and accept it](#review-and-accept-a-change). Follow the work in the Linear session or on its page in Paws. Paws adds a link to that page only when `PAWS_PUBLIC_URL` is set.

Other people in your Linear workspace can't start work, answer Paws or stop it by message. They can still change the text of an issue you delegated, close it or take Paws off it. Paws follows that, also before the work has started, so delegate only issues where you trust the people who can edit them.

## Work with GitHub

Paws can also work on your GitHub repositories and open pull requests there. It can start work from GitHub Issues too. It still opens without sign-in, for you alone.

1. Open **Workspace › Plugins**, select **Install** next to **GitHub** under **Available**, and next to **GitHub Issues** if you want it. Then [restart Paws](#start-paws).
2. On GitHub, [create a GitHub App](github-app.md#create-the-app) with the permissions and events listed there, and with **Issues** events for GitHub Issues. Under **Where can this GitHub App be installed?**, keep **Only on this account**. The two callback URLs start with the address where you open Paws. You don't need the one for sign-in:

   ```text
   http://127.0.0.1:8787/auth/github-app/callback
   http://127.0.0.1:8787/auth/github-attribution/callback
   ```

   If you open Paws at its MagicDNS name, start with `https://<full-magicdns-name>:8787` instead.

3. For the webhook, first [let webhooks in](#let-webhooks-in). The webhook URL is `https://<full-magicdns-name>/webhooks/github`, and you choose the webhook secret yourself. Without webhooks, turn **Active** off and still make up a secret, because Paws asks for one. Paws then checks CI and merges only about every 15 minutes, comments and reviews on a pull request don't reach the agent, and nothing starts from GitHub Issues.
4. Open **Workspace › Plugins › GitHub** and select **Set up GitHub App**. Enter the App ID, client ID, client secret, private key and webhook secret, and save.
5. On the same page, select **Sign in with GitHub**, install the App on your repositories, choose the ones Paws can work on, and save. Each needs `.agents/paws.yaml` and a [Closeout policy](closeout-policy.md) on its main branch before Paws changes code.
6. Open **Settings › Connections** and select **Link GitHub account** under **GitHub**. Paws knows you on GitHub only through this link.
7. For GitHub Issues, select **Edit** next to each repository under **Workspace › Plugins › GitHub Issues**, turn on **Take issues**, save and restart Paws.

Now choose a repository in **New work**, or add the label `paws:start` to one of its open issues.

Only you count on GitHub, also in a public repository. An issue starts work when your linked account adds the label, and pull request comments reach the agent only from that account. It needs write access to the repository. If you remove the link, nothing from GitHub starts work or reaches the agent. The text of an issue does reach the agent, whoever wrote it, so read an issue before you add the label. Its author, and people who can manage issues in the repository, can close it, and that stops the work. Bots that you list as `merge.review_apps` in the repository's `.agents/paws.yaml` are heard too.

## Let webhooks in

Linear and GitHub can only send webhooks to a public address, and the dashboard must never have one: whoever reaches it is its owner. So Paws takes webhooks on a second port, which answers nothing else and refuses every delivery without a valid signature. [Tailscale Funnel](https://tailscale.com/kb/1223/funnel) makes that port public.

1. Add two lines to `~/paws.env`, with your computer's name in Tailscale, and restart Paws:

   ```sh
   PAWS_WEBHOOK_PORT=8790
   PAWS_WEBHOOK_URL=https://<full-magicdns-name>
   ```

2. Point the Funnel at that port. The first time, Tailscale asks you to allow Funnel for your tailnet:

   ```sh
   tailscale funnel --bg 8790
   ```

3. **For Linear**, copy the **Webhook URL** in **Workspace › Plugins › Linear**. In the Linear app's settings, turn on webhooks, paste the address, and choose **Agent session events**, **Issues**, **Comments** and **Inbox notifications**. Then copy the app's webhook signing secret into **Webhook signing secret** in Paws and save.
4. **For GitHub**, copy the **Webhook URL** in **Workspace › Plugins › GitHub**. Open the GitHub App's settings, turn on **Active** under **Webhook** and paste it. Use the webhook secret that you entered in Paws.

Never point the Funnel at `8787`, the dashboard's port. Paws refuses what comes through a Funnel there, but only the webhook port is made for it. Don't use `tailscale funnel --tcp` either: it hides that a request came from outside.

`tailscale funnel status` shows what is public. `tailscale funnel --bg 8790 off` closes it again, and Paws goes back to checking Linear by itself. The webhook port listens only on `127.0.0.1`, so nothing reaches it without the Funnel. If the Funnel uses another public port, `8443` or `10000`, add it to `PAWS_WEBHOOK_URL`. A [Cloudflare Tunnel](webhook-address.md#let-only-the-webhooks-in) works in place of the Funnel.

## What a standalone Paws can't do yet

- Change a branch that you already have. An accepted change always becomes a new branch, and you merge it yourself.
- Serve more than one person, or a browser on another computer outside your tailnet. There are no invites.
- Answer scripts and `curl`: only your own browser gets in, and signed webhooks on [their own port](#let-webhooks-in).
- Turn into a Paws with sign-in, also not by connecting GitHub or Linear. To share Paws with others, set up a new Paws with an empty database and [workspace access](workspace-access.md); the work of this one stays behind.
- Run issue VMs on a computer without KVM, unless you use a [cloud provider](create-vm.md#issue-vms) and it can reach your two HTTPS addresses.

Paws still contacts a few other addresses: the Paws and Ubuntu package repositories, your agent's model provider, and public lists of models. It works when the lists can't be reached.

## Check the installation

To test Paws itself on real Boat and exe.dev, Linear and GitHub accounts, see [Test Paws on real services](../deploy/real-tests/README.md).

Use this list on a clean computer, before you rely on an installation or after an update. Write down the Paws version (`git rev-parse --short HEAD`), the runner version (`dpkg-query -W paws-runner`), the date and the result of every step. Stop at the first step that fails and keep its message.

1. **Block GitHub and Linear.** After [Install Paws](#install-paws), save this as `block.sh` and run it with `bash block.sh`. It blocks the computer and its VMs until the next restart of the computer:

   ```sh
   list=$(mktemp)
   curl -fsS https://api.github.com/meta | jq -r '(.web + .api + .git + .packages + .pages)[]' > "$list"
   for name in github.com api.github.com codeload.github.com raw.githubusercontent.com \
     objects.githubusercontent.com release-assets.githubusercontent.com ghcr.io \
     linear.app api.linear.app; do
     getent ahosts "$name" | awk '{ print $1 }' >> "$list"
   done
   sudo nft -f - <<RULES
   table inet paws_offline {
     set blocked4 { type ipv4_addr; flags interval; auto-merge; elements = { $(grep -v : "$list" | sort -u | paste -sd,) } }
     set blocked6 { type ipv6_addr; flags interval; auto-merge; elements = { $(grep : "$list" | sort -u | paste -sd,) } }
     chain output { type filter hook output priority 0; ip daddr @blocked4 counter reject; ip6 daddr @blocked6 counter reject; }
     chain forward { type filter hook forward priority -10; ip daddr @blocked4 counter reject; }
   }
   RULES
   rm "$list"
   ```

   `curl -I https://github.com` and `curl -I https://api.linear.app` must both fail now, and `curl -fI https://get.paws.boo/apt/paws.gpg` must work.

2. **Open Paws without an account.** [Make the certificate](#make-a-certificate-for-the-issue-vms) and [start Paws](#start-paws) with a new `~/.paws`, adding `2>&1 | tee ~/paws.log` to the start command. The dashboard opens on **New work** and never asks who you are.
3. **Add the machine.** After [Add this computer as the machine](#add-this-computer-as-the-machine), **Runners** shows it online and turned on.
4. **Check the VM host.** `sudo /opt/paws-runner/bin/paws-runner runner vm-host status` shows the marker, `/dev/kvm`, no missing tools, the hypervisor and firmware that match their pins, and a disk folder that exists.
5. **Install and sign in one agent.** Only one account is listed in **Settings › Agent accounts**. Then run `sudo nft list table inet paws_offline` and note the three counters.
6. **Run two changes at once.** Make a new Git folder for this check, with the two files that [Work on a folder](#work-on-a-folder-of-this-computer) asks for, and add it under **New work**. Start two small changes on it: "Add hello.txt with a greeting" and "Add countries.csv with the ten largest countries and their area". `systemctl list-units 'paws-issue-vm@*'` shows two VMs, and each work ends with its change on its page.
7. **Look at both again after a restart.** Restart Paws. The pages show the same changes, at the same commits, and the transcript of each work still opens.
8. **Check that a VM can't reach the dashboard.** Take the VM's slot from its unit name, `paws-issue-vm@<id>-<slot>-<cpus>-<memory>.service`. Start a change in the same folder that has the agent run `curl -sS -m 5 http://<address>:8787/` in its shell and write the output to a file, for `10.199.<slot>.1` and the computer's own network address. None may answer.
9. **Look for the sign-in outside the VM.** With a Claude token, paste it at the first command, which doesn't show it. The others must print nothing, and `0` for the logs:

   ```sh
   read -rs TOKEN
   grep -rlaF -f - ~/.paws ~/paws.log <<< "$TOKEN"
   sudo grep -rlaF -f - /var/lib/paws-runner /var/lib/paws-issue-vm-state /etc/paws-runner <<< "$TOKEN"
   sudo journalctl -b | grep -caF -f <(printf '%s\n' "$TOKEN")
   unset TOKEN
   ```

   Also check that no change, file or transcript shows it.

10. **Check that Paws never tried GitHub or Linear.** Run `sudo nft list table inet paws_offline` again. The two counters under `output` count this computer, Paws and its runner included, and must be the same as after step 5. The one under `forward` counts the VMs, where an agent may try GitHub by itself.
11. **Accept a change to a folder.** Do this with a repository that you know, with a second clone as a backup.
    1. Commit the two files that [Work on a folder](#work-on-a-folder-of-this-computer) asks for. Then change one file without committing it, and add a new file.
    2. In the folder, run `git status --porcelain=v2 --branch > ~/before.txt; git for-each-ref > ~/refs-before.txt`.
    3. Set **Each member** to 1 at once. Add the folder under **New work**, and start two small code changes on it. The second waits for its turn. On its page, under **Edit relationships**, enter the key of the first under **Blockers** and select **Save relationships**.
    4. When the first is finished, read its change on its page, and select **Accept as a new branch**.
    5. In the folder, run `git status --porcelain=v2 --branch | diff ~/before.txt -` and `git for-each-ref | diff ~/refs-before.txt -`. The first prints nothing. The second prints only the new branch, at the commit that the page shows. The second work starts within a minute.
    6. Make a commit on your branch while the second work runs. Accepting its change is then refused, and nothing in the folder changes. Select **Ask for more work**, and accept the result.
12. **Remove the block:** `sudo nft delete table inet paws_offline`.
