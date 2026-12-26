import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function openssl(root: string, args: string[]) {
  const result = Bun.spawnSync(["/usr/bin/openssl", ...args], {
    cwd: root,
    env: { PATH: "/usr/bin:/bin", HOME: root },
  });
  assert.equal(result.exitCode, 0, result.stderr.toString());
}

const EC = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes"];

export function createRunnerCaFixture(root: string, altNames: string) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const caPath = join(root, "ca.pem");
  openssl(root, [
    ...["req", "-x509", ...EC, "-keyout", "ca.key", "-out", caPath, "-days", "1"],
    ...["-subj", "/CN=Paws private CA", "-config", "/dev/null"],
    ...["-addext", "basicConstraints=critical,CA:TRUE"],
  ]);
  const issue = (name: string) => {
    const keyPath = join(root, `${name}.key`);
    const certPath = join(root, `${name}.pem`);
    writeFileSync(join(root, `${name}.ext`), `subjectAltName=${altNames}\n`);
    openssl(root, [
      ...["req", ...EC, "-keyout", keyPath, "-out", `${name}.csr`],
      ...["-subj", `/CN=${name}`, "-config", "/dev/null"],
    ]);
    openssl(root, [
      ...["x509", "-req", "-in", `${name}.csr`, "-CA", caPath, "-CAkey", "ca.key"],
      ...["-CAcreateserial", "-out", certPath, "-days", "1", "-extfile", `${name}.ext`],
    ]);
    chmodSync(keyPath, 0o600);
    return {
      keyPath,
      certPath,
      tls: { key: readFileSync(keyPath, "utf8"), cert: readFileSync(certPath, "utf8") },
    };
  };
  return { caPath, ca: readFileSync(caPath, "utf8"), issue };
}
