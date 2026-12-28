# Paws

Paws picks up issues you delegate in Linear or start from its dashboard, runs coding agents in issue VMs, checks their work with Closeout, and opens or merges pull requests on GitHub.

## Set up Paws

- [Install a new Paws](docs/new-installation.md) from this repository, with GitHub sign-in: the settings, plugins, agents and VMs, and what to do with an earlier Paws first.
- [Run Paws on your own](docs/standalone.md) on one Linux computer, without GitHub or Linear.

To delegate issues from Linear, [link your Linear account](docs/workspace-access.md#link-your-linear-account) after signing in with GitHub. To send work events to another service, configure [workspace webhooks](docs/workspace-webhooks.md).

Workspace › Integrations lists the prerequisite checks under Prerequisites: Paws' own checks first, then a section for each installed plugin with that plugin's own checks, its version and a link to its settings. A plugin that isn't installed, or is off for the workspace, shows nothing. Coding agents show what Paws holds for them: their accounts, logins that need signing in again, quotas and token expiry. Exporters show their last export, and plugins such as 1Password, MCP and Sentry run their own setup check. Checks that ask GitHub or an issue tracker show their answer from the last five minutes; **Check again** asks again. Paws starts work once they pass.

## Install the control plane from the package

Download the `paws-control-plane_<version>_amd64.deb` and matching `.deb.sha256` from the GitHub release. Use `arm64` on an ARM host. In the download directory, run:

```sh
sha256sum -c paws-control-plane_<version>_amd64.deb.sha256
sudo apt install ./paws-control-plane_<version>_amd64.deb
sudoedit /etc/paws/control-plane.env
sudo systemctl restart paws.service
```

The package enables and starts the service. Configure the public URL and TLS paths in the environment file before using it, then create the [GitHub App](docs/github-app.md) and [sign in](docs/setup-without-an-issue-source.md#first-sign-in). The service runs as `paws` with `PAWS_HOME=/var/lib/paws`. Upgrades preserve the environment file and stop the service before backing up local PGlite data, retaining the newest three copies in `/var/lib/paws/backups`. A configured `PAWS_DATABASE_URL` skips that copy.

On Fedora, RHEL, Rocky Linux or AlmaLinux, download `paws-control-plane-<version>-1.x86_64.rpm` and its `.rpm.sha256` instead. Use `aarch64` on an ARM host. In the download directory, run:

```sh
sha256sum -c paws-control-plane-<version>-1.x86_64.rpm.sha256
sudo dnf install ./paws-control-plane-<version>-1.x86_64.rpm
sudoedit /etc/paws/control-plane.env
sudo systemctl restart paws.service
```

To get updates through `dnf upgrade` instead, install from the [Paws dnf repository](#install-from-the-paws-package-repositories). The RPM installs the same files and service as the `.deb`, and upgrades the same way: `sudo dnf upgrade ./paws-control-plane-<version>-1.x86_64.rpm` keeps your environment file and backs up local PGlite data first. Removing the package keeps your edited environment file as `/etc/paws/control-plane.env.rpmsave`.

Each release package has a build provenance attestation. Check one with `gh attestation verify <package> --repo pmdroid/paws-app`.

You can also [install from source](docs/new-installation.md#install-paws).

## Delegate work

Delegate an issue to the Paws app in Linear. Follow progress in the issue's agent session or the Paws dashboard. When Paws asks a question, reply in Linear or the dashboard. Delegate a parent issue to run its sub-issues in dependency order.

- [Choose a repository](docs/repository-selection.md).
- [Follow sessions and answer questions](docs/linear-agent-sessions.md).
- [Review checks and evidence](docs/closeout.md).
- [Project context](docs/project-context.md).
- [Declare your repository's runtimes](docs/runtimes.md).
- [Add local implementation skills](docs/local-skills.md).
- [Write a Closeout policy](docs/closeout-policy.md).
- [Take work from Jira](docs/jira.md).
- [Connect an MCP client](docs/mcp.md).

## Manage your installation

- [Configuration reference](docs/configuration.md).
- [Install plugins](docs/plugins.md).
- [Add a Linux VM host](docs/runner-enrollment.md).
- [Set up issue VMs](docs/create-vm.md).
- [Database setup](docs/postgres.md).
- [Moving from an earlier SQLite installation](docs/database-reset.md).
- [Security and runner access](docs/security-considerations.md).
- [Release notes](CHANGELOG.md).

Paws can restart while work is running. Runners retain their results until it returns. For a package installation, use the [package upgrade instructions](#install-the-control-plane-from-the-package). For a source installation, stop the process and run these commands in your checkout.

```sh
git fetch && git checkout <commit>
bun install --frozen-lockfile
bun run build:dashboard
bun run paws
```

The dashboard shows issues, runs, questions, evidence, runners and settings. Use it to answer questions, manage access and follow pull requests through verification and merging.

## Install from the Paws package repositories

The one-line installer adds the signed repository and installs the control plane; add `--runner` to install a runner instead:

```sh
curl -fsSL https://get.paws.boo | sudo sh
curl -fsSL https://get.paws.boo | sudo sh -s -- --runner
```

On Debian and Ubuntu it uses apt. On Fedora, RHEL, Rocky Linux and AlmaLinux (hosts with `dnf` and without `apt-get`) it writes `/etc/yum.repos.d/paws.repo` and runs `dnf install paws-control-plane`, or `paws-control-plane-<version>` when you pass a version. There is no runner RPM, so `--runner` stops with an error on those hosts: install runners on Debian or Ubuntu.

Or set up the apt repository by hand:

```sh
curl -fsSL https://get.paws.boo/apt/paws.gpg | sudo tee /usr/share/keyrings/paws.gpg >/dev/null
echo "deb [signed-by=/usr/share/keyrings/paws.gpg] https://get.paws.boo/apt stable main" | sudo tee /etc/apt/sources.list.d/paws.list
sudo apt-get update && sudo apt-get install paws-runner
```

The repository serves `amd64` and `arm64` packages in `stable main`, retaining the newest 10 versions per package. Pin an available version with `apt-get install paws-runner=0.1.83`. Runner installation procedures are unchanged.

The package recommends `prometheus-node-exporter`, which apt installs unless you pass `--no-install-recommends`. When the exporter's `ARGS` in `/etc/default/prometheus-node-exporter` are missing, empty (the distro default) or set to `--web.listen-address=<this runner's Tailscale IPv4>:9100`, package configuration changes them to `ARGS="--web.listen-address=127.0.0.1:9100"` and restarts `prometheus-node-exporter.service`. It leaves any other `ARGS` alone.

Every 30 seconds the runner reads the exporter at `127.0.0.1:9100`, or at the IPv4 `--web.listen-address` on port 9100 from those `ARGS`, and sends CPU, memory, root filesystem, load, network, disk busy and memory pressure values to Paws, which exports them over OTLP as `runner.host` metrics. While the exporter can't be reached, the runner tries again every 10 minutes.

To set up the dnf repository by hand, create `/etc/yum.repos.d/paws.repo`:

```ini
[paws]
name=Paws
baseurl=https://get.paws.boo/apt/rpm
enabled=1
gpgcheck=1
repo_gpgcheck=1
gpgkey=https://get.paws.boo/apt/rpm/paws.asc
metadata_expire=6h
```

Then run `sudo dnf install paws-control-plane`. dnf asks to import the Paws key from `gpgkey` the first time. The repository serves `x86_64` and `aarch64` packages, lists the newest 10 versions, and `sudo dnf upgrade paws-control-plane` picks up each new release. dnf checks both the signature on the repository metadata (`repomd.xml.asc`) and the signature on each package. The packages in the repository are signed with `rpmsign` when they are published, so their checksums differ from the unsigned `.rpm` release assets and their `.rpm.sha256` files; the attestations cover the release assets.
