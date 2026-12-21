# Database

Paws keeps its state in Postgres. On a single host it runs embedded Postgres (PGlite) in `~/.paws/pglite`, with nothing to install. For several Paws processes sharing one database, point it at a Postgres server.

## The setting

Name the server in `PAWS_DATABASE_URL`, the only place Paws reads the URL from:

```sh
PAWS_DATABASE_URL=postgres://paws:password@db.example.com:5432/paws
```

The URL must start with `postgres://` or `postgresql://` and name a host. A `max` query parameter (`?max=4`) sets the connection pool size; the default is 10. Without it, Paws uses PGlite in `~/.paws/pglite`.

Paws reads no configuration file. When `~/.paws/config.toml` exists and `PAWS_DATABASE_URL` is not set, Paws refuses to start with `Set PAWS_DATABASE_URL in the service environment; config.toml is no longer read`, so an install that named its server in that file never starts on an empty PGlite. Move the URL into the service environment; with the variable set, Paws ignores the file and never deletes it.

The URL holds the password, so it is a secret: keep the environment file that sets it, such as `PAWS_HOME/https.env`, at mode `0600`. Paws never prints it; messages name only the host and database, for example `db.example.com:5432/paws`.

## Starting Paws

Paws applies database updates automatically at startup. PGlite allows one process per directory, so Paws holds `~/.paws/pglite` while it runs, recorded in `~/.paws/pglite.lock` with its process id, and refuses to start when another live process holds it. While Paws runs on PGlite, `paws runner-storage` refuses to start: use Settings, or stop Paws first. `paws setup-link` works while Paws runs.

The Prerequisites checks on Workspace › Integrations read the workspace, its GitHub App and the values saved on the Settings page from the same database.

## Secrets

Paws keeps encrypted secrets in the database, with PGlite or an external Postgres server. On first start, Paws copies existing secret files from `~/.paws/secrets` into the database and reads them from there afterwards. At each start, Paws moves every secret file whose value matches its database row into `~/.paws/secrets/.retired-<UTC time>/`, and keeps a file that differs or whose row was deleted. The startup log names each file it kept. Retired copies are still usable secrets. At startup Paws deletes a retired folder once it is 24 hours old, every file in it decrypts from its database row and the previous start completed; Prerequisites names each folder it kept and why. With PGlite, the browser setup token stays in `~/.paws/secrets/setup-token` until setup completes. The master key stays in `PAWS_SECRET_KEY` or `~/.paws/secrets/.envelope-key`. Keep it separate from database backups.

For a persistent master key across hosts, set `PAWS_SECRET_KEY` to the existing key's base64 value:

```sh
base64 < ~/.paws/secrets/.envelope-key
```

Keep that value secret and available to every Paws instance using the database. Paws copies existing encrypted secret files into the external database when it first opens them, then moves the matching files aside as described above. Check secret storage and decryption under Prerequisites on Workspace › Integrations before moving the service.

## Shared storage

Set `PAWS_STORAGE=shared` on hosted web and worker processes (`PAWS_ROLE=web` or `worker`) that may start on an empty disk, and on a single `PAWS_ROLE=all` process that should follow the same rules. Without it, every role keeps the local mode and reads its key and files from `PAWS_HOME`; a web or worker process logs a note about this at startup. Set `PAWS_SECRET_KEY` in the process environment itself. In shared mode every process needs the same settings:

```sh
PAWS_DATABASE_URL=postgres://paws:password@db.example.com:5432/paws
PAWS_SECRET_KEY=<base64 of the 32-byte envelope key>
PAWS_S3_BUCKET=paws-acme
PAWS_S3_ENDPOINT=https://s3.example.com
PAWS_S3_REGION=us-east-1
PAWS_S3_ACCESS_KEY_ID=<access key id>
PAWS_S3_SECRET_ACCESS_KEY=<secret access key>
```

You can save the S3 settings in Settings › Storage instead, from an instance on the same database. Before a shared process accepts work, it checks that:

- `PAWS_DATABASE_URL` names a Postgres server. Paws does not open PGlite in shared mode.
- `PAWS_SECRET_KEY` is set and decrypts the secrets in the database. Paws does not create or read `~/.paws/secrets/.envelope-key` in shared mode. The first shared start saves a key check secret, and every later start must decrypt it.
- It can write, read and delete a test object in the bucket, and `PAWS_SECRET_KEY` opens the key check object under `paws/shared/`.

If a check fails, Paws prints what to set and exits with status 1. The message never contains the key, the database password or the S3 credentials. Files that several hosts read go under `paws/shared/` in the bucket, each encrypted with a key derived from `PAWS_SECRET_KEY`. Retro digests, manifests and prompts from before retros stopped are among them, under `paws/shared/retros/`; in local mode they stay in `~/.paws/retros`. Paws reads a retro's digest to decide who may see its evidence in the Improvements inbox. A shared process does not read retro files that an earlier local-mode host wrote to its own disk until you copy them with [`paws storage backfill`](#copying-files-from-the-original-host).

Files an agent publishes to Linear are stored under `paws/shared/linear-artifacts/` before Paws links them, so any web host on the deployment can serve them from the dashboard. Paws keeps Linear upload progress in the database, including the signed upload URL, which is encrypted. If a worker stops during an upload, the next worker to publish the file checks whether the upload finished before it uploads again. If an object goes missing from the bucket, the dashboard logs which artifact and object key it was. Publishing the same file again restores it. In local mode these files stay under `~/.paws/secrets/linear-artifacts/`. Files that were published before the change stay on the host that wrote them until you copy them with [`paws storage backfill`](#copying-files-from-the-original-host).

### Moving a single-host install to shared storage

1. On the host that wrote the secrets, read the existing key with `base64 < ~/.paws/secrets/.envelope-key` and keep the value. A new key cannot decrypt the secrets already in the database, and Paws refuses to start with one.
2. Move the database to a Postgres server, set `PAWS_DATABASE_URL`, and start that host once so it copies its secret files into the database.
3. On every instance, set `PAWS_SECRET_KEY` to the value from step 1, along with the `PAWS_S3_*` settings, in the service environment file at mode `0600`.
4. Start one instance and wait for it to report ready, then start the others.
5. On the original host, before you remove its disk, copy its files to the bucket as described next.

### Copying files from the original host

A single-host install keeps Linear artifact snapshots in `~/.paws/secrets/linear-artifacts/` and retro digests, manifests, prompts and reports in `~/.paws/retros/`. A shared instance on another host can't read them there. Run the backfill on the host that wrote them, while its disk is still attached, with the same shared settings as every other instance:

```sh
PAWS_DATABASE_URL=postgres://paws:password@db.example.com:5432/paws \
PAWS_SECRET_KEY=<base64 of the 32-byte envelope key> \
PAWS_S3_BUCKET=paws-acme PAWS_S3_ENDPOINT=https://s3.example.com PAWS_S3_REGION=us-east-1 \
PAWS_S3_ACCESS_KEY_ID=<access key id> PAWS_S3_SECRET_ACCESS_KEY=<secret access key> \
paws storage backfill
```

It runs the same checks as a shared start, then:

- moves any Linear upload still recorded in a legacy `.upload` file into the database, so another instance can finish it;
- copies each Linear snapshot and retro file that the database records and the bucket lacks, reads it back and checks its size and SHA-256 against the database before a shared instance is pointed at it;
- leaves every local file where it is, and never writes a replacement for a file that is missing or doesn't match its recorded digest.

Paws can keep running on Postgres while it runs. You can stop it at any point and run it again: it skips objects that already match, and copies the rest. It prints counts and the ids of what it could not copy, never file contents, URLs or credentials:

```text
Linear snapshots: 41 copied, 3 already shared, 1 missing, 1 corrupt, 0 unreadable, 0 failed
  missing 0f6c2c1e-8e0b-4d6b-9a37-2f8d8a7f1c42
  corrupt 5b1e9a07-3a0c-4c55-8f0e-4c1b7e2d9a10
Linear pending uploads: 2 imported, 0 unresolved
Retro files: 12 copied, 0 already shared, 0 missing, 0 corrupt, 0 unreadable, 0 failed
Some files have no verified copy in shared storage. Keep this host's disk until you have inspected them.
```

It exits with status 0 when every recorded file has a verified copy in the bucket, and 1 otherwise.

- **missing**: neither this host nor the bucket has the file. Look on other disks or backups of `PAWS_HOME`, put the file back under the same name, and run the backfill again.
- **corrupt**: the file exists but its size or digest differs from the database. Paws keeps it in place and doesn't copy it.
- **unreadable**: the snapshot file is not a private regular file (mode `0600` in a `0700` directory). Fix its permissions and run the backfill again.
- **failed**: writing the file to the bucket or recording it in the database failed, the copy did not read back with the recorded size and digest, or the bucket copy could not be read while this host has no original. The local file is unchanged. Check the bucket and database settings and run the backfill again.
- **unresolved** pending uploads: the legacy `.upload` file under `~/.paws/secrets/linear-artifacts/` has no asset URL or can't be parsed. The next publication of that file asks Linear for a new upload.

To inspect the rows behind the reported ids before you decide anything, query the database:

```sql
SELECT id, item_id, display_name, state, asset_url, object_key FROM linear_artifact WHERE id IN ('<id>', …);
SELECT retro_id, kind, file_name, size_bytes, created_at FROM retro_artifact WHERE retro_id = '<retro id>';
```

A Linear snapshot that is still missing can be restored by publishing the same file again; the dashboard reports it as missing until then. A retro digest that is still missing hides that retro's proposals in the Improvements inbox. Paws never deletes these rows. Remove the original disk only after the backfill exits with status 0, or after you have accepted each reported id as lost.

### Restarting or replacing an instance

Stop the instance. Start it again, or start a replacement on an empty disk, with the same `PAWS_DATABASE_URL`, `PAWS_SECRET_KEY` and S3 settings. Never generate a new `PAWS_SECRET_KEY` for a deployment that already has secrets: each stored secret and shared object stays encrypted with the key that wrote it. If startup reports that `PAWS_SECRET_KEY` does not decrypt the secrets, copy the key from a running instance's environment or your secret manager. Do not reset the database.

Paws ignores a `~/.paws/paws.db` from an earlier release and leaves it in place: see [Moving to Postgres](database-reset.md).

## Web and worker processes

A single host runs one `PAWS_ROLE=all` process, the default, which does everything below. For a hosted deployment, run one or more `web` processes and at least one `worker`, all with the same [shared storage](#shared-storage) settings and each with its own `PAWS_HOME`:

| Role     | Starts                                                                                                                                                                                                                                                 | Listens on                                                                                        |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `web`    | The dashboard and API, the Linear and GitHub webhooks, and runner enrollment and traffic. It records webhook events and dashboard commands in the database for the workers; it never runs jobs, admits work, delivers outgoing messages or owns a run. | `PAWS_HOST`:`PAWS_PORT`, with the public TLS settings, and the runner listener (`PAWS_RUNNER_*`). |
| `worker` | Linear intake processing, admission and scheduling, agent turns and their supervision, recovery of a stopped process's runs, scheduled jobs and outgoing Linear and GitHub messages.                                                                   | `127.0.0.1` on a free port, printed on its ready line, for `GET /health` only.                    |

Route the public origin in `PAWS_PUBLIC_URL`, the webhooks and the runner URL to the `web` processes only. Workers need no inbound route: they reach the database, the bucket, GitHub and Linear on their own, and runners collect the commands workers write from a web process. Point each host's health check at its own `/health`, which reports the process `role`; a web process reports `jobProgress` as `not_observed` because it runs no jobs. A worker's `/health` answers only on `127.0.0.1` on a free port, so several workers can share a host; from elsewhere, read the `instances` list in a web process's `/health`, which shows each process's role and heartbeat.

Finish browser setup on a `web` or `all` process. A worker with `PAWS_PUBLIC_DASHBOARD=1` that starts before setup is complete, or while Linear needs reconnecting, exits with `Paws setup is not complete or Linear needs reconnecting. Finish it on a web process, then start this worker.` Start it again once setup is done.

You can replace a web process at any time; runs continue on the workers and runners reconnect to the replacement. When a worker stops or its host is lost, another worker takes over its runs within about a minute, or sooner when the old process ran on the same host.

## A database from an older Paws

At startup, Paws compares the recorded migration hashes with the migrations it ships, starting with `0000_baseline`. If all recorded hashes match, Paws applies any pending migrations. An unknown hash stops startup with status 1. If none of the unknown migrations is newer than the baseline, Paws prints this message.

```text
This database was created by an older Paws. Reset it to start this version.
```

If any unknown migration is newer than the baseline, Paws prints `This database was created by a newer Paws. Start that version or reset it.` A refused start changes nothing in the database. The Prerequisites checks report the same message in the `database` check.

For a database from a newer release, use the Paws version that created it. Paws cannot upgrade a database with an unrecognized pre-baseline history. To start fresh, stop Paws and back up the database. Move `~/.paws/pglite` aside or point `PAWS_DATABASE_URL` at an empty database. Restart Paws and repeat the setup steps in [Moving to Postgres](database-reset.md#what-to-set-up-again).
