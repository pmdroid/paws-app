# Add a Linux VM host

The apt installer, `deploy/linux/install.sh`, served at `https://get.paws.boo`, installs the runner with `--runner` (without it, it installs the control plane). It adds the Paws apt keyring at `/usr/share/keyrings/paws.gpg` and the `https://get.paws.boo/apt stable main` source. It installs `paws-runner` through apt, or pins `paws-runner=<version>` when a version is supplied. Set `PAWS_RUNNER_DOWNLOAD_BASE` to an HTTPS apt repository base URL to use a mirror. A `paws-runner` or `paws-control-plane` `.deb` installed on its own adds `/etc/apt/sources.list.d/paws.sources` for `https://get.paws.boo/apt` when the host has no Paws source yet. On a host with `dnf` and without `apt-get`, `--runner` stops with an error: there is no runner RPM. Without `--runner`, such a host gets the control plane from the dnf repository at `<base>/rpm`.

The **Add a machine** command runs this installer: see [Add the host](#add-the-host). The installer removes `/etc/apt/sources.list.d/paws.sources` when that file names the same repository, because apt refuses two entries for one repository with different keyrings. Paws does not upgrade runners through the control plane. To upgrade a runner, wait for active work to finish and run the installer again as shown there. This also brings the versions of Claude, Codex and OpenCode that the release pins; Paws doesn't update them on its own. A host that already has a newer version of one keeps it. Upgrade Paws before its runners: a runner hands each finished candidate to Paws as an encrypted Git bundle and Paws publishes the branch, so a runner newer than its Paws keeps the commits, retries that handoff and doesn't report the turn.

Enrollment connects a Linux host to your Paws workspace. The runner daemon runs as the non-root `paws-runner` user, and the coding agents (Claude, Codex, OpenCode) and everything they start run as `paws-agent`, which can't read the runner's identity keys. Install the languages, browsers and other tools your repositories need on the VM. Each task receives its own workspace. Run the host commands over SSH on the VM. Paws gives you one command with a single-use token to run on the VM.

Paws uses a VM host to run microVMs for individual issues. Without KVM, use [cloud issue VMs](create-vm.md#issue-vms).

## Prepare Paws and the host

Set up [HTTPS workspace access](workspace-access.md) on the Paws machine and sign in as a workspace admin. The first workspace is created when a Linear workspace administrator authorizes Paws, or, with GitHub sign-in, when the first admin signs in through the setup link ([Set up Paws with no issue source](setup-without-an-issue-source.md)).

Add `PAWS_RUNNER_HOST` with the interface address Paws should listen on and `PAWS_RUNNER_PORT=8788` to the HTTPS service's environment, then restart Paws. Paws creates the runner identity, including the runner command key, on its first start with `PAWS_RUNNER_HOST` set, and never overwrites an existing one. On Tailscale, use the Paws machine's Tailscale IP as the listener address and its Tailscale DNS hostname in the HTTPS URLs below.

### A separate runner address and certificate

By default runners connect to the `PAWS_PUBLIC_URL` host on the listener's port, and the listener serves the dashboard certificate. To give runners their own address, set `PAWS_RUNNER_URL` to the HTTPS origin they connect to, for example `https://paws.example.com:8788`. It must be an `https:` origin with no path, query or credentials, and it requires `PAWS_RUNNER_HOST`. `PAWS_RUNNER_HOST` and `PAWS_RUNNER_PORT` stay the bind address and port; the port runners use comes from `PAWS_RUNNER_URL` and may differ. Leaving `PAWS_RUNNER_URL` unset keeps the derived address, so paired runners keep working.

`PAWS_RUNNER_TLS_KEY_PATH` and `PAWS_RUNNER_TLS_CERT_PATH` give the listener its own certificate. They take the same checks as the public pair: absolute paths, a key with mode `0400` or `0600`, a key that matches, server purpose and a current validity period. Without them the listener serves the dashboard certificate. Either certificate must cover the `PAWS_RUNNER_URL` host, or Paws refuses to start and names the host. A `SIGHUP` reloads and checks the runner certificate too; a rejected one is journalled and Paws keeps running.

With `PAWS_PUBLIC_TLS=proxy` there is no dashboard certificate, so runner control needs all three: `PAWS_RUNNER_URL`, `PAWS_RUNNER_TLS_KEY_PATH` and `PAWS_RUNNER_TLS_CERT_PATH`. For example, with the dashboard on Render and runners on the tailnet through `tailscaled` in userspace mode on the same host:

```sh
PAWS_PUBLIC_DASHBOARD=1
PAWS_PUBLIC_TLS=proxy
PAWS_PUBLIC_URL=https://paws.onrender.com
PAWS_RUNNER_HOST=127.0.0.1
PAWS_RUNNER_PORT=8788
PAWS_RUNNER_URL=https://paws.example.com:8788
PAWS_RUNNER_TLS_KEY_PATH=/etc/paws/runner.key
PAWS_RUNNER_TLS_CERT_PATH=/etc/paws/runner.crt
```

Serve port 8788 on the tailnet name to `127.0.0.1:8788` as plain TCP, so the mTLS handshake reaches Paws, and use `tailscale cert paws.example.com` for the runner certificate. A VM made by Create VM can join using the optional Tailscale network plugin ([Create VM](create-vm.md)).

### A private enrollment address

By default a runner joins through `POST /api/runner-enrollments` on the dashboard's address, so every issue VM can reach the dashboard. To keep the dashboard on loopback, give runners their own HTTPS address for joining:

```sh
PAWS_HOST=127.0.0.1
PAWS_RUNNER_HOST=0.0.0.0
PAWS_RUNNER_PORT=8788
PAWS_RUNNER_URL=https://paws.example.lan:8788
PAWS_RUNNER_ENROLLMENT_HOST=0.0.0.0
PAWS_RUNNER_ENROLLMENT_PORT=8789
PAWS_RUNNER_ENROLLMENT_URL=https://paws.example.lan:8789
PAWS_RUNNER_TLS_KEY_PATH=/etc/paws/runner.key
PAWS_RUNNER_TLS_CERT_PATH=/etc/paws/runner.crt
PAWS_RUNNER_CA_PATH=/etc/paws/runner-ca.crt
```

- `PAWS_RUNNER_ENROLLMENT_HOST` and `PAWS_RUNNER_ENROLLMENT_PORT` (default `8789`) are the bind address and port. This listener answers `POST /api/runner-enrollments` and gives every other path a 404.
- `PAWS_RUNNER_ENROLLMENT_URL` is the HTTPS origin runners join through. It becomes `controlPlaneUrl` in the settings Paws gives a runner, so no runner's settings name the dashboard. Set it together with `PAWS_RUNNER_ENROLLMENT_HOST`; both need `PAWS_RUNNER_HOST`.
- Neither may be a loopback address, because an issue VM can't reach one, and the URL can't be the dashboard's own `PAWS_PUBLIC_URL`. On the VM host the name must resolve to an address other than loopback too. Debian and Ubuntu map a machine's own hostname to `127.0.1.1` in `/etc/hosts`.
- The listener serves the same certificate as the runner listener. It must cover the hosts of both URLs, or Paws refuses to start and names the host and the variable.
- `PAWS_RUNNER_CA_PATH` is the CA certificate to trust when a private CA signed that certificate. Paws puts it in a runner's settings as `serverCa`, where it replaces the system's CAs for both addresses. Leave it unset with a certificate from a public CA.

With these set, runner control works without `PAWS_PUBLIC_DASHBOARD`. A new Paws then opens with `PAWS_SIGN_IN=local` ([Open Paws on your own computer](workspace-access.md#open-paws-on-your-own-computer)). A `SIGHUP` reloads the certificate on both runner addresses. A paired runner refuses to start when its config names other addresses than the ones it joined with, so enroll existing hosts again after switching.

Paws stores transcripts locally by default in `~/.paws/runner-transcripts` with owner-only directory and file permissions. With a custom `PAWS_HOME`, it uses that home's `runner-transcripts` directory. With runner HTTPS configured, Paws sends agent work to enrolled hosts and keeps their transcripts on the Paws machine.

To use S3, pipe a JSON object containing `bucket`, `endpoint` (HTTPS), `region`, `accessKeyId`, `secretAccessKey`, and optionally `sessionToken` into `bun run paws runner-storage configure` using the same Paws home as its service, then restart Paws. Settings are encrypted in the database secret table. Transcripts and agent session snapshots are then written to and read from S3 only; ones stored locally before S3 was configured no longer read. Snapshot chunks are encrypted by Paws before upload, and the key stays in `~/.paws/secrets`. Runner inputs (attachments and long conversation context) and the artifacts runners upload go to the same bucket, under `runner-inputs/<run>/…` and `runner-artifacts/<run>/…`, so any Paws instance on the same database can serve or publish them. Each chunk is encrypted with the runner file key, `~/.paws/secrets/runner-file.key`, created on first use (every instance on the same database needs the same key file), and the chunks are deleted 7 days after their run ends. Inputs and artifacts already in the runner authority folder are uploaded once when Paws starts with S3 configured, then removed locally. Without S3 they stay in the runner authority folder as before. Git bundles of a run's candidate or checkpoint go under `paws/run-bundles/<workspace>/<bundle>/…`, or `~/.paws/run-bundles` without S3, encrypted with `~/.paws/secrets/run-bundle.key`, which Paws keeps in the database secret table so every instance on the same database shares it. Paws keeps an item's finished bundles until the item completes, merges or is cancelled, and reclaims unfinished uploads once their run ends. To select local storage again, configure `{"kind":"local"}` and restart Paws.

Manage object storage in Settings or with `paws runner-storage configure`. Restart Paws after changing storage so every kind of stored file uses the new settings. Use the storage check to confirm access before relying on it.

Set Closeout log retention in Settings. The default is 14 days for finished items; `0` keeps all logs. Open items retain their logs.

### Docker access for runner work

Runner work never uses the root Docker daemon at `/var/run/docker.sock`. When you opt in, the package gives agent jobs a rootless Docker daemon that runs as the account agents run as ([`agentUser`](#configure-the-runner)), so a container can bind-mount the worker's checkout (`docker run -v "$PWD":/workspace`, Compose volumes):

| `agentUser`              | Daemon                      | Runs as       | Socket                               | Data                          |
| ------------------------ | --------------------------- | ------------- | ------------------------------------ | ----------------------------- |
| `"paws-agent"` (default) | `paws-agent-docker.service` | `paws-agent`  | `/run/paws-agent-docker/docker.sock` | `/var/lib/paws-agent-docker`  |
| `"runner"`               | `paws-docker.service`       | `paws-runner` | `/run/paws-docker/docker.sock`       | `/var/lib/paws-runner-docker` |

`paws-agent-docker.service` is a user unit in `/etc/systemd/user` (with `ConditionUser=paws-agent`) that `paws-agent`'s own systemd user manager, `user@<uid>.service`, runs. Rootless Docker gets cgroups only through the systemd cgroup driver, which talks to that manager, so the daemon runs with `native.cgroupdriver=systemd` and its containers get memory, CPU and pids limits; kind needs them. `paws-docker.service` is still a system unit with the cgroupfs driver, so its containers get no limits.

Only the account a daemon runs as can reach its socket: the socket's directory is mode 0700. `paws-agent` never gets access to `paws-runner`'s daemon, whose containers could mount the runner's identity keys and spool. Package configuration reads `agentUser` from `/etc/paws-runner/config.json` and sets up only that account's daemon; when the value changed, it stops and removes the other account's unit. Its report (`docker.agentJobs` in the install output) names the daemon that serves agent jobs and whether its account reached it, and it fails with `not-isolated` when the other account can open the socket too. While the daemon runs, the runner gives each worker the `DOCKER_HOST` of its own account's socket; the agent and the Closeout checks inherit it. After changing `agentUser`, run `sudo PAWS_RUNNER_DOCKER_ACCESS=grant dpkg-reconfigure paws-runner` to move Docker to the new account. An agent only ever gets a `DOCKER_HOST` that names a local `unix://` socket. When the installer asks on a terminal, the default answer is no. For scripted installs, pass the choice:

```sh
curl -fsSL https://get.paws.boo | sudo sh -s -- --runner --docker-access
curl -fsSL https://get.paws.boo | sudo sh -s -- --runner --no-docker-access
```

With `--docker-access` on a host where Docker Engine (`dockerd`) is installed, the installer first runs `apt-get install -y rootlesskit uidmap slirp4netns dbus-user-session`. The package never installs Docker Engine itself.

Package configuration never prompts. It reads `PAWS_RUNNER_DOCKER_ACCESS=grant` or `deny`; to grant access later, install the packages above and run `sudo PAWS_RUNNER_DOCKER_ACCESS=grant dpkg-reconfigure paws-runner`. Without a choice, an upgrade keeps the daemon if it's set up and adds nothing if it isn't. Read [Docker access](security-considerations.md#runner-accounts-and-docker) before granting it.

On a grant, package configuration:

1. Checks for `rootlesskit`, `newuidmap`, `newgidmap` and `slirp4netns`, and for `paws-agent`'s daemon also `dbus-user-session`, which gives its user manager the D-Bus the systemd cgroup driver talks to. If any is missing, it names the package, sets nothing up and finishes the install.
2. Adds a 65536-id range for the account to `/etc/subuid` and `/etc/subgid` where it has none, after the highest existing range.
3. Creates the data directory (owned by the account, mode 0700) for images and containers.
4. Writes the daemon's unit, which runs the `dockerd-rootless.sh` launcher the package ships: `paws-docker.service` in `/etc/systemd/system`, or `paws-agent-docker.service` in `/etc/systemd/user`. For the user unit it also writes `/etc/systemd/system/user@.service.d/delegate.conf` (`Delegate=cpu cpuset io memory pids`) and `/etc/tmpfiles.d/paws-agent-docker.conf`, which keeps `/run/paws-agent-docker` owned by `paws-agent`, mode 0700.
5. Enables and starts the daemon, and reports whether its account can reach it and the other account can't. It reports `no-cgroups` when the daemon answers with `CgroupDriver: none`.

An upgrade from a release that ran `paws-agent-docker.service` as a system unit stops, disables and removes that unit, then starts the user unit on the same data directory, so images and volumes stay.

`deny`, or a host without Docker Engine, stops both daemons and removes their units. The data directories and the subordinate ids stay, so a later grant finds its images. Removing the package does the same; purging it also deletes both data directories and the `paws-runner` and `paws-agent` lines in `/etc/subuid` and `/etc/subgid`.

Whether or not Docker access is granted, package configuration runs `loginctl enable-linger` for the account agents run as (`paws-agent`, or `paws-runner` with `agentUser = "runner"`), so its systemd user manager starts at boot, and turns linger off for the other account. Sandboxed helper turns start with `systemd-run --user` and need that manager. Removing the package turns linger off for both accounts.

Package configuration also checks these kernel settings. Where AppArmor restricts unprivileged user namespaces, it writes `kernel.apparmor_restrict_unprivileged_userns = 0` to `/etc/sysctl.d/60-paws-runner-userns.conf` and loads it. Removal deletes this file. If the setting cannot be loaded, installation continues with a warning explaining the host fix.

The runner checks on every heartbeat that this user manager runs and that the kernel allows unprivileged user namespaces (`user.max_user_namespaces` above 0, `kernel.unprivileged_userns_clone` not 0, `kernel.apparmor_restrict_unprivileged_userns` not 1). When either fails, the Runners page shows the runner as unhealthy with the reason, because sandboxed helper turns can't start there.

An earlier release added `paws-runner` to the `docker` group instead. An upgrade removes that membership when the install state in `/var/lib/paws-runner-install/docker-group.json` records that Paws added it. A membership Paws did not record adding stays, and the install prints a warning.

To check the daemon with the default `agentUser`:

```sh
D="sudo -u paws-agent env DOCKER_HOST=unix:///run/paws-agent-docker/docker.sock docker"
$D info --format '{{.SecurityOptions}}'                       # includes name=rootless
$D info --format '{{.CgroupDriver}}'                           # systemd
sudo python3 -I -B /usr/lib/paws-runner-package/install.py docker-check  # reachable, and no-cgroups when CgroupDriver is none
$D run --rm alpine echo ok
$D run --rm -v /var/lib/paws-agent:/w alpine ls /w             # a checkout's parent is readable
$D run -d --rm alpine sleep 20; ps -eo user,cmd | grep '[s]leep 20'  # host user is paws-agent
sudo -u paws-agent docker -H unix:///run/paws-docker/docker.sock ps          # permission denied
sudo -u paws-runner docker -H unix:///run/paws-agent-docker/docker.sock ps   # permission denied
sudo -u paws-agent docker -H unix:///var/run/docker.sock ps    # permission denied
sudo journalctl _SYSTEMD_USER_UNIT=paws-agent-docker.service   # when it does not start
```

With `"agentUser": "runner"`, use `sudo -u paws-runner`, `/run/paws-docker/docker.sock` and `paws-docker.service` instead.

### Network rules for issue VMs

On a VM host, each issue VM gets a slot from 1 to 254, the TAP `pawsvm<slot>` and the subnet `10.199.<slot>.0/24`: the host is `.1`, the guest `.2`. Guests use public DNS (1.1.1.1, 9.9.9.9); the host offers none. `paws-issue-vm-network@<slot>.service` starts and stops with the VM and runs `issue-vm-network.py` as root. It keeps one nftables table, `inet paws_issue_vms`, while any VM runs, and deletes it after the last one stops. The table:

- drops every new connection from a VM to the host, and all IPv6 to or from a VM;
- drops traffic from a VM to private, loopback, link-local (169.254.169.254), shared address space (RFC 6598), multicast and reserved IPv4 ranges, and to the host's own addresses and their subnets;
- forwards a VM's traffic only out of the devices of the IPv4 default routes, masqueraded, and lets only replies back in;
- drops traffic a VM sends from an address other than its own;
- relays the address runners join through and Paws's runner API, and nothing else, over the host's connection. Each host name in the host's `controlPlaneUrl` and `runnerApiUrl` (in `/etc/paws-runner/config.json`) gets a relay address, `10.199.0.1`, `10.199.0.2` and so on, in name order. TCP from a VM to that address, on the port of a URL with that name (8787 and 8788 by default, 443 for `https` without a port), goes to the address the name resolves to; connections to those addresses and ports are also let through when they are one of the host's own addresses. With a [private enrollment address](#a-private-enrollment-address) the dashboard has no relay, so a VM can't reach it. A name that resolves only to loopback gets no relay, and the helper's log names it. Issue VMs get no Tailscale and no Tailscale key.

When a `DOCKER-USER` chain exists, as on a host with rootful Docker, which sets the `FORWARD` policy to `DROP`, the helper adds two accept rules there for `pawsvm+` traffic to and from the uplink, and two for each relayed port. It also turns on IPv4 forwarding. While any VM runs, `paws-issue-vm-network.service` rewrites the rules when a host address or default route changes. To check them:

```sh
sudo nft list table inet paws_issue_vms
sudo iptables -S DOCKER-USER
sudo journalctl -u paws-issue-vm-network.service
```

### Agent sign-ins on issue VMs

A runner treats its host as an issue VM when `/etc/paws-runner/issue-vm` exists. There it refuses an agent sign-in unless the account homes in `/var/lib/paws-agent/.paws-accounts` are on a tmpfs, and it keeps its own sealed copies of sign-ins in `/run/paws-runner/credentials`, which must be a tmpfs folder only `paws-runner` can read, instead of in `commands.db`. OpenCode keeps its token in its own database, so each OpenCode turn gets a private home on that tmpfs, which the runner deletes after the turn. Paws gives OpenCode work on an issue VM only to a runner that reports this support. Agent caches (`XDG_CACHE_HOME`, Bun, npm, pip, and mise through `XDG_CACHE_HOME`) go to `/var/lib/paws-agent/.paws-account-caches` on disk. After each turn the worker hands the refreshed sign-in back through the tmpfs and removes the sign-in files. The runner uploads the refreshed sign-in to Paws, then deletes its copy. While both tmpfs folders are in place, it tells Paws that it keeps sign-ins in memory only. Paws gives agent account work on an issue VM only to a runner that says so. Bound runners can use the same account at the same time, including on multiple issue VMs. Paws sends the latest stored sign-in and grants one runner at a time a lease to refresh a rotating sign-in. Account usage and concurrency limits still apply.

If the runner stops or loses contact during renewal and Paws cannot confirm the new sign-in before the lease expires, Paws pauses that account across all runners. The old token may have been used already. Sign in again under **Settings › Agent accounts** to resume work. A late reply cannot replace the new sign-in.

Before an issue VM sleeps, `sudo -u paws-runner /opt/paws-runner/bin/paws-runner runner sleep-check` checks that nothing is left. It removes half-written sign-in files whose writer has stopped. It exits non-zero and names what remains while a sign-in file, a half-written sign-in, a returned sign-in or an upload Paws hasn't received yet is still there, or while either tmpfs folder or the credential store is missing. Paws runs it inside a boat issue VM before stopping it; for an issue VM on a VM host, the host runs it in the guest over vsock before it stops the VM's unit ([sign-in check before sleep](../deploy/issue-vm/README.md#sign-in-check-before-sleep)). Either way the VM keeps running when the check fails or can't run.

## Configure the runner

On the VM, replace the example hostname, then create the protected configuration:

```sh
sudo install -o root -g paws-runner -m 0640 /dev/stdin /etc/paws-runner/config.json <<'JSON'
{
  "controlPlaneUrl": "https://paws.example.com:8787",
  "runnerApiUrl": "https://paws.example.com:8788"
}
JSON
```

`controlPlaneUrl` is the HTTPS origin the runner joins through: `PAWS_RUNNER_ENROLLMENT_URL` when Paws has a [private enrollment address](#a-private-enrollment-address), and the dashboard's origin otherwise. With a private CA, add its PEM certificate as `serverCa`. `runnerApiUrl` is the same control plane's runner listener. Each URL contains only the scheme, hostname and optional port. Workspace admins choose a runner's repositories on its runner page: All repositories, or a list of the workspace's repositories. A new runner starts with All repositories, whether it was added with **Add a machine** or **Create VM**. Paws keeps that choice; heartbeats never change it.

The host may also limit itself with an optional `allowedRepositories` list of exact GitHub `owner/repository` names in its config. The runner refuses any other repository, and `runner enroll` refuses an empty list, because a runner with one refuses every run. A runner takes an item only when its page setting and, when the host has one, its host config allow the item's repository, matched case-insensitively. The runner page shows the host config's list when the host reports one.

When no runner the delegator may use allows an item's repository, by either list, Paws asks in the item's Linear session which list to fix instead of waiting: the question names the runner, the list that refuses and the fix, with **Retry** and **Stop**. Fixing either list answers it as Retry on its own. See [Linear agent sessions](linear-agent-sessions.md#when-work-is-waiting).

The runner sizes the most simultaneous tasks this host accepts from its resources: one slot per 2 CPUs and 4 GiB of memory, the smaller of the two, from 1 to 16. It reads the CPUs the process may use and the total memory once when the daemon starts and logs one line such as `runner slots 6 from 12 CPUs and 31 GiB`. The install command and Create VM write no `concurrency`, so new runners size themselves. `concurrency` in the config, from 1 to 16, overrides the sizing; runners that already have it keep their value. Each task has its own private workspace. The value is the host's ceiling: change it in `/etc/paws-runner/config.json` and restart `paws-runner.service` to apply it. An issue VM always runs one item. A VM host runs as many VMs as Workspace › Issue VMs allows it. Pull request merges remain serialized.

`conversationConcurrency` sets simultaneous conversation turns, from 0 to 16, with a default of 2. These turns answer a person without taking a work slot. `0` disables them. Change it in `/etc/paws-runner/config.json` and restart `paws-runner.service`.

`agentUser` defaults to `"paws-agent"`, which separates agent work from the runner's identity. Keep that default for normal installations. Restart `paws-runner.service` after changing the configuration.

An agent's state belongs to the user agents run as. With `"agentUser": "paws-agent"` (the default) usage probes and account sign-ins start through `paws-agent@<executionId>.service` like any agent turn, so they run as `paws-agent`. Each package install or upgrade with `"paws-agent"` hands existing agent state in `/var/lib/paws-agent` and in each account home under `.paws-accounts` to `paws-agent:paws-agent`, recursively: `.codex`, `.claude`, `.claude.json`, `.grok`, `.bun`, `.config`, `.local` and `.cache` (OpenCode's config, data and cache are under the last three). Modes and the setgid bit stay as they are, and running the installer again changes nothing. `work/`, `.paws-skills`, `.paws-accounts` itself and each account home's `account.json` and holds stay `paws-runner`'s. Codex and OpenCode change the modes of their own state, which only its owner may, so they fail with `Operation not permitted` when it belongs to `paws-runner`. Run the installer again (`sudo dpkg-reconfigure paws-runner`) after switching an existing host to `"paws-agent"`. With `"agentUser": "runner"` the installer leaves ownership as it is and everything runs as `paws-runner`, as in runner 0.1.72; to go back to it on a host that was already handed over, give the folders above back to `paws-runner:paws-agent` (`chown -R`) before restarting.

## Sign in to agent accounts

Sign in to coding agents in **Settings › Agent accounts**. Add an account and choose **Sign in**, and Paws saves the account for all your issue VMs. A Claude account takes the token that `claude setup-token` prints. A Codex or OpenCode account signs in in the browser: the dialog shows a code and a link to OpenAI or OpenCode Console, Paws itself completes the sign-in and refreshes the credentials, and no runner takes part. Paws places work only through healthy agent accounts in issue VMs with access to the repository. If none is available, the item waits and the dashboard shows why. An agent added by an installed plugin runs on your own API key if the plugin supports it: choose **Add account**, pick the agent and paste the key. Only you can replace or remove it.

An account's extra usage setting is in **Settings › Agent accounts** too. When it is on and a usage window is spent, Paws keeps running work on that account and the provider bills the extra usage.

A workspace pays for new work in one of two ways. By default each member's own accounts pay for the work they ask for. A workspace admin can let the workspace pay instead, with one API key per agent:

- Paws needs a valid key for every agent in use, and a cloud provider or VM host that can create issue VMs, before it accepts the change.
- Members then need no agent account. They stay the requester: they answer questions and see the results.
- The change applies to work that has no issue VM yet. Started work stays on the account it began with.
- When a key is missing or stops working, the work waits. Paws never uses a member's account instead. Admins see a refused or used-up key in the health alerts and in Doctor, and saving a valid key lets the waiting work go on. Paws checks a refused key again every 10 minutes. After adding credit to a used-up key, save the key again.

An agent can read the key it runs with. Create a separate key for Paws and set a spending limit at the provider ([Security considerations](security-considerations.md)).

## Add the host

1. As a workspace admin, open **Runners**. Verify that the Linux machine has a usable `/dev/kvm` device. Paws displays **KVM: not known** because the runner does not report KVM availability.
2. Select **Add a machine**, enter a name and the size of each microVM, then select **Create command**.
3. Copy the command and run it on the VM. It installs the runner, writes `/etc/paws-runner/config.json` for this Paws, stores a single-use enrollment token in a root-owned mode 0600 file, enrolls, and starts `paws-runner.service`. When `/etc/paws-runner/config.json` already exists, the command sets only its `controlPlaneUrl`, `runnerApiUrl` and, with `PAWS_RUNNER_CA_PATH`, `serverCa`, and keeps every other key, such as `allowedRepositories`, `concurrency` and `agentUser`.

The command downloads the installer from `https://get.paws.boo`, which installs the newest `paws-runner` from the Paws apt repository without Docker access for agent jobs. Nothing comes from GitHub. The host needs `curl` and `apt-get`. To install the same package by hand:

```sh
curl -fsSL -o install.sh https://get.paws.boo
sudo sh install.sh --runner
```

The token works once and expires after ten minutes.

To enroll by hand, write the token to a root-owned mode 0600 file and run:

```sh
sudo /opt/paws-runner/bin/paws-runner runner enroll \
  --config /etc/paws-runner/config.json --name my-runner \
  --token-file /etc/paws-runner/enrollment-token
```

The command starts as root to read the token, then continues as `paws-runner`. The token never appears on the command line.

### Add a workspace VM host

A workspace admin can enroll a machine directly as a workspace VM host. `POST /api/runners/enrollments` takes `"kind": "vm_host"` and an optional `vmHost` object with the issue VM size and reserve that **Workspace › Issue VMs** accepts (`vmVcpus`, `vmMemoryGb`, `vmDiskGb`, `reserveVcpus`, `reserveMemoryGb`, `slotCap`). Fields you leave out take the defaults: 2 vCPUs, 4 GB memory, 30 GB disk, a reserve of 4 vCPUs and 8 GB, and no slot cap. A size out of range is refused with the field's limits. Run the command it gives on the host as for any runner. When the host enrolls, Paws creates the runner, owned by you and paused, together with its VM host settings. Paws doesn't bind your agent accounts to it, neither when you resume it nor when you sign in an account later. Members receive a 403 response and Paws records the attempt in the workspace audit log. The API rejects a missing kind, `personal`, and requests to enroll on behalf of a member.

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

Let running work finish, then update Paws and every runner together: an older runner can't deliver its result or take work from this version of Paws, and this runner can't work with an older Paws. Stop new work before you publish or install the new runner release: a Paws that runs from a source checkout installs the latest release on each new cloud VM, and a sleeping issue VM keeps the runner it was made with.

## Verify browser checks on a runner

Browser check plugins need a root-installed compatible runner, working system Chromium, bubblewrap, Python 3 with Linux memfd sealing, and user namespaces. Browser checks start the repository's trusted start command in a private network. The app and browser share only that loopback network; no agent account, runner identity, credential directory or package download is available inside it. Prepare the application's requirements before the check. If the browser or sandbox is missing, the check cannot run.

Before enabling browser checks on a new runner release, run this on a disposable Linux runner installed from that release:

```sh
sudo -u paws-agent env PAWS_VERIFY_BROWSER_SANDBOX=1 /opt/paws-runner/bin/bun --no-env-file --config=/dev/null test /opt/paws-runner/current/src/runner-worker/browser/browser.test.ts
```

Expect five tests passing and none skipped. The browser fixture starts two synthetic app versions in succession, checks their distinct output, obtains PNG screenshots, and proves that the app cannot read a synthetic account marker or driver files and that the page cannot reach another loopback origin. The normal CI run does not qualify a real browser sandbox. Repeat with one disposable Paws issue, the exact released runner and the installed check plugin before enabling this capability.

## The agent's read-only GitHub token

During an implementation or fix turn, the agent can use the bundled GitHub CLI to read the task repository's issues, pull requests and Actions logs. Its token is read-only, limited to that repository and revoked when the turn ends. Code running during the turn can read it.

The agent's prompt says `gh` is signed in only when the token reaches the runner within 30 seconds of the turn starting. When the runner can't deliver a token, the run's transcript shows "GitHub read access: not delivered" with a reason: `format` (the runner rejected the token), `fetch` (fetching it failed), `expiry` (its expiry was out of range) or `write` (the runner could not save it for `gh`). Paws also journals `agent-read item=… run=… not delivered: <reason>`.

Every implementation and fix turn gets this token; there is no setting to turn it off. See [GitHub access](configuration.md#github-access).

## Remove a personal runner

A personal runner is a machine enrolled for one member before issue VMs. Paws accepts no new ones, and those left take no work. **Runners** no longer lists them. When Paws starts, its log names each one that is still connected, with the address of its page. To retire one:

1. As a workspace admin, open that page and choose **Remove**. Paws refuses its calls from then on. Nothing changes on the machine.
2. On the machine, run `sudo apt-get remove paws-runner`. To delete its configuration and data as well, use `sudo apt-get purge paws-runner`.

To host issue VMs on the machine instead, use **Workspace › Issue VMs** while the runner is idle.

## Working through a Paws outage

Runners keep working during a short Paws outage and retain events and results until the service returns. The offline work budget is at most 30 minutes and is also bounded by the command's expiry. A turn that needs to read code or hand over commits waits for Paws within that budget. Keep the runner online so it can reconnect.

## Restarting a runner

Restarting the runner interrupts unfinished turns. Paws retries lost work from the item's branch. A turn that has finished and saved its result resumes publication after the restart, including its candidate and transcript. Follow the issue page to see whether work is continuing or needs your decision.
