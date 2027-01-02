# Test Paws on real services

These commands test Paws on a real VM at [Boat](https://boat.dev) and [exe.dev](https://exe.dev) and in a real Tailscale network, and the last one also with real Linear and GitHub. They use test accounts that hold nothing else. GitHub starts `vm` and `issue` on Boat [each night](#run-them-on-boat-each-night), once their keys are there. Everything else runs on [a test server](#set-up-a-test-server) when you start it. No pull request starts any of them.

| Command                           | What it does                                                         |
| --------------------------------- | -------------------------------------------------------------------- |
| `verify:real vm`                  | Makes one VM, puts it to sleep, wakes it and deletes it              |
| `verify:real vm --agent scripted` | The same, and checks that an agent is installed on the VM            |
| `verify:real issue`               | Follows one issue to its merge, with stand-ins for Linear and GitHub |
| `verify:real linear finished`     | Makes a Linear issue and follows it until its pull request is merged |

Each command runs once at every VM provider that has settings, one after the other, and ends with a result for each. A failure at one provider doesn't stop the run at the next. Add `--on boat` or `--on exe-dev` to use only one.

Each run makes one small VM for at most 30 minutes. That costs about 1 cent at Boat and up to 11 cents at exe.dev.

The agent is a small script, so no run pays for a model. A run prints one line for each step, and the command ends with all results as JSON, without any key. A run stops after 30 minutes and then deletes its VM first. Ctrl+C does the same and starts no further run. If it is killed, a clean-up deletes the VM once it is older than three hours. On the test server it runs every hour, so the VM costs about 7 cents at Boat and 84 cents at exe.dev. A VM that a night leaves behind costs about 10 cents.

## Run them on Boat each night

[The workflow](../../.github/workflows/real-tests.yml) needs no server. At 02:17 UTC it deletes left-over VMs on one of GitHub's computers, and then runs `vm` and `issue` there on the newest `main`. At 07:17 UTC it only deletes left-over VMs. One start waits for the other. A night costs about 2 cents at Boat.

Until step 6 is done, every start ends as skipped, with the name **Could not run on Boat**.

1. Make [Boat's key](#boats-key).
2. Make a Tailscale network that holds nothing else, and turn on MagicDNS. Replace its policy file. GitHub's computer has a new address every night, so the policy names its tag:

   ```json
   {
     "tagOwners": {
       "tag:paws-runner": ["autogroup:admin"],
       "tag:paws-test": ["autogroup:admin"]
     },
     "acls": [{ "action": "accept", "src": ["tag:paws-runner"], "dst": ["tag:paws-test:8791"] }]
   }
   ```

3. Under **Settings > Trust credentials**, create two OAuth clients. A client can only make keys for its own tag:

   - For the VMs: the tag `tag:paws-runner` and the scopes of [Paws reachable only on Tailscale](../../docs/create-vm.md#paws-reachable-only-on-tailscale), step 1.
   - For GitHub's computer: the tag `tag:paws-test` and only the scope **Auth Keys** (`auth_keys`, write).

4. In this repository on GitHub, open **Settings > Environments** and create `real-tests`. Under **Deployment branches and tags**, choose **Selected branches and tags** and add `main`. Otherwise every branch could read the keys.
5. Add these secrets to the environment, not to the repository:

   | Secret                            | Value                                                      |
   | --------------------------------- | ---------------------------------------------------------- |
   | `PAWS_REAL_BOAT_KEY`              | Boat's key                                                 |
   | `PAWS_REAL_BOAT_ACCOUNT`          | The ID of its account                                      |
   | `PAWS_REAL_TAILSCALE_SECRET`      | The client secret for `tag:paws-runner` (`tskey-client-…`) |
   | `PAWS_REAL_TAILSCALE_JOIN_SECRET` | The client secret for `tag:paws-test` (`tskey-client-…`)   |

6. Under **Settings > Secrets and variables > Actions > Variables**, add the repository variable `PAWS_REAL_RUNS` with the value `on`. Any other value turns the nights off again.
7. Open **Actions > real VM runs** and press **Run workflow** for the first run.

After a failure, GitHub emails the person who last changed the schedule, unless they turned that off under **Settings > Notifications > Actions**. The log shows the step that failed and why. Paws' own log is not kept, because everybody can read what a public repository uploads. To see it, run the same command on a test server.

If a run is killed, its VM can stay in the list of the Tailscale network as an offline machine. Remove it there by hand.

## Set up a test server

You need one for exe.dev, for the cases with trouble around the pull request, and for real Linear and GitHub. Use a server with Ubuntu 24.04, 2 CPUs and 4 GB, with [Tailscale](https://tailscale.com/download/linux) signed in to a test tailnet. No other Paws may run on it.

1. Install [Bun](https://bun.sh/docs/installation) 1.4.4 or newer as `/usr/local/bin/bun`. Then add the user and the repository:

   ```sh
   sudo apt-get update && sudo apt-get install -y git curl jq
   sudo useradd --system --create-home --home-dir /var/lib/paws-test --shell /bin/bash paws-test
   sudo install -d -o paws-test -g paws-test /srv/paws-app
   sudo install -d -m 0700 -o paws-test -g paws-test /etc/paws-real
   sudo -iu paws-test git clone https://github.com/pmdroid/paws-app /srv/paws-app
   sudo -iu paws-test sh -c 'cd /srv/paws-app && bun install --frozen-lockfile && bun run build:dashboard'
   ```

2. Follow [Paws reachable only on Tailscale](../../docs/create-vm.md#paws-reachable-only-on-tailscale) for the OAuth client, the tag and the policy rule. Use the test server as `paws` there. In the network of the nightly runs, keep their rule and add `paws:8791` to its `dst`.

3. Save the settings as `/etc/paws-real/real.env`, owned by `paws-test` with mode `0600`. Write the keys only there. To use only one VM provider, leave out the two lines of the other:

   ```sh
   PAWS_REAL_TAILSCALE_SECRET=
   PAWS_REAL_BOAT_KEY=
   PAWS_REAL_BOAT_ACCOUNT=
   PAWS_REAL_EXE_DEV_KEY=
   PAWS_REAL_EXE_DEV_ACCOUNT=
   ```

   [Boat's key](#boats-key) and [exe.dev's key](#exedevs-key) say where the VM providers' keys and accounts come from. Every command first checks that each key belongs to its account, and changes nothing there if it doesn't.

4. Start the hourly clean-up, and look at its first run. At every provider with settings, it deletes the VMs that the tests made and that are older than three hours:

   ```sh
   sudo cp /srv/paws-app/deploy/real-tests/paws-real-clean-up.* /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now paws-real-clean-up.timer
   sudo systemctl start paws-real-clean-up.service
   journalctl -u paws-real-clean-up.service -n 20
   ```

   `clean-up --dry` only shows what it would delete.

### Boat's key

Use a Boat account that holds nothing else. It needs a plan that can turn auto-stop off, and zero data retention turned off. The key needs the scopes `sandbox.create`, `sandbox.read`, `sandbox.update`, `sandbox.stop`, `sandbox.resume`, `sandbox.delete`, `exec`, `network.write` and `account.read`. Boat shows the account's ID for the key. The first line waits until you paste the key and press Enter:

```sh
read -rs BOAT_KEY
curl -fsS -H "Authorization: Bearer $BOAT_KEY" https://boat.dev/api/v1/me | jq -r .user.id
```

### exe.dev's key

Use an exe.dev account that holds nothing else. On a computer that is signed in to it, make a key that reaches only VMs with the tag `paws-test`. It ends after 30 days:

```sh
ssh exe.dev 'ssh-key generate-api-key --label=paws-test --tag=paws-test --exp=30d --cmds="whoami,new,ls,ssh,rm,pause,resume,share show"'
```

The account is the email address that `ssh exe.dev whoami` shows.

What is different from Boat:

- **Which VMs are the tests':** exe.dev doesn't say who made a VM. The tag does, and every command stops before it changes anything if the key shows a VM without it.
- **Kind of VM:** the test Paws asks for standalone VMs, because exe.dev promises sleep only for those. Your own Paws uses the account's shared pool unless you turn on standalone VMs. exe.dev bills them by the second, on top of the plan, and a sleeping one only for its disk.
- **Limits:** exe.dev has no way to ask what the account may still start, so a full account shows only when the VM is made.

## Run one VM's whole life

Open a shell as the test user with `sudo -iu paws-test`, and run all commands below in `/srv/paws-app`:

```sh
cd /srv/paws-app
bun --env-file=/etc/paws-real/real.env run verify:real vm
bun --env-file=/etc/paws-real/real.env run verify:real vm --agent scripted
```

A good run shows `ok` in front of every step and of every provider at the end. Otherwise the line with `failed` says what went wrong, and the first line names the file with Paws' own log.

## Run one issue on a real VM

This needs no Linear or GitHub account, so you can run it as soon as the server is set up:

```sh
bun --env-file=/etc/paws-real/real.env run verify:real issue
```

A new Paws gets an issue, makes a VM for it and starts the scripted agent there. Then it runs the checks, opens the pull request, merges it and deletes the VM. The whole Paws is thrown away afterwards.

- **Real:** Paws and its database, the VM, the released runner on it, the Tailscale network, every Git transfer between Paws and the VM, and the checks.
- **Stand-in:** Linear, GitHub and the agent. The GitHub stand-in keeps the repository on the test server and answers inside the test's own process. Like GitHub, it reports everything that happens in webhooks, Paws' own changes included, and runs the checks of a push unless the pull request conflicts with `main`.

So a good run says nothing about Linear's and GitHub's own sign-in, webhook delivery, rules or limits. Only `linear finished` tests those.

With the name of a case, the same run gets trouble around its pull request:

```sh
bun --env-file=/etc/paws-real/real.env run verify:real issue conflict
```

| Case           | What happens                                                        | With `-stuck` after the name             |
| -------------- | ------------------------------------------------------------------- | ---------------------------------------- |
| `conflict`     | `main` moves, so the draft conflicts and GitHub runs no checks.     | The agent can't resolve the conflict.    |
| `comments`     | A member, a bot and a stranger comment. The stranger's is left out. | Comments keep coming after the last fix. |
| `failed-check` | A check fails, and the agent gets its log.                          | The check stays red after the last fix.  |

A case ends merged, and with `-stuck` as one question to a person. Every case also fails when Paws edits the pull request without changing it, or looks at it again and again. Ordinary CI plays all six without a VM, as `bun run verify:proof pull-request-conflict` and so on.

## Connect Linear and GitHub

This is done once. The test Paws keeps the connections in `PAWS_REAL_HOME`.

1. Make a public GitHub repository for the tests, and push the files of [`test/real/repository`](../../test/real/repository) to its `main` branch. Push them again after an update that changes them, because Paws makes no VM for a repository whose `.agents/paws.yaml` lacks `vm.providers`.
2. Make a Linear workspace for the tests, with one team, and a personal API key of the person who will connect it.
3. Add the rest of the settings. `PAWS_REAL_LINEAR_TEAM` is the team's key, such as `TEST`:

   ```sh
   PAWS_REAL_HOME=/var/lib/paws-test/paws
   PAWS_REAL_LINEAR_KEY=
   PAWS_REAL_LINEAR_TEAM=
   PAWS_REAL_GITHUB_REPOSITORY=owner/name
   PAWS_REAL_WEBHOOK_URL=https://<full-magicdns-name>
   ```

4. Make the webhook port public with `sudo tailscale funnel --bg 8790`. It answers only signed webhooks.
5. Open the test Paws. Forward its port from your own computer with `ssh -L 8787:127.0.0.1:8787 <server>`, and open `http://127.0.0.1:8787`:

   ```sh
   bun --env-file=/etc/paws-real/real.env run verify:real paws
   ```

6. Connect Linear as in [Work from Linear](../../docs/standalone.md#work-from-linear), from step 3. Connect GitHub as in [Work with GitHub](../../docs/standalone.md#work-with-github), steps 2 to 6, and choose the test repository alone. Then add both webhooks as in [Let webhooks in](../../docs/standalone.md#let-webhooks-in), steps 3 and 4. The plugins are installed already.
7. Stop this Paws with Ctrl+C. Only one command can use it at a time.

## Run one issue from Linear to its merge

```sh
bun --env-file=/etc/paws-real/real.env run verify:real linear finished
```

The run refuses to start unless Paws is connected to the workspace of the Linear key and to the test repository alone. A good run ends with these steps, each with `ok`:

- Paws used one VM, and the agent worked one turn.
- Every check passed the first time, and nothing went back or started again.
- GitHub merged one pull request with the commit that Paws accepted, and the new file is on `main`.
- Linear shows the issue as done, with one answered session.
- The VM is gone, in Paws and at the provider.

The run deletes its Linear issue at the end, also after a failure. The merged pull request and its file in `runs/` stay. After a failure, close its pull request by hand.

The run doesn't test reviews: Paws gives them only to the agents that come with it, and the scripted agent isn't one.
