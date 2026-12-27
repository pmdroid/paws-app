# Plugins

A plugin adds a tracker, a coding agent, a cloud VM provider, an export or a check to Paws. Some ship with Paws, such as Linear, Jira, Claude and Codex. An admin can install more from npm or from a file.

A plugin runs inside Paws and can do anything Paws can, including reading its secrets. Paws checks that a download matches npm's checksum, but not what the code does. For a file, it can't check who made it either. Only install plugins you trust.

## Install a plugin

You need to be an admin, and this Paws must have exactly one workspace.

1. Open **Workspace › Plugins**.
2. Under **Install a plugin**, enter the package name and an exact version, then select **Check package**.
3. Read what the plugin is and what it needs, then select **Install plugin**.
4. Restart Paws. Until then the plugin shows **Waiting for restart**.

A tracker then appears under **Workspace › Integrations**, where you connect it. GitHub Issues runs in place of the one that ships with Paws, keeps the repositories that you switched on and needs [GitHub](github-app.md). A coding agent appears under **Workspace › Agents**, where an admin chooses it. The agent chosen before stays until then. If an agent has settings of its own, turn on **Workspace › Experimental › Plugin system**, restart Paws and set them on the agent's page under **Workspace › Plugins**. Paws keeps using them when you turn that off again. A cloud VM provider can be installed, but not chosen for work yet. A cost or monitoring export runs on its own after the restart, in place of the one that ships with Paws. If you install more than one of a kind, the last one installed runs. Its settings stay on the **Costs** or **Telemetry** page.

A check verifies finished work. It runs once a repository names it in its [Closeout policy](closeout-policy.md#use-a-check-from-a-plugin) or in [`.agents/paws.yaml`](configuration.md#add-verification-stages), and **Workspace › Experimental › Plugin system** is on. For now, Paws can't install a check that runs commands, reads CI results or starts a reviewer. The Plugins page says so when you select **Check package**.

Claude, Codex and OpenCode ship with Paws. Only our own packages, `@pmdroid/paws-plugin-claude`, `-codex` and `-opencode`, may take their place. For now, work stays on the copy that ships with Paws even when one of them is installed, and the Plugins page shows which version is in use. When a new Paws names agents under **Needs its own package**, first update the runners that it lists; a VM made for an issue can't be updated, and Paws deletes it some time after its work ends. Then one button installs the packages of all the agents you have accounts for. Another plugin can still choose a similar label, so check the package name before you install it.

Linear ships with Paws too, and only our own package `@pmdroid/paws-plugin-linear` may take its place. After the restart, sign-in, the connection and running work go on with the installed version. If that version can't start, Paws uses the one that it ships, so people can still sign in, and the Plugins page shows the reason.

## Update a plugin

Paws never updates a plugin by itself. Select **Update** next to the plugin, enter the new version and restart Paws. The old version stays until the new one has started. If the new one fails, the old one runs and the page shows the reason. An agent that is working finishes its turn on the old version, and its next turn uses the new one. If the new version can't use the saved settings, the work stops and says so.

## Install a plugin from a file

Use a file to try a plugin that you are building, without publishing it.

1. Run `paws plugin pack <folder>` with the plugin's source folder. It builds the plugin and writes one `.tgz` file to the `dist` folder.
2. Open **Workspace › Plugins** and choose that file under **Install a plugin**.
3. Read what the plugin is and what it needs, then select **Install plugin**.
4. Restart Paws.

On the computer that runs Paws, `paws plugin install <folder>` does steps 1 to 3. It also takes the file. Run it as the user that Paws runs as, with the same `PAWS_HOME` or `PAWS_DATABASE_URL`. If Paws keeps its database itself, stop Paws first. With your own Postgres, Paws can keep running.

The page shows that the plugin was installed from a file, because the package name in a file can be anyone's. A new build doesn't need a new version: it replaces the one with the same version, and Paws can't go back to that one. Enter the package name and version to replace a file with the version on npm.

Raise the version of a check for each new build, because Closeout keeps a check's result until the version changes. Do the same for Claude, Codex and OpenCode packages. Work uses the copy that ships with Paws today, and runners will refuse a second build of the same version once they install these packages.

## Remove a plugin

Select **Remove**, then restart Paws. Paws refuses while the plugin is in use: disconnect a tracker, remove an agent's accounts, or wait until a provider's VMs are deleted. A check stays while open work needs it, so finish or cancel that work first. An export can always be removed. Its settings stay stored, and the one that ships with Paws runs again.

## When a plugin keeps Paws from starting

Start Paws with [`PAWS_PLUGINS=off`](configuration.md#environment-variables). No installed plugin runs then. Remove the plugin on the Plugins page and start Paws normally again.

## Build a plugin

1. Create a folder with your source and a `package.json` that names it:

   ```json
   {
     "name": "@acme/paws-tracker",
     "version": "1.0.0",
     "paws": { "label": "Acme Tracker", "entry": "src/index.ts" }
   }
   ```

   The entry file's default export is a function that returns the plugin.

2. Run `paws plugin build <folder>`. It writes one file of at most 10 MB, its manifest and the licenses of the libraries in it to the `dist` folder. A library without a license stops the build.
3. Run `paws plugin check <folder>` to check the result the way Paws does, and [install it from a file](#install-a-plugin-from-a-file) to try it.
4. Publish the `dist` folder to npm with `npm publish ./dist --access public`. Paws installs public packages only.
