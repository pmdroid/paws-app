# Add a Linux VM host

The apt installer, `deploy/linux/install.sh`, served at `https://get.paws.boo`, installs the runner with `--runner` (without it, it installs the control plane). It adds the Paws apt keyring at `/usr/share/keyrings/paws.gpg` and the `https://get.paws.boo/apt stable main` source. It installs `paws-runner` through apt, or pins `paws-runner=<version>` when a version is supplied. Set `PAWS_RUNNER_DOWNLOAD_BASE` to an HTTPS apt repository base URL to use a mirror. A `paws-runner` or `paws-control-plane` `.deb` installed on its own adds `/etc/apt/sources.list.d/paws.sources` for `https://get.paws.boo/apt` when the host has no Paws source yet. On a host with `dnf` and without `apt-get`, `--runner` stops with an error: there is no runner RPM. Without `--runner`, such a host gets the control plane from the dnf repository at `<base>/rpm`.

The **Add a machine** command runs this installer: see [Add the host](#add-the-host). The installer removes `/etc/apt/sources.list.d/paws.sources` when that file names the same repository, because apt refuses two entries for one repository with different keyrings. Paws does not upgrade runners through the control plane, and nothing upgrades the runner on an issue VM: a VM keeps the runner it was made with until Paws replaces it. Only a VM host takes a new package, as [updating a VM host](#update-a-vm-host) shows. Upgrade Paws before its runners: a runner hands each finished candidate to Paws as an encrypted Git bundle and Paws publishes the branch, so a runner newer than its Paws keeps the commits, retries that handoff and doesn't report the turn.

Enrollment connects a Linux host to your Paws workspace. The runner daemon, the coding agents (Claude, Codex, OpenCode) and the checks all run as one non-root user, `paws-runner`. Read [what an agent can read on its VM](#what-an-agent-can-read-on-its-vm) for what that means. Install the languages, browsers and other tools your repositories need on the VM. Each task receives its own workspace. Run the host commands over SSH on the VM. Paws gives you one command with a single-use token to run on the VM.

Paws uses a VM host to run microVMs for individual issues. Without KVM, use [cloud issue VMs](create-vm.md#issue-vms).

### What an agent can read on its VM

Each issue has a VM of its own, and that VM is what separates one agent from another. Inside it, no second user account protects the runner from the agent:

- An agent can read the VM's token. With it, it can ask Paws at any time during the issue for the sign-ins that Paws gives this VM: those of the agents that implement and review the issue. When whoever pays for the issue has several accounts for such an agent, that is each of them. If a routing rule names an agent that isn't ready, Paws also checks that agent on the VM, with its sign-ins.
- Paws doesn't give the VM sign-ins of other agents.
- A Codex, OpenCode or Google sign-in is on the VM only as an access token that ends by itself, usually within hours. Paws keeps the part that renews it. An API key and a Claude setup token are on the VM as they are.
- An agent can also change its own results, which it can already do through the checks.
- It can't reach another issue or write to a repository.
- When Paws deletes the VM, the VM's token stops working. A sign-in that an agent copied doesn't: an access token works until it ends, and an API key or a Claude setup token works until you revoke it at the provider.

An agent isn't root. It can start and stop turns on its own VM, and no other system service. A VM host runs no agents, so its token and its KVM access stay out of their reach.

## Prepare Paws and the host

Set up [HTTPS workspace access](workspace-access.md) on the Paws machine and sign in as a workspace admin. The first admin creates the workspace by signing in with GitHub through the setup link ([Set up Paws with no issue source](setup-without-an-issue-source.md)).

Runners join and work through the address of the dashboard, `PAWS_PUBLIC_URL`. They need no port or certificate of their own. The machine must reach that address over HTTPS. For a network without certificates, give runners [a plain HTTP address](#plain-http) of their own. Its issue VMs use the same address, but look its name up in public DNS, so a Tailscale DNS hostname works for the host and not for its VMs ([Network for microVMs](../deploy/issue-vm/README.md#network-for-microvms)).

When a runner joins, Paws gives it one token. The runner sends it with every request and keeps it in `/var/lib/paws-runner/token`, which only `paws-runner` can read. On an issue VM the agent runs as that user, so it can read the token too. Paws stores only a hash of it. The token works until you revoke the runner, or, on an issue VM, until Paws deletes the VM.

### A private enrollment address

This address is for Linux hosts and their issue VMs. Cloud VMs use it only when Paws has no network plugin such as Tailscale in use. With one, Paws gives them [its address in that network](create-vm.md#paws-reachable-only-on-tailscale) and also keeps this one.

By default runners use the dashboard's address, so every issue VM that can reach Paws reaches the dashboard. To keep the dashboard on loopback, give runners an address of their own, HTTPS as here or [plain HTTP](#plain-http):

```sh
PAWS_HOST=127.0.0.1
PAWS_RUNNER_ENROLLMENT_HOST=0.0.0.0
PAWS_RUNNER_ENROLLMENT_PORT=8789
PAWS_RUNNER_ENROLLMENT_URL=https://paws.example.lan:8789
PAWS_TLS_KEY_PATH=/etc/paws/runner.key
PAWS_TLS_CERT_PATH=/etc/paws/runner.crt
PAWS_RUNNER_CA_PATH=/etc/paws/runner-ca.crt
```

- `PAWS_RUNNER_ENROLLMENT_HOST` and `PAWS_RUNNER_ENROLLMENT_PORT` (default `8789`) are the bind address and port. This address serves only runners: they join and work through it, and every page and API of the dashboard is a 404 there.
- `PAWS_RUNNER_ENROLLMENT_URL` is the HTTPS or HTTP origin runners use. It becomes `controlPlaneUrl` in the settings Paws gives a runner, so no runner's settings name the dashboard. Set it together with `PAWS_RUNNER_ENROLLMENT_HOST`.
- Neither may be a loopback address, because an issue VM can't reach one, and the URL can't be the dashboard's own `PAWS_PUBLIC_URL`. An issue VM looks the URL's name up in public DNS, not in the host's `/etc/hosts`, so give the name a public DNS record or put an IP address in the URL ([Network for microVMs](../deploy/issue-vm/README.md#network-for-microvms)).
- The address serves the certificate from `PAWS_TLS_KEY_PATH` and `PAWS_TLS_CERT_PATH`. It must cover the host of `PAWS_RUNNER_ENROLLMENT_URL`, and with a public dashboard the host of `PAWS_PUBLIC_URL` too, or Paws refuses to start and names the host and the variable.
- `PAWS_RUNNER_CA_PATH` is the CA certificate to trust when a private CA signed that certificate. Paws puts it in a runner's settings as `serverCa`, where it replaces the system's CAs. Leave it unset with a certificate from a public CA.

With these set, runners work without `PAWS_PUBLIC_DASHBOARD`. A new Paws then opens with `PAWS_SIGN_IN=local` ([Open Paws on your own computer](workspace-access.md#open-paws-on-your-own-computer)). A `SIGHUP` reloads the certificate. A runner refuses to start when its config names another address than the one it joined with, so enroll existing hosts again after switching.

### Plain HTTP

On a local or on-premises network without certificates, the private address can be plain HTTP. Set `PAWS_RUNNER_ENROLLMENT_URL` to an `http://` origin, such as `http://192.168.1.20:8789`, and leave out `PAWS_TLS_KEY_PATH`, `PAWS_TLS_CERT_PATH` and `PAWS_RUNNER_CA_PATH`. Paws refuses `PAWS_RUNNER_CA_PATH` with an `http://` address, because there is no certificate to trust, and a runner refuses a `serverCa` with an `http://` `controlPlaneUrl`. The dashboard keeps its own rules and serves plain HTTP only on this computer, so this address is the way for runners to reach Paws over HTTP. **Workspace › Health** shows a note while runners use plain HTTP.

Everything between Paws and its runners then crosses the network unencrypted. Whoever can watch that traffic can read it, and whoever can change it can change it:

- the single-use enrollment token, once, when a runner joins
- the runner's token, with every request. With it, someone else can act as that runner, and read what Paws gives it, until you revoke the runner or Paws deletes its VM
- what Paws gives each turn: its run grant, the agent's sign-in (an access token or a Claude setup token) and the API key of its [inference provider](#sign-in-to-agent-accounts)
- the code, prompts, inputs, transcripts, artifacts and results of each run

Use plain HTTP only on a network you trust, such as one host and its own issue VMs, a private LAN, or a VPN like WireGuard or Tailscale that encrypts the traffic itself. Paws doesn't check the address for this: the choice is yours.

Paws stores transcripts locally by default in `~/.paws/runner-transcripts` with owner-only directory and file permissions. With a custom `PAWS_HOME`, it uses that home's `runner-transcripts` directory. With runner HTTPS configured, Paws sends agent work to enrolled hosts and keeps their transcripts on the Paws machine.

To use S3, pipe a JSON object containing `bucket`, `endpoint` (HTTPS), `region`, `accessKeyId`, `secretAccessKey`, and optionally `sessionToken` into `bun run paws runner-storage configure` using the same Paws home as its service, then restart Paws. Settings are encrypted in the database secret table. Transcripts and agent session snapshots are then written to and read from S3 only; ones stored locally before S3 was configured no longer read. Snapshot chunks are encrypted by Paws before upload, and the key stays in `~/.paws/secrets`. Runner inputs (attachments and long conversation context) and the artifacts runners upload go to the same bucket, under `runner-inputs/<run>/…` and `runner-artifacts/<run>/…`, so any Paws instance on the same database can serve or publish them. Each chunk is encrypted with the runner file key, `~/.paws/secrets/runner-file.key`, created on first use (every instance on the same database needs the same key file), and the chunks are deleted 7 days after their run ends. Inputs and artifacts already in the runner authority folder are uploaded once when Paws starts with S3 configured, then removed locally. Without S3 they stay in the runner authority folder as before. Git bundles of a run's candidate or checkpoint go under `paws/run-bundles/<workspace>/<bundle>/…`, or `~/.paws/run-bundles` without S3, encrypted with `~/.paws/secrets/run-bundle.key`, which Paws keeps in the database secret table so every instance on the same database shares it. Paws keeps an item's finished bundles until the item completes, merges or is cancelled, and reclaims unfinished uploads once their run ends. To select local storage again, configure `{"kind":"local"}` and restart Paws.

Manage object storage in Settings or with `paws runner-storage configure`. Restart Paws after changing storage so every kind of stored file uses the new settings. Use the storage check to confirm access before relying on it.

Set Closeout log retention in Settings. The default is 14 days for finished items; `0` keeps all logs. Open items retain their logs.

### Docker access for runner work

This section is about issue VMs: a VM host gets no Docker for agents, no linger and no user namespace setting ([the VM host marker](../deploy/issue-vm/README.md#the-vm-host-marker)). Runner work never uses the root Docker daemon at `/var/run/docker.sock`. When you opt in, the package gives agent jobs a rootless Docker daemon that runs as `paws-runner`, the user agents run as, so a container can bind-mount the worker's checkout (`docker run -v "$PWD":/workspace`, Compose volumes). Its unit is `paws-agent-docker.service`, its socket `/run/paws-agent-docker/docker.sock`, and its images and containers are in `/var/lib/paws-runner-docker`.

`paws-agent-docker.service` is a user unit in `/etc/systemd/user` (with `ConditionUser=paws-runner`) that `paws-runner`'s own systemd user manager, `user@<uid>.service`, runs. Rootless Docker gets cgroups only through the systemd cgroup driver, which talks to that manager, so the daemon runs with `native.cgroupdriver=systemd` and its containers get memory, CPU and pids limits; kind needs them.

Only `paws-runner` can reach the socket: its directory is mode 0700. The install output reports in `docker.agentJobs` whether `paws-runner` reached the daemon. While the daemon runs, the runner gives each worker its `DOCKER_HOST`; the agent and the Closeout checks inherit it. An agent only ever gets a `DOCKER_HOST` that names a local `unix://` socket. When the installer asks on a terminal, the default answer is no. For scripted installs, pass the choice:

```sh
curl -fsSL https://get.paws.boo | sudo sh -s -- --runner --docker-access
curl -fsSL https://get.paws.boo | sudo sh -s -- --runner --no-docker-access
```

With `--docker-access` on a host where Docker Engine (`dockerd`) is installed, the installer first runs `apt-get install -y rootlesskit uidmap slirp4netns dbus-user-session`. The package never installs Docker Engine itself.

Package configuration never prompts. It reads `PAWS_RUNNER_DOCKER_ACCESS=grant` or `deny`; to grant access later, install the packages above and run `sudo PAWS_RUNNER_DOCKER_ACCESS=grant dpkg-reconfigure paws-runner`. Without a choice, package configuration keeps the daemon if it's set up and adds nothing if it isn't. Read [Docker access](security-considerations.md#runner-accounts-and-docker) before granting it.

On a grant, package configuration:

1. Checks for `rootlesskit`, `newuidmap`, `newgidmap`, `slirp4netns` and `dbus-user-session`, which gives the user manager the D-Bus the systemd cgroup driver talks to. If any is missing, it names the package, sets nothing up and finishes the install.
2. Adds a 65536-id range for `paws-runner` to `/etc/subuid` and `/etc/subgid` where it has none, after the highest existing range.
3. Creates the data directory (owned by `paws-runner`, mode 0700) for images and containers.
4. Writes the daemon's unit, which runs the `dockerd-rootless.sh` launcher the package ships. It also writes `/etc/systemd/system/user@.service.d/delegate.conf` (`Delegate=cpu cpuset io memory pids`) and `/etc/tmpfiles.d/paws-agent-docker.conf`, which keeps `/run/paws-agent-docker` owned by `paws-runner`, mode 0700.
5. Enables and starts the daemon, and reports whether `paws-runner` can reach it. It reports `no-cgroups` when the daemon answers with `CgroupDriver: none`.

`deny`, or a host without Docker Engine, stops the daemon and removes its unit. The data directory and the subordinate ids stay, so a later grant finds its images. Removing the package does the same; purging it also deletes the data directory and the ids in `/etc/subuid` and `/etc/subgid`.

Whether or not Docker access is granted, package configuration runs `loginctl enable-linger paws-runner`, so its systemd user manager starts at boot. Sandboxed helper turns start with `systemd-run --user` and need that manager. Removing the package turns linger off.

Package configuration also checks these kernel settings. Where AppArmor restricts unprivileged user namespaces, it writes `kernel.apparmor_restrict_unprivileged_userns = 0` to `/etc/sysctl.d/60-paws-runner-userns.conf` and loads it. Removal deletes this file. If the setting cannot be loaded, installation continues with a warning explaining the host fix.

The runner checks on every heartbeat that this user manager runs and that the kernel allows unprivileged user namespaces (`user.max_user_namespaces` above 0, `kernel.unprivileged_userns_clone` not 0, `kernel.apparmor_restrict_unprivileged_userns` not 1). When either fails, the Runners page shows the runner as unhealthy with the reason, because sandboxed helper turns can't start there.

Paws never adds `paws-runner` to the `docker` group. When the host's owner did, package configuration leaves the membership and prints a warning, because members of that group control the root Docker daemon.

To check the daemon:

```sh
D="sudo -u paws-runner env DOCKER_HOST=unix:///run/paws-agent-docker/docker.sock docker"
$D info --format '{{.SecurityOptions}}'                       # includes name=rootless
$D info --format '{{.CgroupDriver}}'                           # systemd
sudo python3 -I -B /usr/lib/paws-runner-package/install.py docker-check  # reachable, and no-cgroups when CgroupDriver is none
$D run --rm alpine echo ok
$D run --rm -v /var/lib/paws-agent:/w alpine ls /w             # the agents' home is readable
$D run -d --rm alpine sleep 20; ps -eo user,cmd | grep '[s]leep 20'  # host user is paws-runner
sudo -u paws-runner docker -H unix:///var/run/docker.sock ps    # permission denied
sudo journalctl _SYSTEMD_USER_UNIT=paws-agent-docker.service   # when it does not start
```

### Network rules for issue VMs

On a VM host, each issue VM gets a slot from 1 to 254, the TAP `pawsvm<slot>` and the subnet `10.199.<slot>.0/24`: the host is `.1`, the guest `.2`. Guests use public DNS (1.1.1.1, 9.9.9.9); the host offers none. Paws and the runner add no network rules: until you add your own, a VM reaches only its TAP address on the host and can't enroll. [Network for microVMs](../deploy/issue-vm/README.md#network-for-microvms) lists what to set up, with example rules: forwarding and NAT, no traffic to the host or other VMs, Paws's own address, Docker and IPv6. Issue VMs get no Tailscale and no Tailscale key.

### Agent sign-ins on issue VMs

Paws stores the sign-ins of agent accounts and is the only one that renews them. When a turn starts, the runner gets the access that the turn needs, keeps it in memory and writes the agent's sign-in file. In a long turn, it asks Paws for new access before the current one ends. It removes the file after the turn and sends nothing back. The token that renews a sign-in never leaves Paws, so several issue VMs can use the same account at the same time. Account usage and concurrency limits still apply.

A runner treats its host as an issue VM when `/etc/paws-runner/issue-vm` exists. There it writes a sign-in only while the account homes in `/var/lib/paws-agent/.paws-accounts` are on a tmpfs, and Paws gives agent account work only to a runner that says so. OpenCode keeps its token in its own database, so each OpenCode turn gets a private home on that tmpfs, which the runner deletes after the turn. Agent caches (`XDG_CACHE_HOME`, Bun, npm, pip, and mise through `XDG_CACHE_HOME`) go to `/var/lib/paws-agent/.paws-account-caches` on disk.

An issue VM sleeps only after its runner says that nothing is left. With each heartbeat, and right after it delivers a turn's result, the runner names what remains: a sign-in file, a half-written sign-in or the secrets of a turn, or account homes that are not on a tmpfs. It removes half-written sign-in files whose writer has stopped. Paws starts the VM's sleep only when its runner runs nothing and its latest heartbeat, received after its last turn ended, names nothing; once the sleep has started, Paws gives the VM no new work until it has woken. This is the same for every VM provider ([sign-ins before sleep](../deploy/issue-vm/README.md#sign-ins-before-sleep)). A VM whose runner names something, or sends no heartbeat, keeps running.

## Configure the runner

On the VM, replace the example hostname, then create the protected configuration:

```sh
sudo install -o root -g paws-runner -m 0640 /dev/stdin /etc/paws-runner/config.json <<'JSON'
{
  "controlPlaneUrl": "https://paws.example.com:8787"
}
JSON
```

`controlPlaneUrl` is the HTTPS or [plain HTTP](#plain-http) origin the runner joins and works through: `PAWS_RUNNER_ENROLLMENT_URL` when Paws has a [private enrollment address](#a-private-enrollment-address), and the dashboard's origin otherwise. With a private CA, add its PEM certificate as `serverCa`; an `http://` address takes none. The URL contains only the scheme, hostname and optional port. Workspace admins choose a runner's repositories on its runner page: All repositories, or a list of the workspace's repositories. A new runner starts with All repositories, whether it was added with **Add a machine** or **Create VM**. Paws keeps that choice; heartbeats never change it.

The host may also limit itself with an optional `allowedRepositories` list of exact GitHub `owner/repository` names in its config. The runner refuses any other repository, and `runner enroll` refuses an empty list, because a runner with one refuses every run. A runner takes an item only when its page setting and, when the host has one, its host config allow the item's repository, matched case-insensitively. The runner page shows the host config's list when the host reports one.

When no runner the delegator may use allows an item's repository, by either list, Paws asks in the item's Linear session which list to fix instead of waiting: the question names the runner, the list that refuses and the fix, with **Retry** and **Stop**. Fixing either list answers it as Retry on its own. See [Linear agent sessions](linear-agent-sessions.md#when-work-is-waiting).

The runner sizes the most simultaneous tasks this host accepts from its resources: one slot per 2 CPUs and 4 GiB of memory, the smaller of the two, from 1 to 16. It reads the CPUs the process may use and the total memory once when the daemon starts and logs one line such as `runner slots 6 from 12 CPUs and 31 GiB`. The install command and Create VM write no `concurrency`, so new runners size themselves. `concurrency` in the config, from 1 to 16, overrides the sizing; runners that already have it keep their value. Each task has its own private workspace. The value is the host's ceiling: change it in `/etc/paws-runner/config.json` and restart `paws-runner.service` to apply it. An issue VM always runs one item. A VM host runs as many VMs as Workspace › Virtual machines allows it. Pull request merges remain serialized.

`conversationConcurrency` sets simultaneous conversation turns, from 0 to 16, with a default of 2. These turns answer a person without taking a work slot. `0` disables them. Change it in `/etc/paws-runner/config.json` and restart `paws-runner.service`.

Agents keep their state in `/var/lib/paws-agent` and in the account homes under `.paws-accounts` there. Every turn, usage probe and account sign-in runs in a unit of its own, `paws-agent@<executionId>.service`, as `paws-runner`.

## Sign in to agent accounts

Sign in to coding agents in **Settings › Agent accounts**. Each installed agent shows its ways to sign in there. They come from the [inference providers](plugins.md#choose-the-provider-of-an-agent) that are installed: Anthropic has the Claude plan, OpenAI the ChatGPT plan, OpenCode Console and Google AI plan the ones for OpenCode. Choose one, and Paws saves the sign-in for all your issue VMs. You have one account per agent, and it needs no name. A Claude account takes the token that `claude setup-token` prints, which works for a year. A Codex or OpenCode account signs in in the browser: the dialog shows a code and a link to OpenAI or OpenCode Console, Paws itself completes the sign-in and renews it, and no runner takes part. Paws places work only through healthy agent accounts in issue VMs with access to the repository. If none is available, the item waits and the dashboard shows why. Paws gives an issue VM the accounts when its issue starts, so a runner never asks for a sign-in. **Settings › Agent accounts** shows whether each account needs a new sign-in or is at its usage limit. The Runners page lists the agents installed in an issue VM, and a VM host lists none, because it runs no agents itself.

An API key belongs to an [inference provider](plugins.md), not to an agent. **Providers** on the same page lists each installed provider that takes a key, with one key each. The provider's plugin says what the key costs and links to the page where you get one. Paws asks the provider whether it accepts the key before it saves it, and then every agent that can work with that provider uses the same key. Only you can replace or remove your key, and nobody can read it back. [`paws.yaml`](configuration.md#choose-the-agents-in-pawsyaml) decides which provider the work uses. If you have a plan and a key at that provider, the plan pays, also while its limit is reached. To use the key instead, switch the plan's account off. If a provider's plugin is switched off or removed, its key stays saved but isn't used, and the page says so.

An account's extra usage setting is in **Settings › Agent accounts** too. When it is on and a usage window is spent, Paws keeps running work on that account and the provider bills the extra usage.

A workspace pays for new work in one of two ways. By default each member's own accounts pay for the work they ask for. A workspace admin can let the workspace pay instead, with one API key per provider:

- Paws needs at least one valid key, and a cloud provider or VM host that can create issue VMs, before it accepts the change. Work then runs only on the providers whose key is saved, so each agent needs one of them: the provider that `paws.yaml` names, or else the agent's default provider.
- Members then need no agent account. They stay the requester: they answer questions and see the results. Paws signs out the accounts members added for themselves once the work they pay for has ended. If you switch back, they sign in again.
- The change applies to work that has no issue VM yet. Started work stays on the account it began with while that account works.
- If you let members pay again and a workspace key is then missing, refused or used up, started work that needs it moves to the requester's own account. Paws tells them which sign-in is missing, waits for it, and then goes on in the same issue VM with the work saved so far. The account must be of a type that the workspace allows. If you let the workspace pay again before the work ran on a member's account, it goes back to the workspace's keys. After that it stays with the member.
- While the workspace pays, work waits when a key is missing or stops working. Paws never uses a member's account instead. Admins see a refused or used-up key in the health alerts and in Doctor, and saving a valid key lets the waiting work go on. Paws checks a refused or used-up key again every 10 minutes, and the work goes on by itself once the key works. A provider accepts a key without credit, so Paws asks one of its paid models for a one-word answer. The provider bills only the answer that shows that there is credit again, usually far below one US cent. To skip the wait after adding credit, save the same key again.
- [Background helpers](configuration.md#background-helpers) can use the workspace's keys too, whoever pays for new work.

An agent can read the key it runs with. Create a separate key for Paws and set a spending limit at the provider ([Security considerations](security-considerations.md)).

## Add the host

1. As a workspace admin, open **Runners**. Verify that the Linux machine has a usable `/dev/kvm` device. Paws displays **KVM: not known** because the runner does not report KVM availability.
2. Select **Add a machine**, enter a name and the size of each microVM, then select **Create command**.
3. Copy the command and run it on the VM. It installs the runner, writes `/etc/paws-runner/config.json` for this Paws, stores a single-use enrollment token in a root-owned mode 0600 file, enrolls, and starts `paws-runner.service`. When `/etc/paws-runner/config.json` already exists, the command sets only its `controlPlaneUrl` and, with `PAWS_RUNNER_CA_PATH`, `serverCa`, removes a `serverCa` that Paws no longer gives, and keeps every other key, such as `allowedRepositories` and `concurrency`.
4. Make the machine a VM host. This builds the base disk, which takes a while, and restarts the runner ([set up a VM host](../deploy/issue-vm/README.md#set-up-a-vm-host)):

   ```sh
   sudo /opt/paws-runner/bin/paws-runner runner vm-host init --build
   ```

The command downloads the installer from `https://get.paws.boo`, which installs the newest `paws-runner` from the Paws apt repository without Docker access for agent jobs. Nothing comes from GitHub. The host needs `curl` and `apt-get`. It gets no coding agents. Each issue VM installs them [while Paws makes it](create-vm.md#issue-vms), so a VM must reach `https://registry.npmjs.org`, unless its snapshot already has them. To install the same package by hand:

```sh
curl -fsSL -o install.sh https://get.paws.boo
sudo sh install.sh --runner
```

The token works once and expires after ten minutes.

A host that joined before runners used one token shows as offline. Run a new command on it to join again, then revoke the old entry in **Runners**.

To enroll by hand, write the token to a root-owned mode 0600 file and run:

```sh
sudo /opt/paws-runner/bin/paws-runner runner enroll \
  --config /etc/paws-runner/config.json --name my-runner \
  --token-file /etc/paws-runner/enrollment-token
```

The command starts as root to read the token, then continues as `paws-runner`. The token never appears on the command line.

### What the package installs

`paws-runner` is a plain Debian package. Its files are the runner in `/opt/paws-runner`, with the release it carries in `/opt/paws-runner/VERSION`, which the runner reports in its heartbeat; its systemd units in `/usr/lib/systemd/system`; the `paws-runner` account in `/usr/lib/sysusers.d/paws-runner.conf`; its folders in `/usr/lib/tmpfiles.d/paws-runner.conf`; and its helper scripts in `/usr/lib/paws-runner-package`. Package configuration creates the account and folders, puts the polkit rule for agent turns in `/etc/polkit-1/rules.d/50-paws-runner.rules` on an issue VM and removes it on a VM host ([the VM host marker](../deploy/issue-vm/README.md#the-vm-host-marker)), reloads systemd and restarts `paws-runner.service` if it runs. On an issue VM it also sets up Docker access, linger and user namespaces as described above and enables `paws-runner-agents.path` and `paws-runner-packages.path`. The files a VM host needs are in `/opt/paws-runner/deploy/issue-vm`, with their units in `/usr/lib/systemd/system` too; on a VM host package configuration also puts its polkit rules and VM account in place and runs `vm-host update`. Removing the package stops and disables the runner and the issue VMs first; purging it also deletes `/etc/paws-runner/config.json`, `/etc/paws-runner/vm-host`, `/var/lib/paws-issue-vm/host` and `/var/lib/paws-runner-install`, and leaves the disk folder and base disks.

An issue VM gets the package once, when its base disk, snapshot or image is built or at its first boot, and never again. A runner image build (`PAWS_RUNNER_BUILD_IMAGE=1`, as in `deploy/runner-vm/Dockerfile`) installs it without a running systemd: it starts nothing, enables the two watchers, and leaves Docker access, linger and user namespaces to the VM's first boot.

### Update a VM host

A VM host runs no turns, and its issue VMs run in units of their own, so a package upgrade restarts only the runner daemon and leaves the VMs running. Before the restart it runs `vm-host update`, which puts a newly pinned Cloud Hypervisor and firmware in place ([set up a VM host](../deploy/issue-vm/README.md#set-up-a-vm-host)). Update Paws first, then run the **Add a machine** command again, or:

```sh
sudo apt-get update
sudo apt-get install paws-runner
```

### Add a workspace VM host

A workspace admin can enroll a machine directly as a workspace VM host. `POST /api/runners/enrollments` takes `"kind": "vm_host"` and an optional `vmHost` object with the issue VM size and reserve that **Workspace › Virtual machines** accepts (`vmVcpus`, `vmMemoryGb`, `vmDiskGb`, `reserveVcpus`, `reserveMemoryGb`, `slotCap`). Fields you leave out take the defaults: 2 vCPUs, 4 GB memory, 30 GB disk, a reserve of 4 vCPUs and 8 GB, and no slot cap. A size out of range is refused with the field's limits. Run the command it gives on the host as for any runner. When the host enrolls, Paws creates the runner, owned by you and paused, together with its VM host settings. Paws doesn't bind your agent accounts to it, neither when you resume it nor when you sign in an account later. Members receive a 403 response and Paws records the attempt in the workspace audit log. The API rejects a request without `"kind": "vm_host"`.

## Start the daemon and check health

On the VM:

```sh
sudo systemctl enable --now paws-runner.service
sudo systemctl status paws-runner.service --no-pager
```

In **Runners**, select **Refresh runners**. The host's heartbeat updates **Last seen**.

For daemon errors, inspect its journal on the VM:

```sh
sudo journalctl -u paws-runner.service -n 100 --no-pager
```

## How a runner reads and hands over code

A runner clones and fetches repositories through Paws, and hands its commits to Paws, which checks and publishes them. The runner has no token that can write to a repository and needs no connection to GitHub for this. If the branch got other commits in the meantime, the runner rebases onto them and hands over again, up to three times.

Let running work finish, then update Paws and its VM hosts together: neither side speaks an older runner protocol, so an update that changes it breaks a turn that is running at that moment. Stop new work before you publish or install the new runner release: a Paws that runs from a source checkout installs the latest release on each new cloud VM. Paws doesn't upgrade the runner on an issue VM. A VM keeps the runner it was made with. When that runner is not the release this Paws puts on new VMs, Paws deletes the VM at the next sweep once its item is finished, or at the item's next turn once nothing runs on it, and the item continues on a new VM from its saved session. The journal line is `issue_vm_recycled` with `reason=runner` and both versions.

## Verify browser checks on a runner

Browser check plugins need a root-installed compatible runner, working system Chromium, bubblewrap, Python 3 with Linux memfd sealing, and user namespaces. Browser checks start the repository's trusted start command in a private network. The app and browser share only that loopback network; no agent account, runner identity, credential directory or package download is available inside it. Prepare the application's requirements before the check. If the browser or sandbox is missing, the check cannot run.

Before enabling browser checks on a new runner release, run this on a disposable Linux runner installed from that release:

```sh
sudo -u paws-runner env PAWS_VERIFY_BROWSER_SANDBOX=1 /opt/paws-runner/bin/bun --no-env-file --config=/dev/null test /opt/paws-runner/src/runner-worker/browser/browser.test.ts
```

Expect five tests passing and none skipped. The browser fixture starts two synthetic app versions in succession, checks their distinct output, obtains PNG screenshots, and proves that the app cannot read a synthetic account marker or driver files and that the page cannot reach another loopback origin. The normal CI run does not qualify a real browser sandbox. Repeat with one disposable Paws issue, the exact released runner and the installed check plugin before enabling this capability.

## What the agent can read on GitHub

During an implementation or fix turn, the agent can use the bundled GitHub CLI, `gh`, to read the task repository's issues, pull requests and Actions runs and logs. Paws answers each of these reads itself, so no GitHub token reaches the runner. When the turn ends, `gh` stops working there.

The agent can't change anything on GitHub this way. A command that writes, such as `gh pr comment`, fails with "Paws lets the agent read GitHub, not change it." Paws' log has a line for each refused request, such as `code-host-read refused run=… status=403 reason=…`.

If the runner can't set this up, the turn starts without `gh`. If `gh` says "Paws can't read the code host right now. Try again.", check that the runner is connected and that Paws can reach GitHub.

Every implementation and fix turn gets this access; there is no setting to turn it off. See [GitHub access](configuration.md#github-access).

## Working through a Paws outage

Runners keep working during a short Paws outage and retain events and results until the service returns. The offline work budget is at most 30 minutes and is also bounded by the command's expiry. A turn that needs to read code or hand over commits waits for Paws within that budget. Keep the runner online so it can reconnect.

## Restarting a runner

Restarting the runner interrupts unfinished turns. Paws retries lost work from the item's branch. A turn that has finished and saved its result resumes publication after the restart, including its candidate and transcript. Follow the issue page to see whether work is continuing or needs your decision.
