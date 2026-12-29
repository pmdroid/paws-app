set -euo pipefail
test "$(cat /sys/class/dmi/id/product_name)" = paws-provider-proof
test -c /dev/kvm || { echo PAWS failed-nested-kvm >/dev/ttyS1; exit 1; }
test -b /dev/vdc
test ! -e /var/lib/paws-runner/issue-vms
stage=setup
trap 'echo "PAWS failed-$stage-$LINENO" >/dev/ttyS1' ERR
cd /root/provider
install -D -m 755 vm.sh /opt/paws-runner/deploy/issue-vm/vm.sh
install -m 755 disk.sh /opt/paws-runner/deploy/issue-vm/disk.sh
install -D -m 644 /dev/null /etc/paws-runner/vm-host
install -m 755 mcopy /usr/local/bin/mcopy
install -m 755 bun /usr/local/bin/bun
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
echo 'PAWS pool' >/dev/ttyS1
stage=pool
mkdir /var/tmp/guest
tar -xf /dev/vdc -C /var/tmp/guest
/opt/paws-runner/deploy/issue-vm/disk.sh init 64 /var/tmp/guest/*.raw
systemctl start paws-issue-vm-pool.service
stage=host
echo 'PAWS host' >/dev/ttyS1
cd /var/lib/paws-runner
runuser -u paws-runner -- /usr/local/bin/bun --no-env-file /opt/host.js >/dev/ttyS1
