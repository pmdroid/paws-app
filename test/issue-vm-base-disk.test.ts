import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, test } from "bun:test";

const source = resolve(import.meta.dir, "../deploy/issue-vm");
const hypervisorUrl =
  "https://github.com/cloud-hypervisor/cloud-hypervisor/releases/download/v54.1/cloud-hypervisor-static";
const firmwareUrl =
  "https://github.com/cloud-hypervisor/edk2/releases/download/ch-97eeb7b09/CLOUDHV.fd";
const kindUrl =
  "https://github.com/kubernetes-sigs/kind/releases/download/v0.30.0/kind-linux-amd64";
const runnerUrl = "https://get.paws.boo/apt/pool/main/p/paws-runner/paws-runner_1.2.3_amd64.deb";
const ubuntuUrl = "https://cloud-images.ubuntu.com/noble/20261017/noble-server-cloudimg-amd64.img";
const provided = {
  "cloud-hypervisor-static": "the hypervisor",
  "CLOUDHV.fd": "the firmware",
  "kind-linux-amd64": "#!/bin/sh\nexit 0\n",
};
const remote: Record<string, string> = {
  [hypervisorUrl]: provided["cloud-hypervisor-static"],
  [firmwareUrl]: provided["CLOUDHV.fd"],
  [kindUrl]: provided["kind-linux-amd64"],
  [runnerUrl]: "the runner package",
  [ubuntuUrl]: "the cloud image",
};

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

const digest = (body: string) => createHash("sha256").update(body).digest("hex");

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "paws-base-disk-"));
  directories.push(root);
  const bin = join(root, "bin");
  const at = (name: string) => join(root, name);
  for (const name of ["bin", "files", "remote", "guest"]) mkdirSync(at(name));
  cpSync(source, at("issue-vm"), { recursive: true });
  const pins: Record<string, string> = {
    UBUNTU_IMAGE_SHA256_amd64: digest(remote[ubuntuUrl]!),
    PAWS_RUNNER_VERSION: "1.2.3",
    PAWS_RUNNER_SHA256_amd64: digest(remote[runnerUrl]!),
    KIND_SHA256_amd64: digest(provided["kind-linux-amd64"]),
    CLOUD_HYPERVISOR_SHA256_amd64: digest(provided["cloud-hypervisor-static"]),
    CLOUDHV_FIRMWARE_SHA256_amd64: digest(provided["CLOUDHV.fd"]),
  };
  let env = readFileSync(at("issue-vm/image.env"), "utf8");
  for (const [name, value] of Object.entries(pins))
    env = env.replace(new RegExp(`^${name}=.*$`, "m"), `${name}=${value}`);
  writeFileSync(at("issue-vm/image.env"), env);
  for (const [url, body] of Object.entries(remote))
    writeFileSync(join(at("remote"), url.replaceAll("/", "_")), body);

  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub("id", 'case "$1" in -u) echo 0 ;; *) echo 7 ;; esac');
  stub("uname", "echo x86_64");
  stub("dpkg", "echo amd64");
  stub(
    "curl",
    `while [ $# -gt 0 ]; do case "$1" in -o) out=$2; shift 2 ;; https://*) url=$1; shift ;; *) shift ;; esac; done
printf '%s\\n' "$url" >> "${at("curl.log")}"
cp "${at("remote")}/$(printf '%s' "$url" | tr / _)" "$out"`,
  );
  stub("qemu-img", 'for last do :; done; cp "$6" "$last"');
  stub("mcopy", `shift 3; for last do :; done; cp "$@" "${at("guest")}" 2>/dev/null; exit 0`);
  // Why: The build stops at its VM boot, which needs KVM; what the VM would get is on disk by then.
  stub("timeout", `printf '%s\\n' "$*" > "${at("boot.log")}"; exit 9`);
  stub("sysctl", "echo 0");
  for (const name of ["mkfs.vfat", "losetup", "nft", "ip", "ssh", "ssh-keygen", "git"])
    stub(name, "exit 0");
  for (const name of ["apt-get", "systemctl", "docker", "runuser"])
    stub(name, `printf '%s\\n' "${name} $*" >> "${at("guest.log")}"`);
  stub(
    "install",
    `n=$#; while [ "$n" -gt 0 ]; do a=$1; shift; n=$((n - 1)); case "$a" in -o|-g) shift; n=$((n - 1)) ;; *) set -- "$@" "$a" ;; esac; done
exec /usr/bin/install "$@"`,
  );
  const run = (command: string[], extra: Record<string, string> = {}) => {
    const child = Bun.spawnSync(command, {
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        TMPDIR: root,
        LANG: "C",
        PAWS_IMAGE_WORK: at("work"),
        ...extra,
      },
    });
    return { code: child.exitCode, stderr: child.stderr.toString() };
  };
  const lines = (name: string) =>
    existsSync(at(name)) ? readFileSync(at(name), "utf8").trim().split("\n") : [];
  return {
    at,
    provide: (files: Record<string, string>) => {
      for (const [name, body] of Object.entries(files))
        writeFileSync(join(at("files"), name), body);
    },
    build: (extra: Record<string, string> = {}) =>
      run(["bash", at("issue-vm/base-disk.sh"), "build", "--out", at("out")], extra),
    provision: (seed: string) => {
      for (const path of [
        "etc/sysctl.d",
        "etc/systemd/system",
        "usr/local/bin",
        "opt/paws-runner/bin",
      ])
        mkdirSync(join(at("root"), path), { recursive: true });
      writeFileSync(join(at("root"), "opt/paws-runner/bin/paws-runner"), "", { mode: 0o755 });
      writeFileSync(join(at("root"), "etc/fstab"), "");
      const script = join(root, "provision.sh");
      writeFileSync(
        script,
        readFileSync(join(source, "provision.sh"), "utf8").replaceAll(
          /(?<=[\s"=])\/(?=etc\/|usr\/local\/|opt\/|var\/lib\/)/g,
          `${at("root")}/`,
        ),
      );
      return run(["sh", script, join(seed, "image.env")], {
        PATH: `${bin}:${at("root/usr/local/bin")}:/usr/bin:/bin`,
      });
    },
    downloads: () => lines("curl.log").filter(Boolean),
    booted: () => existsSync(at("boot.log")),
    log: () => lines("guest.log"),
  };
}

test("without a folder the build downloads the hypervisor, firmware and cloud image as before", () => {
  const box = sandbox();
  box.build();
  expect(box.booted()).toBe(true);
  expect(box.downloads()).toEqual([hypervisorUrl, firmwareUrl, ubuntuUrl]);
  expect(readdirSync(box.at("guest")).toSorted()).toEqual([
    "image.env",
    "meta-data",
    "network-config",
    "provision.sh",
    "seal.sh",
    "user-data",
  ]);
});

test("a filled folder gives the build everything GitHub serves, kind included", () => {
  const box = sandbox();
  box.provide(provided);
  box.build({ PAWS_IMAGE_FILES: box.at("files") });
  expect(box.booted()).toBe(true);
  expect(box.downloads()).toEqual([ubuntuUrl]);
  expect(readFileSync(box.at("work/cache/cloud-hypervisor-static-v54.1"), "utf8")).toBe(
    provided["cloud-hypervisor-static"],
  );
  expect(readFileSync(box.at("work/cache/ch-97eeb7b09-CLOUDHV.fd"), "utf8")).toBe(
    provided["CLOUDHV.fd"],
  );
  expect(readFileSync(box.at("guest/kind-linux-amd64"), "utf8")).toBe(provided["kind-linux-amd64"]);
});

for (const name of Object.keys(provided)) {
  test(`a wrong checksum on ${name} stops the build, names the file and leaves it unused`, () => {
    const box = sandbox();
    box.provide({ ...provided, [name]: "something else" });
    const result = box.build({ PAWS_IMAGE_FILES: box.at("files") });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`Checksum mismatch for ${box.at("files")}/${name}`);
    expect(box.booted()).toBe(false);
    expect(box.downloads()).toEqual([]);
    const left = Bun.spawnSync(["grep", "-rl", "something else", box.at("work")]);
    expect(left.stdout.toString()).toBe("");
  });

  test(`a missing ${name} stops the build and is named with the folder`, () => {
    const box = sandbox();
    box.provide(Object.fromEntries(Object.entries(provided).filter(([other]) => other !== name)));
    const result = box.build({ PAWS_IMAGE_FILES: box.at("files") });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      `Missing file: ${name} is not in ${box.at("files")} (PAWS_IMAGE_FILES)`,
    );
    expect(box.downloads()).toEqual([]);
  });
}

test("the guest installs the runner from the package repository and the kind it was given", () => {
  const box = sandbox();
  const seed = box.at("issue-vm");
  writeFileSync(join(seed, "kind-linux-amd64"), provided["kind-linux-amd64"]);
  const result = box.provision(seed);
  expect(result).toEqual({ code: 0, stderr: "" });
  expect(box.downloads()).toEqual([runnerUrl]);
  expect(box.log().some((line) => /install \S+\/paws-runner_1\.2\.3_amd64\.deb$/.test(line))).toBe(
    true,
  );
  expect(readFileSync(box.at("root/usr/local/bin/kind"), "utf8")).toBe(
    provided["kind-linux-amd64"],
  );
});

test("the guest downloads kind when the seed has none and refuses a changed one", () => {
  const box = sandbox();
  const seed = box.at("issue-vm");
  expect(box.provision(seed)).toEqual({ code: 0, stderr: "" });
  expect(box.downloads()).toEqual([runnerUrl, kindUrl]);
  rmSync(box.at("root/usr/local/bin/kind"));
  writeFileSync(join(seed, "kind-linux-amd64"), "something else");
  const refused = box.provision(seed);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain(`Checksum mismatch for ${seed}/kind-linux-amd64`);
  expect(existsSync(box.at("root/usr/local/bin/kind"))).toBe(false);
});
