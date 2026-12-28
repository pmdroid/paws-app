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
install -D -m 644 issue-vm-network.py /opt/paws-runner/deploy/linux/issue-vm-network.py
install -m 644 host.js /opt/host.js
install -m 640 -g paws-runner config.json /etc/paws-runner/config.json
install -m 600 -o paws-runner enrollment /var/lib/paws-runner/enrollment
echo '10.0.2.100 paws.test' >>/etc/hosts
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
