#!/bin/bash
set -euo pipefail
export LC_ALL=C

lib=${PAWS_ISSUE_VM_LIB:-/var/lib/paws-issue-vm/host}
state=${PAWS_ISSUE_VM_STATE:-/var/lib/paws-issue-vm-state}
disks=${PAWS_ISSUE_VM_DISKS:-/var/lib/paws-issue-vm-disks}
enroll=${PAWS_ISSUE_VM_ENROLL:-/var/lib/paws-runner/issue-vm-enroll}
config=${PAWS_ISSUE_VM_CONFIG:-/etc/paws-runner/config.json}
proc=${PAWS_ISSUE_VM_PROC:-/proc}
user=paws-issue-vm
runner=paws-runner
id_pattern='^[0-7][0-9A-HJKMNP-TV-Z]{25}$'
live='active|activating|deactivating|reloading|refreshing'

die() {
  printf '%s\n' "$1" >&2
  exit 2
}

parse() {
  local extra
  IFS=- read -r id slot cpus memory extra <<<"$1"
  [[ -z $extra && $id =~ $id_pattern && $slot =~ ^[1-9][0-9]{0,2}$ && $cpus =~ ^[1-9][0-9]?$ && $memory =~ ^[1-9][0-9]{0,2}$ ]] ||
    die "Bad issue VM: $1"
  ((slot <= 254 && cpus <= 32 && memory <= 128)) || die "Issue VM out of range: $1"
  instance=$1
  dir=$state/$id
  seed=$state/seed-$id
  disk=
  local found=("$disks/$id"-*-*.qcow2)
  if ((${#found[@]} == 1)) && [[ ${found[0]##*/} =~ ^$id-[1-9][0-9]{1,2}-[1-9][0-9]{0,2}\.qcow2$ ]]; then disk=${found[0]}; fi
  tap=pawsvm$slot
  host_ip=10.199.$slot.1
  guest_ip=10.199.$slot.2
}

others() {
  systemctl list-units --all --plain --no-legend --no-pager "paws-issue-vm@$1" |
    awk -v self="paws-issue-vm@$instance.service" -v live="^($live)\$" '$1 != self && $3 ~ live { print $1 }'
}

write_seed() {
  mkdir -p -m 0700 "$seed"
  cat >"$seed/meta-data" <<EOF
instance-id: $id-$slot
local-hostname: paws-vm-${id,,}
EOF
  cat >"$seed/network-config" <<EOF
version: 2
ethernets:
  id0:
    match: { name: "en*" }
    addresses: [ "$guest_ip/24" ]
    routes: [ { to: default, via: "$host_ip" } ]
    nameservers: { addresses: [ "1.1.1.1", "9.9.9.9" ] }
EOF
  user_data >"$seed/user-data"
  rm -f "$seed.img"
  truncate -s 8M "$seed.img"
  mkfs.vfat -n CIDATA "$seed.img" >/dev/null
  mcopy -o -i "$seed.img" "$seed"/* ::/
  rm -rf "$seed"
  chown "root:$user" "$seed.img"
  chmod 0440 "$seed.img"
}

user_data() {
  local staged=$enroll/$id token= packages= agents=
  local package install=:
  if [[ -e $staged || -L $staged ]]; then
    if [[ -f $staged && ! -L $staged ]]; then
      token=$(head -n 1 "$staged" | head -c 300)
      packages=$(sed -n '2p' "$staged" | head -c 10100)
      agents=$(sed -n '3p' "$staged" | head -c 65)
    fi
  fi
  if [[ ! $token =~ ^[A-Za-z0-9_-]{16,256}$ || ! -f $config || -L $config ]]; then
    rm -f "$staged"
    printf '#cloud-config\n{}\n'
    return
  fi
  for package in $packages; do
    [[ $package =~ ^[a-z0-9][a-z0-9+.-]{0,99}$ ]] || die "Invalid issue VM package"
  done
  if [[ -n $agents ]]; then
    [[ $agents =~ ^[a-f0-9]{64}$ ]] || die "Invalid issue VM agent list checksum"
    agents="  - path: /etc/paws-runner/agents.sha256
    content: \"$agents\\n\"
    owner: root:root
    permissions: \"0644\"
"
  fi
  if [[ -n $packages ]]; then
    install="(apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y -- $packages) >/run/paws-apt.log 2>&1 || { (printf 'PAWS_APT_FAILURE '; tail -c 240 /run/paws-apt.log | tr '[:cntrl:]' ' '; echo) >/dev/ttyS0; exit 1; }"
  fi
  cat <<EOF
#cloud-config
write_files:
  - path: /etc/paws-runner/config.json
    encoding: b64
    content: $(base64 -w0 "$config")
    owner: root:paws-runner
    permissions: "0640"
  - path: /var/lib/paws-bootstrap/enrollment-token
    encoding: b64
    content: $(printf '%s' "$token" | base64 -w0)
    owner: root:root
    permissions: "0600"
${agents}runcmd:
  - [sh, -c, "$install; code=1; for try in \$(seq 40); do /opt/paws-runner/bin/paws-runner runner enroll --config /etc/paws-runner/config.json --name paws-vm-${id,,} --token-file /var/lib/paws-bootstrap/enrollment-token && code=0 && break; sleep 15; done; rm -f /var/lib/paws-bootstrap/enrollment-token; [ \$code -eq 0 ] && systemctl enable --now paws-runner.service"]
EOF
}

prepare() {
  [[ -n $disk && -f $disk && ! -L $disk ]] || die "No disk for $id in $disks"
  [[ -z $(others "$id-*") ]] || die "Issue VM $id already runs"
  [[ -z $(others "*-$slot-*-*") ]] || die "Slot $slot is taken"
  mkdir -p "$state"
  chmod 0711 "$state"
  mkdir -p "$dir"
  # Security: The runner daemon reads a failed package install from the guest's serial log, so its group may open that file by name and list nothing.
  chown "$user:$runner" "$dir"
  chmod 0710 "$dir"
  rm -f "$dir/api.sock" "$dir/serial.log"
  (umask 077 && : >"$dir/serial.log")
  chown "$user:$runner" "$dir/serial.log"
  chmod 0640 "$dir/serial.log"
  write_seed
  # Security: paws-runner owns the disk folder and could swap the file for a link, so chown never follows one.
  chown -h "$user" "$disk"
  rm -f "$dir/disk"
  (umask 022 && printf '%s\n' "$disk" >"$dir/disk")
}

run() {
  [[ -n $disk ]] || disk=$(<"$dir/disk")
  exec "$lib/cloud-hypervisor" --kernel "$lib/firmware.fd" \
    --disk "path=$disk,image_type=qcow2,backing_files=on" "path=$seed.img,readonly=on,image_type=raw" \
    --cpus "boot=$cpus" --memory "size=${memory}G" \
    --net "tap=$tap,ip=$host_ip,mask=255.255.255.0,mac=52:54:00:c7:00:$(printf %02x "$slot")" \
    --serial "file=$dir/serial.log" --console off --api-socket "path=$dir/api.sock"
}

clean() {
  if [[ -z $(others "$id-*") ]]; then
    rm -f "$dir/api.sock"
    rm -rf "$seed" "$seed.img"
    if [[ -n $disk && -f $disk && ! -L $disk ]]; then chown -h root "$disk"; fi
  fi
}

unseed() {
  local pid=${MAINPID:-} fd
  [[ $pid =~ ^[1-9][0-9]*$ ]] || return 0
  for _ in $(seq 600); do
    for fd in "$proc/$pid/fd/"*; do
      if [[ $(readlink "$fd" 2>/dev/null) == "$seed.img" ]]; then
        rm -f "$seed.img" "$enroll/$id"
        return 0
      fi
    done
    [[ -d $proc/$pid ]] || return 0
    sleep 0.1
  done
}

case "${1:-}" in
prepare | run | unseed | clean)
  parse "${2:-}"
  "$1"
  ;;
*)
  printf '%s\n' "Usage: vm.sh prepare|run|unseed|clean ID-SLOT-VCPUS-MEMORY_GB" >&2
  exit 2
  ;;
esac
