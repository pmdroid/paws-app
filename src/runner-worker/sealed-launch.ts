import { isAbsolute } from "node:path";

export type SealedLaunchFile = Readonly<{
  source: string;
  dest: string;
  sha256: string;
  sizeBytes: number;
  mode: "0400" | "0555";
}>;

const LIMIT = 200 * 1024 * 1024;

/* Security: Do not bind-mount a worker-owned executable by pathname after
 * validating it. Another process with the same UID can replace the path or
 * write to the inode. Verify the bytes again while copying into an anonymous
 * file and seal that file before handing its descriptor to bubblewrap. */
export const SEALED_INPUTS_PYTHON = `import ctypes, fcntl, hashlib, json, os, stat, sys

def protect_process():
    # Disable same-UID ptrace before verified bytes enter process memory.
    if ctypes.CDLL(None, use_errno=True).prctl(4, 0, 0, 0, 0) != 0:
        raise OSError("cannot protect launcher")

def seal(file):
    size = file['sizeBytes']
    if not isinstance(size, int) or not 0 <= size <= 200 * 1024 * 1024:
        raise ValueError("invalid launch input size")
    source = os.open(file['source'], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    target = os.memfd_create('paws-check-input', os.MFD_ALLOW_SEALING | os.MFD_CLOEXEC)
    try:
        info = os.fstat(source)
        if not stat.S_ISREG(info.st_mode) or info.st_size != size:
            raise ValueError("invalid launch input")
        hashed = hashlib.sha256()
        remaining = size
        while remaining > 0:
            block = os.read(source, min(remaining, 1024 * 1024))
            if not block:
                raise ValueError("short launch input")
            hashed.update(block)
            remaining -= len(block)
            view = memoryview(block)
            while view:
                view = view[os.write(target, view):]
        if os.read(source, 1) or hashed.hexdigest() != file['sha256']:
            raise ValueError("launch input changed")
        os.fchmod(target, int(file['mode'], 8))
        flags = fcntl.F_SEAL_WRITE | fcntl.F_SEAL_GROW | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_SEAL
        fcntl.fcntl(target, fcntl.F_ADD_SEALS, flags)
        if fcntl.fcntl(target, fcntl.F_GET_SEALS) & flags != flags:
            raise ValueError("launch input is not sealed")
        os.lseek(target, 0, os.SEEK_SET)
        os.set_inheritable(target, True)
        return target
    except BaseException:
        os.close(target)
        raise
    finally:
        os.close(source)
`;

const LAUNCH = `try:
    protect_process()
    files, options = json.loads(sys.argv[1]), json.loads(sys.argv[2])
    mounts = []
    for file in files:
        fd = seal(file)
        mounts += ['--perms', file['mode'], '--ro-bind-data', str(fd), file['dest']]
    os.execv('/usr/bin/bwrap', ['/usr/bin/bwrap', *options, *mounts, '--', *sys.argv[3:]])
except BaseException:
    print('paws sealed launch: refused unsafe input or unsupported runner', file=sys.stderr)
    sys.exit(125)
`;

/* Invariant: The caller supplies hashes and sizes from its already-verified
 * bytes, never from a second read of the mutable staging paths. */
export function sealedCheckCommand(
  bwrapOptions: readonly string[],
  command: readonly string[],
  files: readonly SealedLaunchFile[],
): string[] {
  const destinations = new Set<string>();
  for (const file of files) {
    if (
      !isAbsolute(file.source) ||
      !file.dest.startsWith("/") ||
      file.dest
        .split("/")
        .slice(1)
        .some((part) => !part || part === "." || part === "..") ||
      destinations.has(file.dest) ||
      !/^[a-f0-9]{64}$/.test(file.sha256) ||
      !Number.isSafeInteger(file.sizeBytes) ||
      file.sizeBytes < 0 ||
      file.sizeBytes > LIMIT ||
      (file.mode !== "0400" && file.mode !== "0555")
    )
      throw new Error("Invalid isolated launch input.");
    destinations.add(file.dest);
  }
  if (!files.length || files.length > 16 || !command.length)
    throw new Error("Invalid isolated launch request.");
  return [
    "/usr/bin/python3",
    "-I",
    "-B",
    "-c",
    SEALED_INPUTS_PYTHON + LAUNCH,
    JSON.stringify(files),
    JSON.stringify(bwrapOptions),
    ...command,
  ];
}
