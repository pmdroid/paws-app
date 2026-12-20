# Create a runner VM

Create VM on the Runners page uses the active [exe.dev](https://exe.dev) or [Boat](https://boat.dev) plugin, installs the Paws runner on it, enrolls it for the member a workspace admin chose, and waits for its first heartbeat. It is a shortcut for the manual steps in [Enroll a remote Linux runner](runner-enrollment.md), so prepare Paws the same way first: HTTPS workspace access, the runner authority, and the runner listener on port 8788.

A runner Paws creates always gets Docker for agent jobs. The install step adds Docker Engine (the distro's `docker.io` package) when the image has none, runs the installer with `PAWS_RUNNER_DOCKER_ACCESS=grant`, then checks as `paws-agent`, the account agents run as, that `docker info` answers on `/run/paws-agent-docker/docker.sock`. That daemon is `paws-agent-docker.service`, a user unit of `paws-agent`'s systemd user manager, so its containers get cgroups ([Docker access for runner work](runner-enrollment.md#docker-access-for-runner-work)). If it doesn't within 30 seconds, the install fails with that reason instead of finishing a runner without Docker.

## Who may create and change VMs

Only workspace admins create, move, retry and delete runner VMs. An admin picks the member the VM is for, and the VM and the runner it enrolls belong to that member, who must be an active workspace member. A member who tries any of these gets HTTP 403 "Only workspace admins create or change runner VMs", and Paws records the refusal in the workspace audit log. Members still see their own VMs on the Runners page. VMs that members created before this keep running and keep their owner.

## Give Paws an exe.dev token

Generate an exe.dev API token that may run `new`, `ls`, `ssh`, `rm`, `pool list` and `pool adopt`, and save it on Settings › Runner VMs. exe.dev lists each subcommand on its own: `"pool"` does not allow `pool list`. Without `pool list` the Runners page cannot list pools and shows HTTP 403, and only team admins may `pool adopt`.

Open **Settings → Runner VMs** to connect a built-in provider. The Experimental Plugins switch does not affect VM providers. **Create VM** appears to workspace admins once the selected plugin is usable. Existing VMs can still be viewed and deleted when new creation is unavailable. The Prerequisites checks on Workspace › Integrations report exe.dev key health as `exe-dev`.

## Choose the provider

Create VM makes new VMs on the first usable provider, in the order exe.dev, then boat. A provider is usable when its API key is saved on Settings › Runner VMs, **Make new VMs here** is on for it there (saved as `off_providers` in `[vm_sizes]`), and the background check didn't last find its key rejected. Each VM keeps the provider it was created with, so a change affects only VMs created afterwards. When no provider is usable, Create VM creates nothing and names the first provider's reason, for example `exe.dev is turned off on Settings › Runner VMs.` VMs already on a provider that is turned off can still be read, woken and deleted. The Prerequisites checks always report `exe-dev`, and report `boat` once a VM uses that provider.

## Choose the size

Set these environment variables on the Paws process before starting it. Values must be positive whole numbers. Unset variables use the provider's defaults.

| Provider | vCPUs                        | Memory in GB                       | Disk in GB                       |
| -------- | ---------------------------- | ---------------------------------- | -------------------------------- |
| exe.dev  | `PAWS_MEMBER_VM_EXE_DEV_CPU` | `PAWS_MEMBER_VM_EXE_DEV_MEMORY_GB` | `PAWS_MEMBER_VM_EXE_DEV_DISK_GB` |
| boat     | `PAWS_MEMBER_VM_BOAT_CPU`    | `PAWS_MEMBER_VM_BOAT_MEMORY_GB`    | Provider default                 |

For boat, set CPU and memory together or leave both unset. boat accepts these CPU and memory pairs in GB: 2/4, 4/8, 8/16 and 16/32. The variables apply to new VMs created through Create VM.

## Run a real exe.dev plugin smoke test locally

The ordinary adapter tests are offline. To exercise the **real exe.dev VM lifecycle** from a checkout, run:

```sh
bun --no-env-file scripts/verify-vm-provider-live.ts  # dry run: no provider requests
PAWS_VM_SMOKE_CONFIRM=create-one-disposable-vm \
  bun --no-env-file scripts/verify-vm-provider-live.ts --live --pool paws-smoke-local
```

Before the live command, use a separate test-only exe.dev account/team and an active dedicated [Work or Enterprise pool](https://exe.dev/docs/pools) whose name starts with `paws-smoke-` and whose provider VM limit is set to one (`--max-vms=1`). Configure your provider-side budget and plan limits first. The script requires the named pool, but cannot verify or enforce billing limits. Pools can accrue charges when empty; the smoke does not create or delete the pool. Do not use a production or shared team, and do not let another process create or rename VMs in the test team during this run. Supply a test token in `PAWS_VM_SMOKE_EXE_DEV_TOKEN` through your shell or secret manager, never as a command argument or in a checkout; it needs `pool list`, `new`, `ls`, `ssh`, `pause`, `resume` and `rm`. Explicitly set `PAWS_VM_SMOKE_CONFIRM=create-one-disposable-vm`.

The smoke creates only one small VM (1 vCPU, 2 GB RAM and 25 GB disk), without standalone mode. It runs a harmless command before and after pause/resume, then verifies deletion through exact-name status and team inventory. The main lifecycle has a five-minute deadline to begin cleanup; in-flight requests and cleanup can take additional time. An uncertain create is never retried. If the create response is lost, it requires both targeted status and authenticated team inventory to find the same unique name that was absent before create, then verifies deletion. It exits nonzero when cleanup cannot be verified. The provider CLI does not consistently report pool identity per VM, so reconciling a lost response relies on the dedicated team, pre-create absence check, and random name. If interrupted or told cleanup is unverified, keep the printed name and verify its deletion in the provider dashboard; this matters even if a create response never arrived. This test uses real provider resources and may cost money.

This command tests only exe.dev. The separate Boat and Hetzner commands below also test provider operations, not runner installation or enrollment.

## boat

[boat](https://boat.dev) rents Ubuntu VMs in Germany, Finland and France, billed per second. Create an API key (it starts with `boat_`) with boat's `full-sandbox` scopes: create, read, update, stop, resume, delete and exec, plus `network.write`. Save it on Settings › Runner VMs as the boat key. Create VM uses boat once exe.dev isn't usable, for example when exe.dev is turned off there.

Paws creates each boat VM with auto-stop turned off, since a runner that stops after an hour is no use. boat's trial plan refuses that, and Create VM fails with "boat's plan does not allow turning auto-stop off; a runner VM needs that." Turn off zero data retention on the boat account too: with it on, boat deletes a stopped VM, and Paws then reports the VM as missing.

Paws asks Boat for a sandbox with `boat-only` inbound and an empty inbound allowlist at creation, including when launching from a snapshot. Public SSH, forwarded ports, and hosted ports are blocked; authenticated Boat management commands still work. Paws verifies that Boat reports an empty inbound allowlist before runner bootstrap and before marking the runner ready. On resume it verifies the saved allowlist before starting and waits for enforced policy before treating the sandbox as awake. The key needs access to read and write network policy and a plan with network controls. A refusal blocks provisioning rather than falling back to an open VM. See [Boat’s network settings](https://docs.boat.dev/api/reference/sandboxes/create-sandbox).

## VM names and limits

exe.dev VM names are global, so another account may already hold `<name>-paws`. When exe.dev answers that a name is not available, Create VM tries `<name>-paws-2`, `<name>-paws-3` and so on.

Each Create VM makes a new VM, so a member may have several: `<name>-paws`, then `<name>-paws-2` and so on, named after the member the VM is for. A member may have at most 5 VMs that are not being deleted; the sixth Create VM for them is refused with "You already have 5 VMs. Delete one on its runner page first." An admin retries a failed VM from its runner page.

## Issue VMs

Each item can run in its own issue VM. Paws tries a VM host with a free slot, then exe.dev and boat in that order. A cloud provider needs a saved key and must be enabled. Paws picks the smallest catalog size that fits the repository's `vm.resources` in `.agents/paws.yaml`. For exe.dev issue VMs, exe.dev uses the team's default pool when one is configured. Settings › Issue VMs controls the monthly spend limit.

A snapshot on the Boat plugin card under Settings › Runner VMs is optional. Set it per workspace to start each new Boat issue VM from that snapshot. Without one, Paws uses boat's default image. Each VM then installs the runner first, which takes a few minutes; a snapshot with the runner already installed saves that wait. With no provider usable, items run on the workspace's runners. A workspace that has VM hosts but none online or free uses an eligible cloud provider. Otherwise its items wait for a host.

Paws creates the VM, from the snapshot when one is set, installs the runner and enrolls it with a single-use token bound to that VM. The runner takes work only for its own item, and an item that has an issue VM runs only on that VM's runner. The runner version is the one this Paws runs; a source checkout without one installs the release that https://github.com/pmdroid/paws-app/releases/latest redirects to. If creating the VM or installing the runner fails, Paws marks the VM failed with the reason, deletes it at the provider, and frees its place in the member's allowance. The item is then placed as any other: in a new issue VM, or on a runner when no VM provider is usable. When the provider refuses to create the VM with HTTP 401, 402 or 403 (a bad key, an unpaid account or a missing permission), Paws holds that provider for the workspace for 30 minutes and raises the alert "A VM provider refused to create issue VMs" with the provider's message. While it is held, Paws creates no VMs with it, and items run on runners as they do with issue VMs off; after 30 minutes Paws tries once more. A VM that fails after it was running is replaced instead, keeping the item's session. Every 10 minutes Paws asks the cloud provider whether each awake or asleep issue VM still exists. When the provider no longer has it, Paws marks it deleted and the item is placed again; any other provider error leaves the VM as it is. A VM whose runner hasn't enrolled 15 minutes after Paws started creating it is failed the same way. Creating the VM, installing packages, installing the runner and enrolling it share those 15 minutes, and none of them starts once the time is up or Paws has stopped.

### Hetzner Cloud (operator-managed issue VMs)

Hetzner is for short-lived **issue VMs**, not member VM pools. Operators configure it for a separate staging installation first; ordinary startup, repository YAML, and the connection UI cannot turn it on. No custom image or inbound SSH is required.

- Set `PAWS_HETZNER_ISSUE_VM` to the trusted JSON profile with `placement: false` initially. Include the exact stock Ubuntu `image`, `serverType`, `location`, stable `installationId`, and provider `size` (`vcpus`, `memoryGb`, `diskGb`). Use a dedicated Hetzner project for this installation; do not point independent Paws databases at the same project and installation ID.
- Set `firewallId` to use a dedicated existing Cloud Firewall with an empty rule list, or omit it to have Paws create and reuse a deny-inbound firewall on the first VM create. Paws verifies its identity, ownership and empty rules before booting. It does not create a Cloud Network: [Hetzner Cloud Firewalls don't cover private Network traffic](https://docs.hetzner.com/cloud/firewalls/faq/#can-firewalls-secure-traffic-to-my-private-hetzner-cloud-networks).
- Pin `runnerVersion` and the release package digests in `runnerSha256` by architecture. Provide the public HTTPS enrollment `controlPlaneUrl`, HTTPS runner `runnerApiUrl`, and local `serverCaFile` for the runner CA. Place the dedicated provider token in `$PAWS_HOME/secrets/hetzner-token` as a private secret file. These values are operator settings, never repository input.
- Provide an unexpired `quote` for the exact profile: `currency: "USD"`, `location`, `serverType`, tax-inclusive `serverHourlyUsdMicros` and `primaryIpv4HourlyUsdMicros`, `hourlyCeilingUsdMicros`, and `expiresAt` as Unix milliseconds. The reservation is a conservative estimate for known server and IP charges, not an invoice or provider-side spending cap. Paws permits only one unresolved allocation per installation.
- Verify the standalone provider lifecycle and a disposable end-to-end runner check-in before using `placement: true` outside staging. The scheduler prefers eligible self-hosted VMs, exe.dev, and Boat; for a Hetzner canary, keep those out of the staging placement pool. The canary only accepts work that fits the approved size and does not require extra repository packages. Paws verifies the firewall and owned addresses before boot. Stock Ubuntu cloud-init sets up the pinned runner with short-lived enrollment; provider power-on alone is not runner readiness. Hetzner VMs are retired by verified deletion, not suspended for reuse.

For rollback, set `placement: false` and restart while **keeping the provider profile, project token, and installation ID**. This closes admission but lets Paws reconcile and retire owned VMs. Remove the provider configuration only after there are no tracked resources or open allocations. Unknown create outcomes keep the allocation open until the exact server and billed IPs can be verified; an empty list alone is not proof that an uncertain request never created a server.

The Paws-managed firewall is retained when individual VMs are deleted. It is not created at startup or by a health check, and Paws never updates or deletes it. Back up the Paws database: the firewall's durable ownership claim lives there. If a firewall create response is lost, Paws reuses the matching resource once it is visible, but never sends a second create while the claim is unresolved. If no matching firewall can be recovered, inspect the dedicated project before taking any action. You can supply the ID of an operator-verified empty firewall to resume admission without retrying the uncertain create; remove a retained managed firewall manually only after all of its VMs and their IPs are gone.

## Verify a fresh VM end to end in staging

First run the offline lifecycle proof from the rollout revision:

```sh
bun install --frozen-lockfile
bun run verify:proof exe-dev-issue-vm
```

This uses a simulated cloud provider. The standalone live smoke commands in this guide use real providers but do **not** enroll a runner into Paws. To verify that last mile, use a separate staging Paws, workspace, repository, and provider account or project. A live test can create billable resources. Limit it to one new VM, cap the staging spend, and note the VM ID so you can verify cleanup. Do not copy production credentials into staging.

1. Run the staging Paws on the rollout revision. Verify [HTTPS enrollment and the runner listener](runner-enrollment.md#prepare-paws-and-the-host) are reachable **from the new VM**, not just from your laptop. For a Tailscale-only deployment use the [exe.dev or Boat tailnet setup](#paws-reachable-only-on-tailscale). The Hetzner bootstrap needs reachable public HTTPS origins.
2. Keep **Experimental → Plugin system** off. For **exe.dev or Boat**, connect only the provider under test in **Settings → Runner VMs**. For the clean-install test, do not use a Boat snapshot or the exe.dev prebuilt runner image. As a workspace admin, choose **Runners → Create VM** for the staging member who will delegate the issue.
3. For **Hetzner**, use the [operator profile above](#hetzner-cloud-operator-managed-issue-vms) with a dedicated empty-rule firewall and stock Ubuntu. Do not use **Create VM**: Hetzner is issue-only. In the isolated staging deployment, exclude self-hosted VM hosts, exe.dev and Boat from new issue-VM placement. Give the staging member a nonzero issue-VM allowance, verify the spending limit and quote, set `placement: true`, and delegate one small issue whose repository fits the profile and requests no extra packages.
4. Confirm the new VM passes install and enrollment. Open that **exact** runner in **Runners** and make sure the reported version is the intended one and **Last seen** moves as new heartbeats arrive. For exe.dev/Boat, if you have approved provider console access, `dpkg-query -W paws-runner`, `systemctl is-active paws-runner.service` and `journalctl -u paws-runner.service -n 80 --no-pager` can help diagnose a failed install. Do not open inbound access to debug it.
5. Use a healthy agent account and one tiny staging issue, for example a text-file edit with one check and manual review. For an exe.dev/Boat **member** VM, keep other eligible runners out of the staging pool so they cannot pick up the issue first. Verify Paws shows that the issue’s **first agent turn ran on the newly enrolled runner** and that its check output reaches the issue. A created server, a queued issue, or even a first heartbeat alone does not prove dispatch worked. Do not merge the test issue automatically.
6. For exe.dev/Boat, delete the test VM from **Runners** and verify its exact provider record is gone. For Hetzner, finish or cancel the issue, set `placement: false` and let Paws retire the VM. Keep the same profile, token and installation ID until the server and both exact Primary IPs are gone. Treat unverified cleanup as a failed test; check the provider dashboard.

## Paws reachable only on Tailscale

The VM must reach Paws on both ports: 8787 for enrollment and 8788 for the runner's mTLS connection. When `PAWS_PUBLIC_URL` or `PAWS_RUNNER_URL` is a Tailscale hostname such as `https://agentbox.tailnet-name.ts.net:8787`, an exe.dev VM cannot reach it from the internet. Paws stays private, and the VM joins your tailnet instead.

1. In the Tailscale admin console, under **Settings > Keys**, generate an auth key that is:

   - **Reusable**, so every Create VM can use it.
   - **Pre-approved** (pre-authorized), so the VM joins without a manual approval.
   - **Tagged** `tag:paws-runner`, so the ACL below applies and the VM is not owned by your user.
   - **Not ephemeral**, so a stopped VM is not removed from the tailnet.

   Save it on Settings › Runner VMs.

2. In the tailnet policy file, declare the tag and let `tag:paws-runner` reach only the Paws host on ports 8787 and 8788. Replace `100.x.y.z` with the Paws machine's Tailscale IP, and keep your existing rules:

   ```json
   {
     "tagOwners": {
       "tag:paws-runner": ["autogroup:admin"]
     },
     "hosts": {
       "paws": "100.x.y.z"
     },
     "acls": [{ "action": "accept", "src": ["tag:paws-runner"], "dst": ["paws:8787,8788"] }]
   }
   ```

   With grants instead of ACLs, the rule is `{ "src": ["tag:paws-runner"], "dst": ["paws"], "ip": ["tcp:8787", "tcp:8788"] }`. Nothing else should accept `tag:paws-runner` as a source.

3. Open Workspace › Integrations. The `tailscale-authkey` check under Prerequisites passes when the key is present and readable.

With the key saved, Create VM adds a `tailnet` step after the install and before enrollment. The VM installs a pinned Tailscale static release whose SHA-256 Paws checks before unpacking. No install script runs. On an exe.dev VM, before the join it installs and enables `systemd-resolved` with exe.dev's resolver (`169.254.169.254`) as its upstream in `/etc/systemd/resolved.conf.d/paws-upstream.conf`, and links `/etc/resolv.conf` to its stub. A boat VM keeps its own systemd-resolved, which already works with Tailscale. tailscaled then configures MagicDNS through resolved, and `*.localhost` names resolve to loopback as on Ubuntu CI. The VM then joins with `tailscale up --hostname=<vm name>` and waits until it resolves the Paws host and `/health` answers. Last, it checks that it resolves github.com, the Paws host and `probe.localhost` (to a loopback address); a failure ends the step with "the VM cannot resolve *.localhost names" and the check's output. A VM that is already on the tailnet repeats the resolved setup, which changes nothing once in place, and both checks.

The auth key never appears on a command line. The VM makes a fresh RSA key in its root-only stage directory, Paws sends the auth key encrypted to it, and the VM decrypts it into a root-only mode 0600 file. That file is deleted right after `tailscale up`, whether the join succeeded or failed. The key is not logged and not put in the agent environment.

Without a saved Tailscale auth key, the step is skipped and a Paws on a public URL provisions as before. When `PAWS_PUBLIC_URL` or `PAWS_RUNNER_URL` ends in `.ts.net` and the key is missing, Create VM refuses before it calls exe.dev and names the missing key and the URL that needs it. With `PAWS_RUNNER_URL` set, the VM's runner connects to that origin instead of the `PAWS_PUBLIC_URL` host.

If the step fails, the Runners page shows a `tailnet:` message. `cannot resolve <host>` usually means MagicDNS is off for the tailnet. `<url> did not answer` usually means the ACL does not let `tag:paws-runner` reach port 8787.

### Hetzner Cloud adapter smoke

This smoke uses the Hetzner plugin without starting Paws. It tests the provider's firewall, create, shutdown, wake and cleanup, not installation or runner enrollment. The default is a dry run with no API requests.

```sh
bun --no-env-file scripts/verify-vm-provider-hetzner.ts
PAWS_VM_SMOKE_CONFIRM=create-one-disposable-vm \
  bun --no-env-file scripts/verify-vm-provider-hetzner.ts --live \
  --firewall-id YOUR_FIREWALL_ID --max-monthly-eur YOUR_APPROVED_LIMIT
```

Set `PAWS_VM_SMOKE_HETZNER_TOKEN` locally with a read/write token from a dedicated disposable project with no servers or primary IPs. Don't run this concurrently or use a production project. Create an empty-rule Cloud Firewall in that project and supply its numeric ID. The smoke uses one CX23 with Ubuntu 24.04 in Falkenstein, no private network, and no guest workloads or secrets. It checks the current gross monthly server and IP list prices against your EUR limit before creating anything. This is a price check, not a provider-side billing cap; abandoned resources keep accruing charges.

Keep the recovery name printed before create. If cleanup is unverified or the process is interrupted, check that exact server name and its `paws-installation` label in the dedicated project, and check the printed primary IP IDs or the project's IP inventory. Clean up only resources from this run. A successful receipt verifies both IP IDs and the server are gone. Run `bun test test/vm-provider-hetzner-smoke.test.ts` to verify the command without a token or spend.

### Boat adapter smoke

The Boat smoke uses one `small` sandbox outside Paws, checks its managed inbound policy after create and resume, runs a fixed guest command, and verifies the exact sandbox is gone.

```sh
bun --no-env-file scripts/verify-vm-provider-boat.ts  # dry run, no API requests
PAWS_VM_SMOKE_CONFIRM=create-one-disposable-vm \
  PAWS_VM_SMOKE_BOAT_WALLET=dedicated-no-auto-top-up \
  bun --no-env-file scripts/verify-vm-provider-boat.ts --live \
  --org YOUR_TEAM_ID --hourly-usd CURRENT_SMALL_RATE --max-usd YOUR_APPROVED_LIMIT
```

Set `PAWS_VM_SMOKE_BOAT_TOKEN` locally to a narrowly scoped token for an empty, disposable organization wallet. Verify auto top-up is off, and enter the current hourly USD rate for [Boat's small size](https://docs.boat.dev/pricing). Ensure the test organization's default environment has no repository or setup scripts; the smoke requests no environment secrets. The policy gives each of the two starts a 600-second auto-stop and checks their estimated compute cost against your limit before create. The estimate is not a provider-side spending cap and does not cover an existing plan fee, future rate changes or a failed cleanup.

Keep the organization, sandbox name and label printed before create. If the process is interrupted or reports unverified cleanup, use those exact identifiers in the same organization; do not rerun create or use a broad prefix to clean up. Run `bun test test/vm-provider-boat-smoke.test.ts` to verify the command without a token or spend.

## Diagnose the Issue VM path in staging

On a staging Paws deployment, set `PAWS_ISSUE_VM_DEBUG` to a JSON object with four identifiers: `workspaceId` (the Paws workspace ID), `organizationId` (the Linear workspace UUID), and the Linear `teamId` and `projectId` UUIDs for a dedicated test project. Restart Paws to apply it. Invalid or missing configuration leaves diagnostics unavailable. Do not set this on production.

1. Sign into staging as a Paws workspace admin who belongs to the test Linear team. In Workspace › Debug, enter a fresh disposable issue's key and choose **Check test issue**.
2. Follow the Linear link and delegate the issue to Paws as yourself. The diagnostics panel does not delegate for you or call a provider. This is the same intake, repository policy, placement, and VM budget path a normal issue uses. It can spend real provider capacity if the test account is configured for it.
3. Check the issue again and open its Paws run. Look for runner installation and connection, then verify that the run reports **Ready** and starts on the issue VM. A successful lookup, a Linear delegation, or a previous run’s healthy heartbeat does not prove a fresh runner installation. Compare the session start time with this test and check for **Reused issue VM**. If no new VM is requested, confirm that staging is using the intended test provider and not reusing a VM before retrying.
4. Stop the disposable issue when finished and verify cleanup in the provider's test account. Use a separate test account with an appropriate VM and spending limit; do not use the staging panel to test on production issues.

### Provider settings and installation permissions

Settings › Runner VMs renders the fields declared by each installed provider. Workspace admins can configure the Boat issue VM snapshot without changing the separate Issue VMs limits. The installation operator can configure the installation-wide exe.dev runner-image and standalone options. The existing connection controls still manage and check exe.dev and Boat credentials.

A workspace admin does not get installation privileges automatically. To permit edits to installation-scoped settings, the deployment operator must set both `PAWS_VM_OPERATOR_WORKSPACE_ID` and `PAWS_VM_OPERATOR_LINEAR_USER_ID` to the exact Paws workspace ID and verified Linear user ID of an active workspace admin. Neither value is configurable from the dashboard. The installation must already have an approved profile in `PAWS_HETZNER_ISSUE_VM`. The UI writes the initial token to the encrypted credential store, does not return the token, and cannot replace an existing token. Use the operator secret store for rotation so existing allocations remain manageable.

The profile, runner package pins and trust roots, quoted costs, network policy and rollout approval remain under installation operator control. Saving a token is not a live connectivity or provisioning test. Opt into provider smoke tests separately and use a dedicated test account.

For a new installation that has not allocated Hetzner VMs, the operator can instead supply `PAWS_HETZNER_UI_PROFILES`: a JSON object keyed by profile name. Each value uses the approved `PAWS_HETZNER_ISSUE_VM` shape, with `placement` absent or false. Include the operator-approved stock Ubuntu image, server type, region, size, runner package pins and trust roots, and a matching current USD quote. Set an existing empty inbound firewall ID or omit it to use the managed deny-inbound firewall; private networks are not supported.

1. The authorized installation operator selects an approved profile under Settings › Runner VMs. Restart all Paws processes to load it, then save the initial token in the same card. Selection is immutable so pending and existing allocations cannot be redirected to another account, installation namespace, shape, or firewall.
2. Placement is off until both the host enables `PAWS_HETZNER_UI_ALLOW_PLACEMENT=1` and the installation operator enables **Allow new Hetzner Issue VMs** in the card. Restart all Paws processes when applying either switch. A stale quote, missing token, or removed or mismatched catalogue profile still blocks new VMs.
3. Turning placement off keeps the original configuration for existing VM cleanup. To renew the quote or update the trusted runner release, edit the catalogue entry under the same profile name without changing its allocation identity, then restart. Existing deployments configured directly using `PAWS_HETZNER_ISSUE_VM` keep their configuration and rollout path; the UI does not migrate them.
