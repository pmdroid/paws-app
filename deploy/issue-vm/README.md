# Issue VM base disk

`base-disk.sh` builds the base disk that issue VMs on a VM host start from: Ubuntu 24.04 with Docker, kind, the common build tools and the Paws runner, and no SSH host keys, machine id, cloud-init state, runner enrollment, credentials or logs from the build. It runs on the VM host as root, for the host's own architecture (arm64 or amd64), because the build boots the image once in Cloud Hypervisor under KVM.

## Build

Issue VMs need the runner release of the Paws they work for. Paws never upgrades the runner in a VM: after an update of Paws it replaces each VM whose runner is another release at its issue's next turn. The base disk gets the runner release pinned as `PAWS_RUNNER_VERSION` in `image.env`, with its checksums, and the host doesn't build or change base disks by itself. So for each Paws update, pin its runner release there, build a new base disk and use it for new VMs before you update Paws. Until then the host's new VMs start with the old runner, and Paws keeps those VMs, because replacing them would only make another VM with the same runner.

The guest shares 256 MiB of temporary storage across account homes and OpenCode sessions. The host does not rebuild base disks automatically. Older images keep the 64 MiB limit even after a runner upgrade. Rebuild the base disk and use the new image for new guests to get the larger limit. Existing guest disks keep their original limit.

The host needs `curl`, `git`, `qemu-img`, `mkfs.vfat` and `mcopy` (dosfstools and mtools), `losetup`, `nft`, `ip`, `ssh` and `ssh-keygen`, `/dev/kvm`, and internet access for the guest.

```sh
sudo deploy/issue-vm/base-disk.sh build --out /var/lib/paws-issue-vm
```

The build downloads the pinned Cloud Hypervisor binary, its UEFI firmware and the Ubuntu cloud image into `/var/lib/paws-issue-vm-build/cache` and checks each against `image.env`. The guest installs the pinned `paws-runner` package from the Paws apt repository at `https://get.paws.boo/apt` and downloads `kind`, and checks both the same way. The build converts the cloud image to a raw disk (16 GB by default; `--size` changes it), boots it with a NoCloud seed (an 8 MB vfat disk labelled `CIDATA`), and waits for the guest to provision, seal and power off. Then it mounts the disk, clears the logs written during shutdown, and refuses the image if any SSH host key, machine id, cloud-init instance, runner enrollment, runner state, `authorized_keys` or Docker engine id is left, or if the pinned runner release, the overcommit setting or the enabled sign-in check socket is missing. It reads the runner's release links inside the image, so the host doesn't need that runner release itself.

The result is `paws-issue-vm-<ubuntu serial>-runner-<version>-<arch>.raw` in the output folder, with its line in `SHA256SUMS`. Write it to a thin volume with `dd conv=sparse` or copy it with `cp --sparse=always`; the root partition grows to the volume on first boot.

While the build VM runs, the script gives it the tap device `pawsimg0` with `10.199.250.1/24` on the host and `10.199.250.2` in the guest, turns on IPv4 forwarding and adds the nftables table `paws_image_build` to masquerade its traffic. It removes the table and restores forwarding when it exits. A host firewall that drops forwarded traffic in another table (Docker's `FORWARD` policy, for one) must allow `pawsimg0`. `PAWS_IMAGE_TAP`, `PAWS_IMAGE_NET` (the first three octets), `PAWS_IMAGE_CPUS`, `PAWS_IMAGE_MEMORY`, `PAWS_IMAGE_TIMEOUT` (seconds, 1800 by default) and `PAWS_IMAGE_WORK` change these.

### Build without GitHub

Cloud Hypervisor, its firmware and `kind` come from GitHub. To build where GitHub is blocked, download them beforehand into one folder, under the names GitHub gives them, and name the folder in `PAWS_IMAGE_FILES`:

| File on arm64                     | File on amd64             | Download from                                                                         |
| --------------------------------- | ------------------------- | ------------------------------------------------------------------------------------- |
| `cloud-hypervisor-static-aarch64` | `cloud-hypervisor-static` | `https://github.com/cloud-hypervisor/cloud-hypervisor/releases/download/v54.1/<file>` |
| `CLOUDHV_EFI.fd`                  | `CLOUDHV.fd`              | `https://github.com/cloud-hypervisor/edk2/releases/download/ch-97eeb7b09/<file>`      |
| `kind-linux-arm64`                | `kind-linux-amd64`        | `https://github.com/kubernetes-sigs/kind/releases/download/v0.30.0/<file>`            |

```sh
sudo PAWS_IMAGE_FILES=/srv/paws-files deploy/issue-vm/base-disk.sh build --out /var/lib/paws-issue-vm
```

The build then takes these three files only from that folder. It checks each against `image.env` before it uses it, and stops when one is missing or its checksum differs, naming the file and the folder. The hypervisor and firmware are copied to the cache, and `kind` goes to the guest on the seed, which is 32 MB in this case. `check` takes the hypervisor and firmware from the folder too when `PAWS_IMAGE_FILES` is set. The host still needs `https://cloud-images.ubuntu.com`, and the guest the Ubuntu package archive and `https://get.paws.boo`.

## Check

```sh
sudo deploy/issue-vm/base-disk.sh check /var/lib/paws-issue-vm/paws-issue-vm-20261017-runner-0.1.149-arm64.raw
```

`check` verifies the image against `SHA256SUMS` beside it, inspects a copy the same way the build does, boots that copy with a throwaway `paws` user and SSH key, and waits for SSH. Over SSH it checks that the VM made its own machine id and SSH host keys, has no runner enrollment, runs a container on Docker, reaches the agents' rootless Docker daemon, starts and deletes a kind cluster, and has `vm.overcommit_memory=1`. Then it copies the paws-app checkout the script sits in (its committed `HEAD`) into the VM and runs `bun install --frozen-lockfile` and `bun run knip` there with the runner's Bun, on the default 4 GB VM.

## The VM host marker

A machine with the file `/etc/paws-runner/vm-host` is a VM host. Every other machine is an issue VM, whether or not it has `/etc/paws-runner/issue-vm` (`provision.sh` writes that one in the base disk). A VM host runs no agents. The `paws-runner` package puts the same units on every machine, but `paws-agent@.service`, `paws-runner-agents.path` and `.service`, and `paws-runner-packages.path` and `.service` don't start where the marker exists, and package configuration enables none of them there. On a VM host it puts no polkit rule for agent turns in place and sets up no rootless Docker, linger or user namespace setting; the installer refuses `--docker-access` there. Package configuration prints the role it chose, with the files that role gets, as a `runner_role` line, and refuses a machine with both markers. The runner on a VM host doesn't check for a user manager or user namespaces in its heartbeat.

Create the marker on the VM host before you run the **Add a machine** command ([add the host](../../docs/runner-enrollment.md#add-the-host)):

```sh
sudo install -D -o root -g root -m 0644 /dev/null /etc/paws-runner/vm-host
```

On a host where the runner is already installed, create the marker and run `sudo dpkg-reconfigure paws-runner`: it removes the polkit rule for agent turns. It leaves the agent watchers enabled but stopped, and rootless Docker and linger as they are; reinstall the host to be rid of them.

## Disks

Each issue VM gets its own thin snapshot of the base disk, named by its issue VM id, in the LVM volume group `paws-issue-vms`. The group lives on a sparse file, `/var/lib/paws-runner/issue-vms/pool.img`, attached as a loop device. Set up a VM host once, as root, with the pool size in GB and a built base disk:

```sh
install -m 0755 deploy/issue-vm/disk.sh /usr/local/sbin/paws-issue-vm-disk
install -m 0644 deploy/issue-vm/paws-issue-vm-pool.service 'deploy/issue-vm/paws-issue-vm-disk@.service' /etc/systemd/system/
install -m 0644 deploy/issue-vm/paws-issue-vm-disk.polkit /etc/polkit-1/rules.d/60-paws-issue-vm-disk.rules
paws-issue-vm-disk init 400 /var/lib/paws-issue-vm/paws-issue-vm-20261017-runner-0.1.149-arm64.raw
systemctl daemon-reload
systemctl enable paws-issue-vm-pool.service
```

`init` makes the sparse file, the volume group, a thin pool on 95% of it and the read-only volume `base` with the image written sparsely. `paws-issue-vm-pool.service` attaches the file and activates the group at boot, before `paws-runner.service`.

## VMs

Each issue VM runs as one Cloud Hypervisor process in its own unit, `paws-issue-vm@<id>-<slot>-<vcpus>-<memory gb>.service`, under the service user `paws-issue-vm` with only the `kvm` group and `CAP_NET_ADMIN` for its TAP. Set up a VM host once, as root, after the disks, with the Cloud Hypervisor binary and firmware the build fetched:

```sh
install -m 0755 deploy/issue-vm/vm.sh /usr/local/sbin/paws-issue-vm
install -m 0644 deploy/issue-vm/paws-issue-vm.sysusers /etc/sysusers.d/paws-issue-vm.conf
systemd-sysusers
install -d -m 0755 /usr/local/lib/paws-issue-vm
install -d -m 0711 /var/lib/paws-issue-vm-state
install -m 0755 /var/lib/paws-issue-vm-build/cache/cloud-hypervisor-static-aarch64-v54.1 /usr/local/lib/paws-issue-vm/cloud-hypervisor
install -m 0644 /var/lib/paws-issue-vm-build/cache/ch-97eeb7b09-CLOUDHV_EFI.fd /usr/local/lib/paws-issue-vm/firmware.fd
install -m 0644 'deploy/issue-vm/paws-issue-vm@.service' 'deploy/issue-vm/paws-issue-vm-sleep-check@.service' /etc/systemd/system/
install -m 0644 deploy/issue-vm/paws-issue-vm.polkit /etc/polkit-1/rules.d/60-paws-issue-vm.rules
systemctl daemon-reload
```

On amd64 the files are `cloud-hypervisor-static-v54.1` and `ch-97eeb7b09-CLOUDHV.fd`. The host also needs `mkfs.vfat` and `mcopy`. Then add the host's network rules ([Network for microVMs](#network-for-microvms)): without them a VM can't enroll.

The VM units are not part of `paws-runner.service`, so they keep running when the runner daemon stops or crashes. When `/etc/systemd/system/paws-issue-vm@.service` exists, the daemon sends Paws the issue VMs whose units run, at start and every 30 seconds after, and gets back the host's slots, VM size and issue VMs, each with the state Paws wants it in. It compares them with the running units. It keeps a VM that is creating, awake, asleep or unknown. It stops one that is deleting or gone from Paws, one Paws wants asleep once its sign-in check passes (see below), a second unit for the same VM or slot, or one past the host's slots; on a runner that is not a VM host in Paws, every VM is gone. It starts each creating VM, and each awake or asleep VM Paws wants awake, that doesn't run, in the lowest free slot, and starts none past the host's slots. When a pass started or stopped a unit, the daemon sends Paws the running units again, so Paws sees a VM wake or sleep within one pass. Paws's issue VM lifecycle waits on these reports for a VM on a VM host: it counts a VM awake while its unit runs and asleep once it stops, and it treats a VM as missing when the host's runner is revoked. For each creating VM whose runner hasn't enrolled and whose unit doesn't run, Paws's list carries a single-use bootstrap token for the VM's member, valid for 10 minutes; a new token replaces the VM's unused ones. A creating VM that can't get a token, because its member may no longer own a runner or the workspace has too many pending enrollments, is held: the daemon doesn't start it (`issue_vm_waiting … reason=enrollment`) until a later pass brings a token. The daemon puts it in `/var/lib/paws-runner/issue-vm-enroll/<id>` (mode `0600`) before it starts that VM. The unit takes the file and deletes it, and the seed's cloud-init user data writes the token and the host's `/etc/paws-runner/config.json` into the VM, enrolls the runner as `paws-vm-<id>`, retrying every 15 seconds for the token's 10 minutes, and starts `paws-runner.service`. Paws records that runner on the issue VM, and counts a new VM created only once its unit runs and its runner has enrolled. A VM on a host runner from before bootstrap tokens never gets one, so it counts as created once its unit runs. The VM's runner uses the same `controlPlaneUrl` as the host's runner, and reaches it only as far as the host's own rules let it ([Network for microVMs](#network-for-microvms)). Each start, stop, refused sleep and wait for a slot is an `issue_vm_started`, `issue_vm_stopped`, `issue_vm_sleep_refused` or `issue_vm_waiting` line in the runner's journal. To look at them:

```sh
systemctl list-units 'paws-issue-vm@*'
journalctl -u 'paws-issue-vm@*' -u 'paws-issue-vm-sleep-check@*'
journalctl -u paws-runner.service | grep issue_vm_
```

### Sign-in check before sleep

Stopping a VM unit powers the guest off, and the agents' sign-ins live on a tmpfs in the guest, so the daemon stops a VM that Paws wants asleep only after the guest says no sign-in is left. It starts `paws-issue-vm-sleep-check@<id>-<slot>-<vcpus>-<memory gb>.service`, a oneshot that runs as `paws-issue-vm`, checks that the VM's own unit runs, and connects to the guest's vsock port 7101 through `vsock.sock`. In the guest, `paws-sleep-check.socket` (installed and enabled by `provision.sh`) answers by running `paws-runner runner sleep-check` as `paws-runner`. The unit fails unless that check exits 0, and leaves the guest's answer in `/run/paws-issue-vm-sleep-check/<instance>.out` for the daemon. While the check fails or can't run, the daemon keeps the VM running and sends Paws the reason in its next report, and Paws fails the sleep with it; the daemon checks again on its next pass while Paws still wants the VM asleep. A VM started from a base disk without the socket, or by a `vm.sh` without `--vsock`, can't answer, so it never sleeps: rebuild the base disk and restart such VMs. Stopping a VM that is deleting, gone from Paws, a duplicate or past the host's slots runs no check. The daemon tells Paws it runs this check (`sleepCheck` in its report), and Paws tells a host that a VM wants asleep only after that. A runner release without the check keeps such a VM running, and the sleep fails at its deadline instead of losing sign-ins.

## Network for microVMs

Paws and the runner set up no network rules for issue VMs. You add them once, when you set up the VM host. What Paws does is only this: Cloud Hypervisor creates the TAP `pawsvm<slot>` with the host address `10.199.<slot>.1/24` (that is why `paws-issue-vm@.service` keeps `CAP_NET_ADMIN`), and the seed gives the guest `10.199.<slot>.2/24`, the host as its gateway and public DNS, `1.1.1.1` and `9.9.9.9`. The host offers no DNS. Until you add the rules below, a VM reaches only its own TAP address on the host, so its runner can't enroll.

The VM's runner uses the `controlPlaneUrl` in the host's `/etc/paws-runner/config.json`, the same address as the host's runner. The guest looks its name up in public DNS and can't read the host's `/etc/hosts`, so the name needs a public DNS record (one that points to a private or Tailscale address is fine), or the URL takes an IP address that the certificate covers. A Tailscale name (`<machine>.<tailnet>.ts.net`) and a name of your own in `/etc/hosts` don't resolve in a VM.

Set up these:

- **Forwarding and NAT**, so VMs reach the internet: `net.ipv4.ip_forward=1`, and masquerade for `10.199.0.0/16` out of the uplink.
- **No traffic from a VM to the host or to another VM.** It never leaves the machine, so a firewall or VLAN on your network never sees it. Without these rules, agent code in a VM can reach every service on the host, Paws's database and keys too when Paws runs there, and the other issue VMs.
- **Optionally, no traffic to your network**: private ranges and the metadata address `169.254.169.254`, when the host sits on a network that VMs shouldn't reach, such as an office network or a cloud with a metadata service.
- **Paws's address.** When Paws runs on the host itself, the VM reaches it through its gateway: open only the port of `controlPlaneUrl` from `pawsvm*`. With a [private enrollment address](../../docs/runner-enrollment.md#a-private-enrollment-address) (port `8789` by default) that port serves runners only, so VMs still can't reach the dashboard. When Paws is at an address on your network or your tailnet, allow that one address and port, before any block of private ranges. For a Tailscale address, also masquerade VM traffic out of `tailscale0`, because the tailnet takes traffic only from the host's own Tailscale address; the example masquerades out of every device but the TAPs, `tailscale0` included. VMs get no Tailscale and no Tailscale key.
- **Rootful Docker** sets the `FORWARD` policy to `DROP`, which drops VM traffic too: add accept rules for `pawsvm+` to its `DOCKER-USER` chain, as below.
- **IPv6**: drop it from VMs, unless you route it to them on purpose. The seed gives them no IPv6 address.

On a host with rootful Docker, add these, here with `eth0` as the uplink, and the same pair for `tailscale0` when Paws is on your tailnet. Add them again after each restart, for example from a oneshot unit ordered `After=docker.service`. An accept in `DOCKER-USER` doesn't skip the drops in the table below: a packet has to pass every table.

```sh
iptables -I DOCKER-USER -i pawsvm+ -o eth0 -j ACCEPT
iptables -I DOCKER-USER -i eth0 -o pawsvm+ -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
```

An example follows. It passes `nft -c` on nftables 1.0.9 and loads, twice over, into an empty network namespace, but it hasn't been run on a VM host yet, so try it on yours with the checks after it. Save it as `/etc/nftables.d/paws-vms.nft`, after `sudo mkdir -p /etc/nftables.d`. Its first two lines remove the table it replaces, in the same step, so loading it again leaves no rule twice:

```nft
table inet paws_vms
delete table inet paws_vms
table inet paws_vms {
  chain input {
    type filter hook input priority 0; policy accept;
    iifname "pawsvm*" ct state established,related accept
    # iifname "pawsvm*" tcp dport 8789 accept   # only if Paws runs on this host: the port runners use
    iifname "pawsvm*" drop
  }
  chain forward {
    type filter hook forward priority 0; policy accept;
    iifname "pawsvm*" meta nfproto ipv6 drop
    iifname "pawsvm*" oifname "pawsvm*" drop
    oifname "pawsvm*" ct state established,related accept
    oifname "pawsvm*" drop
    # only if Paws is at an address on your network or tailnet, before the block below:
    # iifname "pawsvm*" ip daddr 100.90.1.2 tcp dport 8789 accept
    # optional block of your network, private ranges and the metadata address:
    # iifname "pawsvm*" ip daddr { 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10, 169.254.0.0/16 } drop
  }
  chain postrouting {
    type nat hook postrouting priority 100; policy accept;
    ip saddr 10.199.0.0/16 oifname != "pawsvm*" masquerade
  }
}
```

Turn on forwarding, load the rules, and keep both across restarts:

```sh
echo net.ipv4.ip_forward=1 | sudo tee /etc/sysctl.d/60-paws-vms.conf
sudo sysctl --system
sudo nft -c -f /etc/nftables.d/paws-vms.nft && sudo nft -f /etc/nftables.d/paws-vms.nft
echo 'include "/etc/nftables.d/paws-vms.nft"' | sudo tee -a /etc/nftables.conf
sudo systemctl enable nftables.service
sudo nft list table inet paws_vms
```

Ubuntu's `/etc/nftables.conf` starts with `flush ruleset`. At boot that runs before Docker, but restarting `nftables.service` later removes Docker's rules too, so after a change load the file with `nft -f` as above.

To check the rules, start a change that has the agent run these in its VM's shell and write the output to a file. The first two must answer (`-k` because only reaching it counts here), the rest must time out:

```sh
curl -sS -m 5 -o /dev/null -w '%{http_code}\n' https://get.paws.boo/apt/paws.gpg
curl -sSk -m 5 -o /dev/null -w '%{http_code}\n' <controlPlaneUrl>/health
curl -sS -m 5 http://10.199.<slot>.1:8787/              # the host, through the VM's own gateway
curl -sS -m 5 http://<host's network address>:8787/     # the host, at its address on your network
curl -sS -m 5 http://10.199.<other slot>.2:22/          # another VM
```
