# Issue VMs and existing runner VMs

Open **Workspace › Issue VMs** to set up a [VM host](runner-enrollment.md#add-the-host) for microVMs or choose a cloud provider. A machine hosting microVMs needs KVM. Cloud providers include [exe.dev](https://exe.dev), [Boat](https://boat.dev) and operator-managed Hetzner.

A runner Paws creates always gets Docker for agent jobs. The install step adds Docker Engine (the distro's `docker.io` package) when the image has none, runs the installer with `PAWS_RUNNER_DOCKER_ACCESS=grant`, then checks as `paws-agent`, the account agents run as, that `docker info` answers on `/run/paws-agent-docker/docker.sock`. That daemon is `paws-agent-docker.service`, a user unit of `paws-agent`'s systemd user manager, so its containers get cgroups ([Docker access for runner work](runner-enrollment.md#docker-access-for-runner-work)). If it doesn't within 30 seconds, the install fails with that reason instead of finishing a runner without Docker.

## Who may create and change VMs

Paws no longer creates VMs for individual members. The Runners page still shows existing VMs and setup progress. A request already in progress can finish or fail. A workspace admin can inspect the VM, retry a failed step or select **Delete VM**. A removed runner cannot enroll again. Members should ask an admin to set up issue VMs.

## Give Paws an exe.dev token

Generate an exe.dev API token that may run `new`, `ls`, `ssh`, `rm`, `pool list` and `pool adopt`, and save it on Workspace › Runner VMs. exe.dev lists each subcommand on its own: `"pool"` does not allow `pool list`. Without `pool list` the Runners page cannot list pools and shows HTTP 403, and only team admins may `pool adopt`.

Connect providers in **Workspace › Runner VMs**. The Experimental Plugins switch does not affect VM providers.

## Choose the provider

Select a provider for issue VMs in **Workspace › Issue VMs**. Existing member VMs keep their original provider until deletion.

## Choose the size

The following settings apply to member VMs that were already being provisioned. Use positive whole numbers. Unset variables use provider defaults.

| Provider | vCPUs                        | Memory in GB                       | Disk in GB                       |
| -------- | ---------------------------- | ---------------------------------- | -------------------------------- |
| exe.dev  | `PAWS_MEMBER_VM_EXE_DEV_CPU` | `PAWS_MEMBER_VM_EXE_DEV_MEMORY_GB` | `PAWS_MEMBER_VM_EXE_DEV_DISK_GB` |
| boat     | `PAWS_MEMBER_VM_BOAT_CPU`    | `PAWS_MEMBER_VM_BOAT_MEMORY_GB`    | Provider default                 |

For boat, set CPU and memory together or leave both unset. boat accepts these CPU and memory pairs in GB: 2/4, 4/8, 8/16 and 16/32. The variables apply to new VMs created through Create VM.

## boat

[boat](https://boat.dev) rents Ubuntu VMs in Germany, Finland and France, billed per second. Create an API key (it starts with `boat_`) with boat's `full-sandbox` scopes: create, read, update, stop, resume, delete and exec, plus `network.write`. Save it on Workspace › Runner VMs as the boat key. Create VM uses boat once exe.dev isn't usable, for example when exe.dev is turned off there.

Paws creates each boat VM with auto-stop turned off, since a runner that stops after an hour is no use. boat's trial plan refuses that, and Create VM fails with "boat's plan does not allow turning auto-stop off; a runner VM needs that." Turn off zero data retention on the boat account too: with it on, boat deletes a stopped VM, and Paws then reports the VM as missing.

Paws asks Boat for a sandbox with `boat-only` inbound and an empty inbound allowlist at creation, including when launching from a snapshot. Public SSH, forwarded ports, and hosted ports are blocked; authenticated Boat management commands still work. Paws verifies that Boat reports an empty inbound allowlist before runner bootstrap and before marking the runner ready. On resume it verifies the saved allowlist before starting and waits for enforced policy before treating the sandbox as awake. The key needs access to read and write network policy and a plan with network controls. A refusal blocks provisioning rather than falling back to an open VM. See [Boat’s network settings](https://docs.boat.dev/api/reference/sandboxes/create-sandbox).

## VM names and limits

exe.dev VM names are global, so another account may already hold `<name>-paws`. When exe.dev answers that a name is not available, Create VM tries `<name>-paws-2`, `<name>-paws-3` and so on.

A member may have several existing VMs. Use the VM name to identify the one to delete.

## Issue VMs

Each item can run in its own issue VM. Paws tries a VM host with a free slot first. By default, it then tries exe.dev, Boat and operator-managed Hetzner Cloud in order. It skips disabled providers, providers without credentials and providers on hold.

Under **Workspace › Issue VMs › Cloud providers**, admins can use **Move up** and **Move down** to change the placement order. Changes apply immediately to new issue VMs and appear in the audit history. Members can view the order. Existing VMs keep their provider, and the order for creating member VMs stays the same.

Paws picks the smallest catalog size that fits the repository's `vm.resources` in `.agents/paws.yaml`. For exe.dev issue VMs, exe.dev uses the team's default pool when one is configured. Workspace › Issue VMs controls the monthly spend limit.

A snapshot on the Boat plugin card under Workspace › Runner VMs is optional. Set it per workspace to start each new Boat issue VM from that snapshot. Without one, Paws uses boat's default image. Each VM then installs the runner first, which takes a few minutes; a snapshot with the runner already installed saves that wait. With no provider usable, items run on the workspace's runners. A workspace that has VM hosts but none online or free uses an eligible cloud provider. Otherwise its items wait for a host.

Paws creates the VM, from the snapshot when one is set, installs the runner and enrolls it with a single-use token bound to that VM. The runner takes work only for its own item, and an item that has an issue VM runs only on that VM's runner. The runner version is the one this Paws runs; a source checkout without one installs the release that https://github.com/pmdroid/paws-app/releases/latest redirects to. If creating the VM or installing the runner fails, Paws marks the VM failed with the reason, deletes it at the provider, and frees its place in the member's allowance. The item is then placed as any other: in a new issue VM, or on a runner when no VM provider is usable. When the provider refuses to create the VM with HTTP 401, 402 or 403 (a bad key, an unpaid account or a missing permission), Paws holds that provider for the workspace for 30 minutes and raises the alert "A VM provider refused to create issue VMs" with the provider's message. While it is held, Paws creates no VMs with it, and items run on runners as they do with issue VMs off; after 30 minutes Paws tries once more. A VM that fails after it was running is replaced instead, keeping the item's session. Every 10 minutes Paws asks the cloud provider whether each awake or asleep issue VM still exists. When the provider no longer has it, Paws marks it deleted and the item is placed again; any other provider error leaves the VM as it is. A VM whose runner hasn't enrolled 15 minutes after Paws started creating it is failed the same way. Creating the VM, installing packages, installing the runner and enrolling it share those 15 minutes, and none of them starts once the time is up or Paws has stopped.

### Hetzner Cloud (operator-managed issue VMs)

Hetzner is for short-lived **issue VMs**, not member VM pools. Operators configure it for a separate staging installation first; ordinary startup, repository YAML, and the connection UI cannot turn it on. No custom image or inbound SSH is required.

- Set `PAWS_HETZNER_ISSUE_VM` to the trusted JSON profile with `placement: false` initially. Include the exact stock Ubuntu `image`, `serverType`, `location`, stable `installationId`, and provider `size` (`vcpus`, `memoryGb`, `diskGb`). Use a dedicated Hetzner project for this installation; do not point independent Paws databases at the same project and installation ID.
- Set `firewallId` to use a dedicated existing Cloud Firewall with an empty rule list, or omit it to have Paws create and reuse a deny-inbound firewall on the first VM create. Paws verifies its identity, ownership and empty rules before booting. It does not create a Cloud Network: [Hetzner Cloud Firewalls don't cover private Network traffic](https://docs.hetzner.com/cloud/firewalls/faq/#can-firewalls-secure-traffic-to-my-private-hetzner-cloud-networks).
- Pin `runnerVersion` and the release package digests in `runnerSha256` by architecture. Provide the public HTTPS enrollment `controlPlaneUrl`, HTTPS runner `runnerApiUrl`, and local `serverCaFile` for the runner CA. Place the dedicated provider token in `$PAWS_HOME/secrets/hetzner-token` as a private secret file. These values are operator settings, never repository input.
- Provide an unexpired `quote` for the exact profile: `currency: "USD"`, `location`, `serverType`, tax-inclusive `serverHourlyUsdMicros` and `primaryIpv4HourlyUsdMicros`, `hourlyCeilingUsdMicros`, and `expiresAt` as Unix milliseconds. The reservation is a conservative estimate for known server and IP charges, not an invoice or provider-side spending cap. Paws permits only one unresolved allocation per installation.
- Verify the standalone provider lifecycle and a disposable end-to-end runner check-in before using `placement: true` outside staging. The scheduler prefers eligible self-hosted VMs, exe.dev, and Boat; for a Hetzner canary, keep those out of the staging placement pool. The canary only accepts work that fits the approved size and does not require extra repository packages. Paws verifies the firewall and owned addresses before boot. Stock Ubuntu cloud-init sets up the pinned runner with short-lived enrollment; provider power-on alone is not runner readiness. Hetzner VMs are retired by verified deletion, not suspended for reuse.

To check the first boot path offline from a source checkout, run `bun test test/vm-provider-hetzner.test.ts test/issue-vm-first-boot.test.ts test/issue-vm-enrollment.test.ts test/issue-vm-hetzner-runtime.test.ts test/hetzner-issue-vm-allocation.test.ts`. The tests use fake provider responses and simulated guest commands. They create no servers and cannot measure package installation time on stock Ubuntu.

Cloud-init limits each package operation, download and enrollment to the time left on the original one-use credential, reserving five seconds to stop a timed-out process. If installation takes too long, leave the VM tracked for cleanup. A replacement VM needs a fresh enrollment.

For rollback, set `placement: false` and restart while **keeping the provider profile, project token, and installation ID**. This closes admission but lets Paws reconcile and retire owned VMs. Remove the provider configuration only after there are no tracked resources or open allocations. Unknown create outcomes keep the allocation open until the exact server and billed IPs can be verified; an empty list alone is not proof that an uncertain request never created a server.

The Paws-managed firewall is retained when individual VMs are deleted. It is not created at startup or by a health check, and Paws never updates or deletes it. Back up the Paws database: the firewall's durable ownership claim lives there. If a firewall create response is lost, Paws reuses the matching resource once it is visible, but never sends a second create while the claim is unresolved. If no matching firewall can be recovered, inspect the dedicated project before taking any action. You can supply the ID of an operator-verified empty firewall to resume admission without retrying the uncertain create; remove a retained managed firewall manually only after all of its VMs and their IPs are gone.

## Paws reachable only on Tailscale

The VM must reach Paws on both ports: 8787 for enrollment and 8788 for the runner's mTLS connection. When `PAWS_PUBLIC_URL` or `PAWS_RUNNER_URL` is a Tailscale hostname such as `https://agentbox.tailnet-name.ts.net:8787`, an exe.dev VM cannot reach it from the internet. Paws stays private, and the VM joins your tailnet instead.

1. In the Tailscale admin console, under **Settings > Keys**, generate an auth key that is:

   - **Reusable**, so each VM installation can use it.
   - **Pre-approved** (pre-authorized), so the VM joins without a manual approval.
   - **Tagged** `tag:paws-runner`, so the ACL below applies and the VM is not owned by your user.
   - **Not ephemeral**, so a stopped VM is not removed from the tailnet.

   Save it on Workspace › Runner VMs.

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

With the key saved, provisioning adds a `tailnet` step after the install and before enrollment. The VM installs a pinned Tailscale static release whose SHA-256 Paws checks before unpacking. No install script runs. On an exe.dev VM, before the join it installs and enables `systemd-resolved` with exe.dev's resolver (`169.254.169.254`) as its upstream in `/etc/systemd/resolved.conf.d/paws-upstream.conf`, and links `/etc/resolv.conf` to its stub. A boat VM keeps its own systemd-resolved, which already works with Tailscale. tailscaled then configures MagicDNS through resolved, and `*.localhost` names resolve to loopback as on Ubuntu CI. The VM then joins with `tailscale up --hostname=<vm name>` and waits until it resolves the Paws host and `/health` answers. Last, it checks that it resolves github.com, the Paws host and `probe.localhost` (to a loopback address); a failure ends the step with "the VM cannot resolve *.localhost names" and the check's output. A VM that is already on the tailnet repeats the resolved setup, which changes nothing once in place, and both checks.

The auth key never appears on a command line. The VM makes a fresh RSA key in its root-only stage directory, Paws sends the auth key encrypted to it, and the VM decrypts it into a root-only mode 0600 file. That file is deleted right after `tailscale up`, whether the join succeeded or failed. The key is not logged and not put in the agent environment.

Without a saved Tailscale auth key, the step is skipped and a Paws on a public URL provisions as before. When `PAWS_PUBLIC_URL` or `PAWS_RUNNER_URL` ends in `.ts.net` and the key is missing, Create VM refuses before it calls exe.dev and names the missing key and the URL that needs it. With `PAWS_RUNNER_URL` set, the VM's runner connects to that origin instead of the `PAWS_PUBLIC_URL` host.

If the step fails, the Runners page shows a `tailnet:` message. `cannot resolve <host>` usually means MagicDNS is off for the tailnet. `<url> did not answer` usually means the ACL does not let `tag:paws-runner` reach port 8787.

## Provider settings and installation permissions

Workspace › Runner VMs renders the fields declared by each installed provider. Any admin of the workspace can edit them: the Boat issue VM snapshot, the exe.dev runner-image and standalone options, and the Hetzner profile, placement switch and first token. Members can't open the page. The existing connection controls still manage and check exe.dev and Boat credentials.

The installation must already have an approved profile in `PAWS_HETZNER_ISSUE_VM`. The UI writes the initial Hetzner token to the encrypted credential store, does not return the token, and cannot replace an existing token. Saving a token is not a live connectivity or provisioning test. Opt into provider smoke tests separately and use a dedicated test account.

For a new installation that has not allocated Hetzner VMs, you can instead supply `PAWS_HETZNER_UI_PROFILES`: a JSON object keyed by profile name. Each value uses the approved `PAWS_HETZNER_ISSUE_VM` shape, with `placement` absent or false. Include the operator-approved stock Ubuntu image, server type, region, size, runner package pins and trust roots, and a matching current USD quote. Set an existing empty inbound firewall ID or omit it to use the managed deny-inbound firewall; private networks are not supported.

1. A workspace admin selects an approved profile under Workspace › Runner VMs. Restart all Paws processes to load it, then save the initial token in the same card. Selection is immutable so pending and existing allocations cannot be redirected to another account, installation namespace, shape, or firewall.
2. Placement is off until both the host enables `PAWS_HETZNER_UI_ALLOW_PLACEMENT=1` and a workspace admin enables **Allow new Hetzner Issue VMs** in the card. Restart all Paws processes when applying either switch. A stale quote, missing token, or removed or mismatched catalogue profile still blocks new VMs.
3. Turning placement off keeps the original configuration for existing VM cleanup. To renew the quote or update the trusted runner release, edit the catalogue entry under the same profile name without changing its allocation identity, then restart. Existing deployments configured directly using `PAWS_HETZNER_ISSUE_VM` keep their configuration and rollout path; the UI does not migrate them.

Paws estimates Hetzner costs from the quoted server and primary IPv4 rates. It rounds each allocation up to whole hours within each UTC month, including time powered off or waiting for deletion. The estimate does not apply invoice caps.

If a provider shows **Plugin not installed**, restore it with the original account to retry cleanup. Otherwise, use the remote ID shown to admins to check and remove the VM and any billable addresses at the provider. Removing a saved key or snapshot setting leaves the remote VM intact. Paws keeps the identifier until the driver confirms deletion.

### When monthly spend is unknown

Paws uses the hourly rate recorded when an exe.dev or Boat VM woke up, even if the provider later retired that size. If a VM wakes after its size disappears from the catalogue, the new interval can have no saved rate. For any interval with no saved rate, Paws looks up the size in the current catalogue. If that lookup fails, Workspace › Issue VMs shows **Unknown** and pauses cloud starts and wakes across the workspace. Raising the monthly limit cannot clear the hold.

An admin can use a configured VM host for new work and ask the Paws operator to restore the missing provider or catalogue entry with a verified price. Check that the total appears again under Workspace › Issue VMs. A closed interval stops affecting the monthly limit at the next UTC month boundary. An unpriced VM that remains awake in the new month can block cloud placement again.

## Troubleshoot issue VMs in a test workspace

Use a staging installation with a dedicated Linear project and a separate provider account with spending limits. Delegating the test issue can incur charges. Keep diagnostics disabled in production.

Set `PAWS_ISSUE_VM_DEBUG` to a JSON object with the Paws `workspaceId`, Linear workspace UUID (`organizationId`), and Linear `teamId` and `projectId` UUIDs. Restart Paws. If any identifier is missing or invalid, diagnostics stay unavailable.

1. Sign in as a workspace admin who belongs to the test team. In Workspace › Debug, enter a new test issue key and select **Check test issue**.
2. Follow the Linear link and delegate the issue to Paws. The check alone does not start a VM.
3. Check the issue again and open its run. Confirm the runner reports **Ready** and the run starts. If you see **Reused issue VM**, this run did not test a fresh installation.
4. Stop the issue and confirm the provider has cleaned up the test resources.
