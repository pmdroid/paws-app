# Issue VM base disk

`base-disk.sh` builds the base disk that issue VMs on a VM host start from: Ubuntu 24.04 with Docker, kind, the common build tools and the Paws runner, and no SSH host keys, machine id, cloud-init state, runner enrollment, credentials or logs from the build. It runs on the VM host as root, for the host's own architecture (arm64 or amd64), because the build boots the image once in Cloud Hypervisor under KVM.

## Build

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

On amd64 the files are `cloud-hypervisor-static-v54.1` and `ch-97eeb7b09-CLOUDHV.fd`. The host also needs `mkfs.vfat` and `mcopy`.

The VM units are not part of `paws-runner.service`, so they keep running when the runner daemon stops or crashes. When `/etc/systemd/system/paws-issue-vm@.service` exists, the daemon sends Paws the issue VMs whose units run, at start and every 30 seconds after, and gets back the host's slots, VM size and issue VMs, each with the state Paws wants it in. It compares them with the running units. It keeps a VM that is creating, awake, asleep or unknown. It stops one that is deleting or gone from Paws, one Paws wants asleep once its sign-in check passes (see below), a second unit for the same VM or slot, or one past the host's slots; on a runner that is not a VM host in Paws, every VM is gone. It starts each creating VM, and each awake or asleep VM Paws wants awake, that doesn't run, in the lowest free slot, and starts none past the host's slots. When a pass started or stopped a unit, the daemon sends Paws the running units again, so Paws sees a VM wake or sleep within one pass. Paws's issue VM lifecycle waits on these reports for a VM on a VM host: it counts a VM awake while its unit runs and asleep once it stops, and it treats a VM as missing when the host's runner is revoked. For each creating VM whose runner hasn't enrolled and whose unit doesn't run, Paws's list carries a single-use bootstrap token for the VM's member, valid for 10 minutes; a new token replaces the VM's unused ones. A creating VM that can't get a token, because its member may no longer own a runner or the workspace has too many pending enrollments, is held: the daemon doesn't start it (`issue_vm_waiting … reason=enrollment`) until a later pass brings a token. The daemon puts it in `/var/lib/paws-runner/issue-vm-enroll/<id>` (mode `0600`) before it starts that VM. The unit takes the file and deletes it, and the seed's cloud-init user data writes the token and the host's `/etc/paws-runner/config.json` into the VM, enrolls the runner as `paws-vm-<id>`, retrying every 15 seconds for the token's 10 minutes, and starts `paws-runner.service`. Paws records that runner on the issue VM, and counts a new VM created only once its unit runs and its runner has enrolled. A VM on a host runner from before bootstrap tokens never gets one, so it counts as created once its unit runs. The user data also gives each of the config's host names its own relay address, `10.199.0.<n>`, in the VM's `/etc/hosts`, so the runner reaches Paws through the host's relay ([network rules](../../docs/runner-enrollment.md#network-rules-for-issue-vms)). Each start, stop, refused sleep and wait for a slot is an `issue_vm_started`, `issue_vm_stopped`, `issue_vm_sleep_refused` or `issue_vm_waiting` line in the runner's journal. To look at them:

```sh
systemctl list-units 'paws-issue-vm@*'
journalctl -u 'paws-issue-vm@*' -u 'paws-issue-vm-sleep-check@*'
journalctl -u paws-runner.service | grep issue_vm_
```

### Sign-in check before sleep

Stopping a VM unit powers the guest off, and the agents' sign-ins live on a tmpfs in the guest, so the daemon stops a VM that Paws wants asleep only after the guest says no sign-in is left. It starts `paws-issue-vm-sleep-check@<id>-<slot>-<vcpus>-<memory gb>.service`, a oneshot that runs as `paws-issue-vm`, checks that the VM's own unit runs, and connects to the guest's vsock port 7101 through `vsock.sock`. In the guest, `paws-sleep-check.socket` (installed and enabled by `provision.sh`) answers by running `paws-runner runner sleep-check` as `paws-runner`. The unit fails unless that check exits 0, and leaves the guest's answer in `/run/paws-issue-vm-sleep-check/<instance>.out` for the daemon. While the check fails or can't run, the daemon keeps the VM running and sends Paws the reason in its next report, and Paws fails the sleep with it; the daemon checks again on its next pass while Paws still wants the VM asleep. A VM started from a base disk without the socket, or by a `vm.sh` without `--vsock`, can't answer, so it never sleeps: rebuild the base disk and restart such VMs. Stopping a VM that is deleting, gone from Paws, a duplicate or past the host's slots runs no check. The daemon tells Paws it runs this check (`sleepCheck` in its report), and Paws tells a host that a VM wants asleep only after that. A runner release without the check keeps such a VM running, and the sleep fails at its deadline instead of losing sign-ins.
