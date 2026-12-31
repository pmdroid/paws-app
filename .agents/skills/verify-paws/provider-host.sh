set -euo pipefail
test "$(cat /sys/class/dmi/id/product_name)" = paws-provider-proof
test -c /dev/kvm || { echo PAWS failed-nested-kvm >/dev/ttyS1; exit 1; }
test -b /dev/vdc
stage=setup
trap 'echo "PAWS failed-$stage-$LINENO" >/dev/ttyS1' ERR
cd /root/provider
install -D -m 755 vm.sh /opt/paws-runner/deploy/issue-vm/vm.sh
install -D -m 644 /dev/null /etc/paws-runner/vm-host
install -m 755 mcopy /usr/local/bin/mcopy
install -m 755 bun /usr/local/bin/bun
install -d -m 755 /opt/qemu-img
install -m 755 qemu-img/* /opt/qemu-img
cat >/usr/local/bin/qemu-img <<EOF
#!/bin/sh
exec /opt/qemu-img/$(cat qemu-img/loader) --library-path /opt/qemu-img /opt/qemu-img/qemu-img "\$@"
EOF
chmod 755 /usr/local/bin/qemu-img
install -D -m 755 cloud-hypervisor /var/lib/paws-issue-vm/host/cloud-hypervisor
install -m 644 firmware.fd /var/lib/paws-issue-vm/host
install -m 644 *.service /etc/systemd/system
install -m 644 host.js /opt/host.js
install -m 640 -g paws-runner config.json /etc/paws-runner/config.json
install -m 600 -o paws-runner enrollment /var/lib/paws-runner/enrollment
# Why: Paws ships no host network rules; these are the ones the microVM setup guide documents.
sysctl -qw net.ipv4.ip_forward=1
nft -f - <<'RULES'
table inet paws_vms {
  chain input {
    type filter hook input priority 0; policy accept;
    iifname "pawsvm*" ct state established,related accept
    iifname "pawsvm*" drop
  }
  chain forward {
    type filter hook forward priority 0; policy accept;
    iifname "pawsvm*" meta nfproto ipv6 drop
    iifname "pawsvm*" oifname "pawsvm*" drop
    oifname "pawsvm*" ct state established,related accept
    oifname "pawsvm*" drop
  }
  chain postrouting {
    type nat hook postrouting priority 100; policy accept;
    ip saddr 10.199.0.0/16 oifname != "pawsvm*" masquerade
  }
}
RULES
systemd-sysusers /root/provider/paws-issue-vm.sysusers
install -d -m 711 /var/lib/paws-issue-vm-state
for rule in *.polkit; do install -D -m 644 "$rule" "/etc/polkit-1/rules.d/49-${rule%.polkit}.rules"; done
systemctl daemon-reload
echo 'PAWS disk' >/dev/ttyS1
stage=disk
# Why: `vm-host init` downloads the hypervisor, so an offline host puts the base disk in place the way it does.
base=/var/lib/paws-issue-vm
tar --no-same-owner -xf /dev/vdc -C "$base"
image=$(basename "$base"/*.raw)
chmod 444 "$base/$image"
jq -n --arg image "$image" '{image: $image, runner: null, retired: []}' >"$base/host/base.json"
chmod 644 "$base/host/base.json"
install -d -m 711 -o paws-runner -g paws-runner /var/lib/paws-issue-vm-disks
stage=host
echo 'PAWS host' >/dev/ttyS1
cd /var/lib/paws-runner
runuser -u paws-runner -- /usr/local/bin/bun --no-env-file /opt/host.js >/dev/ttyS1
