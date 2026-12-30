function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

const INSTALLER = "https://get.paws.boo";

/* Why: A serverCa that this Paws no longer gives, as after a move to plain HTTP or to a public CA, would stop the runner, so the merge drops it. */
const MERGE_CONFIG =
  'import json,sys; p="/etc/paws-runner/config.json"; c=json.load(open(p)); c.pop("serverCa",None); c.update(json.loads(sys.argv[1])); open(p,"w").write(json.dumps(c,indent=2)+"\\n")';

export function hostEnrollmentCommand(
  enrollment: { token: string; name: string; config: object },
  docker: boolean,
  prepareVersion?: string,
): string {
  if (prepareVersion !== undefined && !/^\d+\.\d+\.\d+$/.test(prepareVersion))
    throw new Error("Expected a published runner version.");
  const config = JSON.stringify(enrollment.config);
  return [
    'cd "$(mktemp -d)"',
    `curl -fsSL -o install.sh ${INSTALLER}`,
    ...(prepareVersion
      ? ["sudo test ! -e /etc/paws-runner"]
      : [
          "{ sudo env DEBIAN_FRONTEND=noninteractive dpkg --force-confdef --force-confold --configure -a || true; }",
        ]),
    `sudo sh install.sh --runner ${docker ? "--docker-access" : "--no-docker-access"}${prepareVersion ? " --version=" + prepareVersion : ""}`,
    ...(prepareVersion
      ? [
          `grep -Fxq 'PAWS_RUNNER_VERSION=${prepareVersion}' /opt/paws-runner/deploy/issue-vm/image.env`,
          "sudo test ! -e /etc/paws-runner/config.json",
        ]
      : []),
    `printf '%s\\n' ${shellQuote(enrollment.token)} | sudo install -o root -g root -m 0600 /dev/stdin /etc/paws-runner/enrollment-token`,
    `if sudo test -e /etc/paws-runner/config.json; then sudo python3 -I -c ${shellQuote(MERGE_CONFIG)} ${shellQuote(config)}; else printf '%s\\n' ${shellQuote(config)} | sudo install -o root -g paws-runner -m 0640 /dev/stdin /etc/paws-runner/config.json; fi`,
    `sudo /opt/paws-runner/bin/paws-runner runner enroll --config /etc/paws-runner/config.json --name ${shellQuote(enrollment.name)} --token-file /etc/paws-runner/enrollment-token`,
    "sudo rm -f /etc/paws-runner/enrollment-token",
    "sudo systemctl enable --now paws-runner.service",
    ...(prepareVersion
      ? [
          "sudo /opt/paws-runner/bin/paws-runner runner vm-host init --build",
          "sudo /opt/paws-runner/bin/paws-runner runner vm-host status",
        ]
      : []),
  ].join(" && \\\n  ");
}
