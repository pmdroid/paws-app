# Database

Paws keeps its state in Postgres. On a single host it runs embedded Postgres (PGlite) in `~/.paws/pglite`, with nothing to install. For several Paws processes sharing one database, point it at a Postgres server.

## The setting

Name the server in `PAWS_DATABASE_URL`, the only place Paws reads the URL from:

```sh
PAWS_DATABASE_URL=postgres://paws:password@db.example.com:5432/paws
```

The URL must start with `postgres://` or `postgresql://` and name a host. A `max` query parameter (`?max=4`) sets the connection pool size; the default is 10. Without it, Paws uses PGlite in `~/.paws/pglite`.

Paws reads no configuration file.

The URL holds the password, so it is a secret: keep the environment file that sets it, such as `PAWS_HOME/https.env`, at mode `0600`. Paws never prints it; messages name only the host and database, for example `db.example.com:5432/paws`.

## Starting Paws

Paws applies database updates automatically at startup. PGlite allows one process per directory, so Paws holds `~/.paws/pglite` while it runs, recorded in `~/.paws/pglite.lock` with its process id, and refuses to start when another live process holds it. While Paws runs on PGlite, `paws runner-storage` refuses to start: use Settings, or stop Paws first. `paws setup-link` works while Paws runs.

The Prerequisites checks on Workspace › Health read the workspace, its GitHub App and the values saved on the Settings page from the same database.

## Secrets

Paws keeps encrypted secrets in the database, with PGlite or an external Postgres server. With PGlite, the browser setup token stays in `~/.paws/secrets/setup-token` until setup completes. The master key stays in `PAWS_SECRET_KEY` or `~/.paws/secrets/.envelope-key`. Keep it separate from database backups.

For a persistent master key across hosts, set `PAWS_SECRET_KEY` to the existing key's base64 value:

```sh
base64 < ~/.paws/secrets/.envelope-key
```

Keep that value secret and available to every Paws instance using the database. Check secret storage and decryption under Prerequisites on Workspace › Health before moving the service.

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

You can save the S3 settings in Workspace › Storage instead, from an instance on the same database. Before a shared process accepts work, it checks that:

- `PAWS_DATABASE_URL` names a Postgres server. Paws does not open PGlite in shared mode.
- `PAWS_SECRET_KEY` is set and decrypts the secrets in the database. Paws does not create or read `~/.paws/secrets/.envelope-key` in shared mode. The first shared start saves a key check secret, and every later start must decrypt it.
- It can write, read and delete a test object in the bucket, and `PAWS_SECRET_KEY` opens the key check object under `paws/shared/`.

If a check fails, Paws prints what to set and exits with status 1. The message never contains the key, the database password or the S3 credentials. Files that several hosts read go under `paws/shared/` in the bucket, each encrypted with a key derived from `PAWS_SECRET_KEY`.

### Moving a single-host install to shared storage

1. On the host that wrote the secrets, read the existing key with `base64 < ~/.paws/secrets/.envelope-key` and keep the value. A new key cannot decrypt the secrets already in the database, and Paws refuses to start with one.
2. Move the database to a Postgres server, and set `PAWS_DATABASE_URL`.
3. On every instance, set `PAWS_SECRET_KEY` to the value from step 1, along with the `PAWS_S3_*` settings, in the service environment file at mode `0600`.
4. Start one instance and wait for it to report ready, then start the others.

### Restarting or replacing an instance

**Restart Paws** under **Workspace › Plugins** restarts every instance on the database, with the settings that each one was started with. To change an instance's settings or move it, do this:

Stop the instance. Start it again, or start a replacement on an empty disk, with the same `PAWS_DATABASE_URL`, `PAWS_SECRET_KEY` and S3 settings. Never generate a new `PAWS_SECRET_KEY` for a deployment that already has secrets: each stored secret and shared object stays encrypted with the key that wrote it. If startup reports that `PAWS_SECRET_KEY` does not decrypt the secrets, copy the key from a running instance's environment or your secret manager. Do not reset the database.

Paws ignores a `~/.paws/paws.db` from an earlier release and leaves it in place: see [Moving to Postgres](database-reset.md).

## Web and worker processes

A single host runs one `PAWS_ROLE=all` process, the default, which does everything below. For a hosted deployment, run one or more `web` processes and at least one `worker`, all with the same [shared storage](#shared-storage) settings and each with its own `PAWS_HOME`:

| Role     | Starts                                                                                                                                                                                                                                                 | Listens on                                                                                        |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `web`    | The dashboard and API, the Linear and GitHub webhooks, and runner enrollment and traffic. It records webhook events and dashboard commands in the database for the workers; it never runs jobs, admits work, delivers outgoing messages or owns a run. | `PAWS_HOST`:`PAWS_PORT`, with the public TLS settings, and the runner listener (`PAWS_RUNNER_*`). |
| `worker` | Linear intake processing, admission and scheduling, agent turns and their supervision, recovery of a stopped process's runs, scheduled jobs and outgoing Linear and GitHub messages.                                                                   | `127.0.0.1` on a free port, printed on its ready line, for `GET /health` only.                    |

Leave `PAWS_SIGN_IN` unset on all processes to use GitHub sign-in.

Route the public origin in `PAWS_PUBLIC_URL`, the webhooks and the runner URL to the `web` processes only. Workers need no inbound route: they reach the database, the bucket, GitHub and Linear on their own, and runners collect the commands workers write from a web process. Point the alerts for each host at its own `/health`, which reports the process `role`; a web process reports `jobProgress` as `not_observed` because it runs no jobs. A worker's `/health` answers only on `127.0.0.1` on a free port, so several workers can share a host; from elsewhere, read the `instances` list in a web process's `/health`, which shows each process's role and heartbeat.

Finish [GitHub sign-in](workspace-access.md#set-up-github-sign-in) on a `web` or `all` process before starting the workers.

You can replace a web process at any time; runs continue on the workers and runners reconnect to the replacement. When a worker stops or its host is lost, another worker takes over its runs within about a minute, or sooner when the old process ran on the same host.

## A database from an older Paws

At startup, Paws compares the recorded migration hashes with the migrations it ships, starting with `0000_baseline`. If all recorded hashes match, Paws applies any pending migrations. An unknown hash stops startup with status 1. If none of the unknown migrations is newer than the baseline, Paws prints this message.

```text
This database was created by an older Paws. Reset it to start this version.
```

If any unknown migration is newer than the baseline, Paws prints `This database was created by a newer Paws. Start that version or reset it.` A refused start changes nothing in the database. The Prerequisites checks report the same message in the `database` check.

For a database from a newer release, use the Paws version that created it. Paws cannot upgrade a database with an unrecognized pre-baseline history. To start fresh, stop Paws and back up the database. Move `~/.paws/pglite` aside or point `PAWS_DATABASE_URL` at an empty database. Restart Paws and repeat the setup steps in [Moving to Postgres](database-reset.md#what-to-set-up-again).
