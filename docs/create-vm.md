# Issue VMs and existing runner VMs

Open **Workspace › Virtual machines** to set up a [VM host](runner-enrollment.md#add-the-host) for microVMs or choose a cloud provider. A machine hosting microVMs needs KVM. Cloud providers include [exe.dev](https://exe.dev), [Boat](https://boat.dev) and Hetzner Cloud.

A runner Paws creates always gets Docker for agent jobs. The install step adds Docker Engine (the distro's `docker.io` package) when the image has none, runs the installer with `PAWS_RUNNER_DOCKER_ACCESS=grant`, then checks as `paws-runner`, the user agents run as, that `docker info` answers on `/run/paws-agent-docker/docker.sock`. That daemon is `paws-agent-docker.service`, a user unit of `paws-runner`'s systemd user manager, so its containers get cgroups ([Docker access for runner work](runner-enrollment.md#docker-access-for-runner-work)). If it doesn't within 30 seconds, the install fails with that reason instead of finishing a runner without Docker.

## Who may create and change VMs

Paws creates issue VMs only. Older versions also created VMs for individual members. The Runners page still lists those until a workspace admin selects **Delete VM**, and new work never runs on them. If a setup was unfinished when you updated Paws, it ends with a failure and can only be deleted. Members should ask an admin to set up issue VMs.

Under **Settings › VM costs**, each member sees their own VMs and how many they have in use, for example "1 of 2 in use". While as many are in use as they can have, their next work waits. An admin sets the number under **Workspace › Virtual machines**.

## Give Paws an exe.dev token

[Install the exe.dev plugin](plugins.md#install-a-plugin) first. You can save its key after the restart.

Generate an exe.dev API token that may run `new`, `ls`, `ssh`, `rm`, `pause`, `resume` and `share show`, and save it on the exe.dev page.

Paws runs `share show` before and after it creates a VM, and each time it wakes one. Paws gives the VM work only if exe.dev says that it is private and has no share links. Access you gave to people or teams in exe.dev, or through single sign-on, doesn't stop it. If the token may not run `share show`, Paws creates and wakes no exe.dev VM. A sleeping one stays asleep until you save a token that may.

Each provider has its own page under **Workspace › Plugins**, with its key, its settings and a check. **Workspace › Virtual machines** shows the state of every provider and links to its page.

## Choose the provider

Each repository says where its VMs run, in [`vm.providers`](#choose-providers-for-a-repository) of its `.agents/paws.yaml`. The dashboard has no order and no switch for it. Under **Workspace › Virtual machines › Cloud providers** you see which providers are ready and what the others need. To keep Paws from making VMs at a provider at all, remove its key after its VMs are gone.

## boat

[Install the Boat plugin](plugins.md#install-a-plugin) first. You can save its key after the restart.

[boat](https://boat.dev) rents Ubuntu VMs in Germany, Finland and France, billed per second. Create an API key (it starts with `boat_`) with boat's `full-sandbox` scopes: create, read, update, stop, resume, delete and exec, plus `network.write`. Save it on the Boat page under Workspace › Plugins.

Paws creates each boat VM with auto-stop turned off, since a runner that stops after an hour is no use. boat's trial plan refuses that, and creating a VM fails with "boat's plan does not allow turning auto-stop off; a runner VM needs that." Turn off zero data retention on the boat account too: with it on, boat deletes a stopped VM, and Paws then reports the VM as missing.

Paws asks Boat for a sandbox with `boat-only` inbound and an empty inbound allowlist at creation, including when launching from a snapshot. Public SSH, forwarded ports, and hosted ports are blocked; authenticated Boat management commands still work. Paws verifies that Boat reports an empty inbound allowlist before runner bootstrap and before marking the runner ready. On resume it verifies the saved allowlist before starting and waits for enforced policy before treating the sandbox as awake. The key needs access to read and write network policy and a plan with network controls. A refusal blocks provisioning rather than falling back to an open VM. See [Boat’s network settings](https://docs.boat.dev/api/reference/sandboxes/create-sandbox).

## Issue VMs

Each item runs in its own issue VM. Paws makes it at the first provider in the repository's list that can take it. It skips a VM host without room, a provider whose plugin isn't installed or that has no key, and a provider on hold.

### Choose providers for a repository

Every repository lists its providers in `.agents/paws.yaml` on `main`, or on the folder's branch for a folder on this computer:

```yaml
version: 1
vm:
  providers: [boat, host]
```

Paws tries them from left to right and creates no VM anywhere else. This example uses Boat first, and a VM host when Boat is on hold. List `host` to allow your VM hosts. A provider in the list still needs its plugin and its key, and the monthly limits still apply.

The list is required. Without the file or without `vm.providers` in it, the repository gets no new VM: its work waits, and the issue page shows the lines to add. VMs that already exist keep running.

When no listed provider can take the item, it waits and says why for each one, for example that Boat isn't installed or has no key. It doesn't move to another provider. When the requested size fits none of them, the item waits and names the largest size they offer. Hetzner Cloud can't install `vm.packages`, so a list with only `hetzner` and a file with packages also waits.

If Paws can't read the file, or the file is invalid, new issue VMs for that repository wait until it can. An item that could belong to several repositories uses only the providers that all of them allow. Paws picks the repository first when they have none in common, when none of the common ones can take the item now, when one of the files can't be read, or when there are more than 8 repositories. A changed list applies to new VMs, and existing ones stay where they are. The issue page says when the provider came from this file.

Paws picks the smallest catalog size that fits the repository's `vm.resources` in `.agents/paws.yaml`. For exe.dev issue VMs, exe.dev uses the team's default pool when one is configured. Two monthly limits hold cloud VMs: one for each member's own work and one for everyone together. Admins set both under **Workspace › Virtual machines**, and both are $50 until changed. Each member sees what they spent this month under **Settings › VM costs**. Paws starts or wakes a cloud VM only while both have room.

Paws prepares its own boat snapshot, so a new Boat issue VM doesn't install the runner and the agents each time. After an update of Paws or a change of the installed agents, and only if a workspace used a Boat issue VM in the last 14 days, it creates one small VM in the background, installs that runner version and the programs of your installed agents, saves the VM as a boat snapshot, starts a second VM from it to check it, and deletes both. No runner token, tailnet identity or account is in the snapshot. Until it is ready, new VMs start from the newest older snapshot with the same runner version. Without one, or if it can't be used, they install the runner first, which takes a few minutes. If an agent can't be installed, Paws prepares a snapshot without agents and tries again after 6 hours. Paws keeps the newest two of its snapshots; their names start with `paws-runner-`. If boat's plan refuses saved snapshots, Paws tries again after a week; after any other failure, after 6 hours. The time of these two VMs is billed by boat and isn't part of the monthly limits. To turn this off, switch off **Prepare a snapshot for each Paws version** on the Boat page under Workspace › Plugins.

A snapshot of your own on the same page is optional. Set it per workspace to start each new Boat issue VM from that one instead. When no VM host in the list is online or free, Paws uses the next provider in the list, and the item waits if there is none.

Paws creates the VM, from the snapshot when one is set, installs the runner and enrolls it with a single-use token bound to that VM. The runner takes work only for its own item, and an item that has an issue VM runs only on that VM's runner. It keeps the [sign-ins of your agents](runner-enrollment.md#agent-sign-ins-on-issue-vms) in memory only, and only Paws renews them. The runner version is the one this Paws runs; a source checkout without one installs the newest release in the Paws apt repository, or the one that https://github.com/pmdroid/paws-app/releases/latest redirects to when that repository doesn't answer. A VM keeps the runner it was made with: after an update of Paws, a VM with an older runner is replaced at its item's next turn once nothing runs on it, keeping the item's session ([updates](runner-enrollment.md#how-a-runner-reads-and-hands-over-code)). If creating the VM or installing the runner fails, Paws marks the VM failed with the reason, deletes it at the provider, and frees its place in the member's allowance. The item is then placed as any other: in a new issue VM, once a VM provider is usable. When the provider refuses to create the VM with HTTP 401, 402 or 403 (a bad key, an unpaid account or a missing permission), Paws holds that provider for the workspace for 30 minutes and raises the alert "A VM provider is paused" with the provider's message. Paws pauses it the same way when VMs can't reach Paws ([the check before each VM](#the-check-before-each-vm)). While it is held, Paws creates no VMs with it, and items use another provider in their list or wait; after 30 minutes Paws tries once more. A VM that fails after it was running is replaced instead, keeping the item's session. Every 10 minutes Paws asks the cloud provider whether each awake or asleep issue VM still exists. When the provider no longer has it, Paws marks it deleted and the item is placed again; any other provider error leaves the VM as it is. A VM whose runner hasn't enrolled 15 minutes after Paws started creating it is failed the same way. Creating the VM, installing packages, installing the runner, enrolling it and installing the item's agent share those 15 minutes, and none of them starts once the time is up or Paws has stopped.

A VM works for the issue it was made for and for no other, so new work always starts on a new VM. While its issue isn't finished, for example because a question is open, the VM sleeps once its runner says that no agent sign-in is left on it, and keeps its disk for as long as **Sleeping VMs** under **Workspace › Virtual machines** says, 1 hour by default; the next turn wakes it, or gets a new VM with the saved session once that time has passed. When its issue is finished, Paws deletes the sleeping VM within seconds.

When a turn has no result 10 minutes after its time limit and the time to save its state, or a VM is still awake 30 minutes after Paws wanted it asleep, Paws deletes the VM without asking it, and the next turn of the issue starts on a new VM from the last saved session. While Paws can't reach the VM's provider both rules wait, and their time counts again from the provider's first answer.

When the agent can't start on a cloud VM after 3 retries and no work is open there, Paws deletes the VM and continues on a new one from the last saved session, within the usual limits. The journal line is `issue_vm_recycled` with `reason=prepare`. While work is still open there, Paws keeps trying until it ends. Paws replaces the VM once. If the agent can't start on the new VM either, it asks you. Your answer `retry` tries again on that same VM; only if the agent still can't start after 3 more retries does Paws replace it. On your own runner or VM host, Paws asks after the first 3 retries.

Your [agent plugins](plugins.md) say which programs a VM needs. While Paws makes a VM, it gives the VM that list, and the VM installs the programs from npm. The implementer's agent comes first, and the VM is ready once it is there. A VM started from a snapshot only downloads what changed. Without a snapshot, the VM must reach `https://registry.npmjs.org`. While the agent is being installed, the item waits and shows it. If the download fails, the item shows the reason, and the same VM tries again every 2 minutes. When the 15 minutes are over, the VM is failed with that reason and the item gets a new one. The journal line `issue_vm_agent_ready` says how long the wait for the agent took.

A VM that is ready gets no other list. It keeps its agents as they are until Paws deletes it, so an agent plugin that you install or update is on the VMs made after that. When the next turn of an issue needs an agent that its VM doesn't have, Paws deletes that VM once nothing runs on it and starts the turn on a new one.

### Hetzner Cloud issue VMs

[Install the Hetzner plugin](plugins.md#install-a-plugin) first. You can save its key after the restart.

Hetzner is for short-lived **issue VMs**. A workspace admin sets it up on the Hetzner Cloud page under **Workspace › Plugins**; no environment variable, config file or custom image is needed, and repository YAML can't change it. Use a dedicated Hetzner Cloud project for this Paws, and don't point another Paws database at the same project.

1. In the Hetzner Cloud console, create a read and write API token in that project.
2. On that page, fill in the token, the **Location** (such as `fsn1`), and the **Server type** (such as `cpx31`). Leave **Existing firewall ID** empty to have Paws create its own deny-inbound Cloud Firewall on the first VM, or give the ID of a dedicated firewall with no rules. Select **Save settings**.
3. Restart Paws to apply the settings.

When you save, Paws checks the token, server type and location with Hetzner, reads the VM's CPU, memory and disk from the server type, reads the hourly price of the server type and of its public IPv4 address in that location from Hetzner's price list, and pins the runner release it installs: the version this Paws runs, or the latest release from a source checkout, with the checksum that release publishes for the server type's architecture. It generates the installation ID that labels its servers once and keeps it. The token is stored in the encrypted credential store and is never shown again; leave the field blank to keep it. After an update of Paws, Hetzner places no new VMs until you save again, because a VM with another runner release than Paws would be replaced at its next turn. Save again to pin the new release, or to read Hetzner's current prices. Paws counts the price with VAT, and converts a project that bills in euros to US dollars at the European Central Bank's reference rate of that day, rounded up.

A Hetzner VM boots on the public internet without a tailnet, so this Paws needs a public HTTPS address (`PAWS_RUNNER_ENROLLMENT_URL`, or `PAWS_PUBLIC_URL` without it), as every remote runner does. The page says when one is missing, and Paws creates no Hetzner VMs until it is there. Paws does not create a Cloud Network: [Hetzner Cloud Firewalls don't cover private Network traffic](https://docs.hetzner.com/cloud/firewalls/faq/#can-firewalls-secure-traffic-to-my-private-hetzner-cloud-networks).

The token, location, server type and firewall can't change while a Hetzner VM is open, because Paws deletes each VM with the account and firewall it was created with. To stop new VMs, take `hetzner` out of `vm.providers` in your repositories; Paws still deletes the existing ones.

The canary accepts only work that fits the server type and needs no extra repository packages, and Paws permits one unresolved Hetzner allocation per installation. Paws verifies the firewall and owned addresses before boot. Stock Ubuntu 24.04 cloud-init installs the pinned runner with a short-lived enrollment; provider power-on alone is not runner readiness. Hetzner VMs are retired by verified deletion, not suspended for reuse.

To check the Hetzner plugin on its own, offline from a source checkout, run `bun run test:area vm`, or just `bun test test/hetzner-ui-setup.test.ts test/issue-vm-hetzner-runtime.test.ts test/vm-provider-hetzner.test.ts test/issue-vm-first-boot.test.ts test/issue-vm-enrollment.test.ts test/hetzner-issue-vm-allocation.test.ts`. The tests use fake provider responses and simulated guest commands. They create no servers and cannot measure package installation time on stock Ubuntu.

Cloud-init limits each package operation, download and enrollment to the time left on the original one-use credential, reserving five seconds to stop a timed-out process. If installation takes too long, leave the VM tracked for cleanup. A replacement VM needs a fresh enrollment.

For rollback, stop new VMs as above while **keeping the token, location, server type and installation ID**. This closes admission but lets Paws reconcile and retire owned VMs. Remove the provider configuration only after there are no tracked resources or open allocations. Unknown create outcomes keep the allocation open until the exact server and billed IPs can be verified; an empty list alone is not proof that an uncertain request never created a server.

The Paws-managed firewall is retained when individual VMs are deleted. It is not created at startup or by a health check, and Paws never updates or deletes it. Back up the Paws database: the firewall's durable ownership claim lives there. If a firewall create response is lost, Paws reuses the matching resource once it is visible, but never sends a second create while the claim is unresolved. If no matching firewall can be recovered, inspect the dedicated project before taking any action. You can supply the ID of an operator-verified empty firewall to resume admission without retrying the uncertain create; remove a retained managed firewall manually only after all of its VMs and their IPs are gone.

## Choose how VMs reach Paws

**Workspace › Virtual machines › Network** starts on **Automatic**. Paws then uses the installed network plugin, such as Tailscale, once its key is saved. Without one it uses **Direct**. It also stays on Direct when several network plugins are ready, or when `PAWS_RUNNER_ENROLLMENT_URL` has a public address or one in a network you listed. The page shows the network that runs now, the one after a restart, and why. A choice of your own always wins over Automatic. A change takes effect when Paws restarts. Finish or stop running work first: a VM keeps the address it was made with.

The network is for VMs from a cloud provider. MicroVMs on your own VM hosts keep the address of their host's runner, and Hetzner VMs always need [a public one](#hetzner-cloud-issue-vms).

With **Direct**, the VM needs a route to one address: `PAWS_RUNNER_ENROLLMENT_URL`, or `PAWS_PUBLIC_URL` without it, normally on port 8787. Use a reachable address on the internet, or a VPN you already manage and that the VM's image connects to. Direct installs no VPN software. Before enrollment the VM checks `/health` and name resolution.

For example, on a WireGuard network, use an image with WireGuard already connected, set that address to `https://paws.wg.internal:8787`. Add `10.8.0.0/24` and `*.wg.internal` as private networks. Save and restart Paws. The Network section shows the choice, the last VM reach check and the last preview that opened. [Live previews](closeout-policy.md#review-a-live-preview) can bind to a listed address.

Only list networks you trust. With local sign-in, devices that can reach your published HTTPS address from these networks can use Paws as its owner.

### The check before each VM

Before Paws creates a cloud VM or builds a VM snapshot, it checks that the VM will be able to reach it:

- With a network plugin such as Tailscale, this computer must be connected to the network, and the plugin must accept its saved key. Paws uses an answer about the key for 10 minutes. A plain Tailscale auth key can only be tested by a VM that joins.
- With Direct, the address must not be this computer's own or a private one. A name counts as private when this computer finds only private addresses for it, as with split DNS. If your VMs reach that address through a VPN of your own, list the network or the name under **Private networks**.

When the check fails, or a new VM can't join the network or reach `/health`, Paws pauses that provider for the workspace for 30 minutes and creates no more VMs there. The waiting items and the alert name the network and what to fix. Paws tries again sooner when it starts, when you save the network plugin's key, when **Check now** on its page passes, and when this computer gets its address in the network. VMs that already exist keep working and wake up without this check, and VMs on your own VM hosts start as before.

## Paws reachable only on Tailscale

With Tailscale, cloud VMs reach a Paws that nobody else on the internet can reach. Paws needs no public address and no certificate for them.

Install Tailscale on the Paws computer and sign in to it. Install the Tailscale network plugin under **Workspace › Plugins**, then follow the steps below and restart Paws. With **Automatic**, Paws uses Tailscale from then on.

Paws asks Tailscale for this computer's name, such as `paws.tailnet-name.ts.net`, and serves its runners at that name on port 8791 (`PAWS_RUNNER_NETWORK_PORT`), only on the computer's Tailscale address. This address uses HTTP inside the tailnet, which Tailscale encrypts, and only serves runners: the dashboard is not on it. Paws starts serving it once Tailscale is connected, also when that happens after Paws started. If you rename the computer in Tailscale, new VMs get the new name. VMs that already exist keep the old one and can't reach Paws any more, so create them again.

If you set `PAWS_RUNNER_ENROLLMENT_URL` to a Tailscale address yourself, VMs use that address and its port instead. Allow that port below in place of 8791.

1. In the Tailscale admin console, under **Settings > Trust credentials**, create an OAuth client for the tag `tag:paws-runner` with these scopes:

   - **Auth Keys** (`auth_keys`, write), so Paws can make one key for each VM.
   - **Devices Core** (`devices:core`, write), so Paws can remove a VM from the tailnet when it deletes the VM.
   - **Policy File** (`policy_file:read`) and **DNS** (`dns:read`), read only. Paws needs them only for the setup check below.

   Save the client secret (`tskey-client-…`) under **Workspace › Plugins › Tailscale**. The client belongs to the tailnet, not to the person who made it, so it keeps working when that person leaves. For each VM Paws makes a single-use, pre-approved key tagged `tag:paws-runner` that expires after 10 minutes, and only that key reaches the VM; the client secret stays with Paws. VMs join as lasting devices, not ephemeral ones, so a stopped VM is not removed from the tailnet while it sleeps. When Paws deletes a VM, it also removes the VM's device from the tailnet.

   An auth key still works in the same field. Under **Settings > Keys**, make it reusable, pre-approved, tagged `tag:paws-runner` and not ephemeral. Every VM then shares that key, Paws can't remove deleted VMs from the tailnet, and only the next VM join tests it.

2. In the tailnet policy file, declare the tag and let `tag:paws-runner` reach only the Paws host on port 8791. Replace `100.x.y.z` with the Paws machine's Tailscale IP, and keep your existing rules:

   ```json
   {
     "tagOwners": {
       "tag:paws-runner": ["autogroup:admin"]
     },
     "hosts": {
       "paws": "100.x.y.z"
     },
     "acls": [{ "action": "accept", "src": ["tag:paws-runner"], "dst": ["paws:8791"] }]
   }
   ```

   With grants instead of ACLs, the rule is `{ "src": ["tag:paws-runner"], "dst": ["paws"], "ip": ["tcp:8791"] }`. Nothing else should accept `tag:paws-runner` as a source.

3. With an OAuth client saved, Paws checks the setup every 6 hours and when you press **Check now** on the Tailscale page. It tests that the client signs in and has its scopes, makes a test key tagged `tag:paws-runner` and deletes it, reads the devices, looks in the policy file for an owner of the tag, a rule that lets it reach other machines and a rule that lets people reach it for previews, and checks that MagicDNS is on. A missing read scope or rule shows as something to fix and doesn't stop VMs. Tailscale has no way to report HTTPS certificates. Live previews need them, and so do VMs that reach Paws over HTTPS.

With the key saved, provisioning runs the `network` step after the install and before enrollment. The VM installs a pinned Tailscale static release whose SHA-256 Paws checks before unpacking. No install script runs. On an exe.dev VM, before the join it installs and enables `systemd-resolved` with exe.dev's resolver (`169.254.169.254`) as its upstream in `/etc/systemd/resolved.conf.d/paws-upstream.conf`, and links `/etc/resolv.conf` to its stub. A boat VM keeps its own systemd-resolved, which already works with Tailscale. tailscaled then configures MagicDNS through resolved, and `*.localhost` names resolve to loopback as on Ubuntu CI. The VM then joins with `tailscale up --hostname=<vm name>` and waits until it resolves the Paws host and `/health` answers. Last, it checks that it resolves github.com, the Paws host and `probe.localhost` (to a loopback address); a failure ends the step with "the VM cannot resolve *.localhost names" and the check's output. A VM that is already on the tailnet repeats the resolved setup, which changes nothing once in place, and both checks.

The VM's auth key never appears on a command line. The VM makes a fresh RSA key in its root-only stage directory, Paws sends the auth key encrypted to it, and the VM decrypts it into a root-only mode 0600 file. That file is deleted right after `tailscale up`, whether the join succeeded or failed. The key is not logged and not put in the agent environment.

A failure in the network step names the address that failed. Check MagicDNS when a name cannot resolve, and the access policy and port when the VM cannot reach Paws.

## Provider settings and installation permissions

Each provider's page under Workspace › Plugins shows the settings the provider declares. Any admin of the workspace can edit them: the Boat issue VM snapshot, the exe.dev runner-image and standalone options, and the Hetzner settings above. Only admins can open these pages, and Paws never shows a saved key. The exe.dev and Boat pages also save, check, replace and remove the provider's key. If you remove a plugin, Paws keeps its key and settings for when you install it again. To stop or delete a VM that is still open, Paws needs the plugin. If someone else saved the settings after you opened the page, Paws refuses your save and asks you to reload. A Hetzner save that Hetzner refuses, or that can't be checked, shows the reason and saves nothing.

Paws estimates Hetzner costs from the saved server and primary IPv4 prices. It rounds each allocation up to whole hours within each UTC month, including time powered off or waiting for deletion. The estimate does not apply invoice caps.

If a provider shows **Plugin not installed**, restore it with the original account to retry cleanup. Otherwise, use the remote ID shown to admins to check and remove the VM and any billable addresses at the provider. Removing a saved key or snapshot setting leaves the remote VM intact. Paws keeps the identifier until the driver confirms deletion.

### When monthly spend is unknown

Paws uses the hourly rate recorded when an exe.dev or Boat VM woke up, even if the provider later retired that size. If a VM wakes after its size disappears from the catalogue, the new interval can have no saved rate. For any interval with no saved rate, Paws looks up the size in the current catalogue. If that lookup fails, Workspace › Virtual machines shows **Unknown** and pauses cloud starts and wakes across the workspace. Raising a monthly limit cannot clear the hold.

An admin can use a configured VM host for new work and ask the Paws operator to restore the missing provider or catalogue entry with a verified price. Check that the total appears again under Workspace › Virtual machines. A closed interval stops affecting the monthly limits at the next UTC month boundary. An unpriced VM that remains awake in the new month can block cloud placement again.

## Troubleshoot issue VMs in a test workspace

Use a staging installation with a dedicated Linear project and a separate provider account with spending limits. Delegating the test issue can incur charges. Keep diagnostics disabled in production.

Set `PAWS_ISSUE_VM_DEBUG` to a JSON object with the Paws `workspaceId`, Linear workspace UUID (`organizationId`), and Linear `teamId` and `projectId` UUIDs. Restart Paws. If any identifier is missing or invalid, diagnostics stay unavailable.

1. Sign in as a workspace admin who belongs to the test team. In **Workspace › Virtual machines › Test a VM**, enter a new test issue key and select **Check test issue**.
2. Follow the link to the issue in your tracker and delegate it to Paws. The check alone does not start a VM.
3. Check the issue again and open its run. Confirm the runner reports **Ready** and the run starts.
4. Stop the issue and confirm the provider has cleaned up the test resources.
