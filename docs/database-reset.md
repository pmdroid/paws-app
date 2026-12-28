# Moving to Postgres

Paws runs on Postgres: PGlite in `~/.paws/pglite` by default, or the server named by `PAWS_DATABASE_URL` ([Database](postgres.md)). The SQLite database of earlier releases is not carried over, and Paws starts fresh.

Paws ignores any old SQLite database files. Remove them manually when no longer needed.

## What to set up again

Nothing in the old database is copied. Work items, questions, evidence, settings saved in the dashboard and connections all start empty. After the upgrade:

1. Use the [setup link](workspace-access.md) to sign in with GitHub as the first admin, then invite members by GitHub login. To use Linear, [connect the plugin](setup-without-an-issue-source.md#connect-linear-later) and have each member link their account.
2. Connect the [GitHub App](github-app.md) in **Integrations** and select the repositories your workspace members may use.
3. Enroll each VM host again. A host keeps its old identity and the new database does not know it, so on each host stop the daemon and move its identity aside, then run a new command from **Add a machine** ([Enroll a remote Linux runner](runner-enrollment.md#add-the-host)):

   ```sh
   sudo systemctl stop paws-runner.service
   sudo mv /var/lib/paws-runner/identity /var/lib/paws-runner/identity.pre-postgres
   ```

   Then sign in to the agent accounts again under **Settings › Agent accounts**.

4. Delegate again any Linear issue that was in progress. Its open pull request stays on GitHub; close it or let the new run open its own.

The environment file is not in the database and stays as it was. Paws does not read the secret files that an earlier release left in `~/.paws/secrets`, except `.envelope-key`.
