# Closeout policy

Each repository keeps its Closeout policy in `.agents/closeout.yaml` on `origin/main`. Paws reads it from there for every check, so a change to the policy applies once it merges. [Review checks and evidence](closeout.md) explains verification.

Commit this layout to the repository:

```text
widgets/
  .agents/
    closeout.yaml
    checks.yaml
    skills/
      review/
        SKILL.md
        references/
          rules.md
```

For example, `.agents/closeout.yaml` can contain:

```yaml
specVersion: "0.1"
imports:
  - as: team
    path: .agents/checks.yaml
items:
  - id: review
    kind: review
    gate: beforePR
    skill: .agents/skills/review/SKILL.md
    independence:
      differentSession: true
      differentModel: true
    failOn: P1
```

Put repository checks in `.agents/checks.yaml`:

```yaml
specVersion: "0.1"
items:
  - id: test
    kind: command
    gate: beforePR
    exec: ["bun", "test"]
    timeoutSeconds: 120
```

Write the review instructions in `SKILL.md` and supporting text in `references/rules.md`. Import and skill paths resolve from the repository root. Commands run against the candidate checkout.

Paws blocks verification when `origin/main` has no `.agents/closeout.yaml`, when that policy is invalid, or when `origin/main` can't be read. Add the policy to the repository before delegating work to Paws.

Changing the policy or its review instructions requires fresh verification. Paired runners use the same policy, with commands executed against the candidate checkout.

Checks, rules and [setup items](#prepare-the-checkout) can use `paths` to limit which changed files trigger them. The optional `except` list requires `paths` and excludes matching files from that scope. Both lists use repository-relative patterns: `*` and `?` match within a segment, `**` matches across segments, and a trailing `/` matches a prefix. For example, `paths: ["src/dashboard/**"]` with `except: ["**/*.test.ts"]` requires visual proof for dashboard source changes but skips test-only changes.

In a repository with several apps, each app can keep its own checks file. Give the import `paths`, `except` and `dir`, and they apply to every check in that file:

```yaml
specVersion: "0.1"
imports:
  - as: web
    path: apps/web/.agents/checks.yaml
    paths: ["apps/web/**", "packages/ui/**"]
    dir: apps/web
  - as: engine
    path: apps/engine/.agents/checks.yaml
    paths: ["apps/engine/**"]
    except: ["**/*.md"]
    dir: apps/engine
```

With this policy, `test` in `apps/web/.agents/checks.yaml` becomes `web/test`:

```yaml
specVersion: "0.1"
items:
  - id: test
    kind: command
    gate: beforePR
    exec: ["bun", "test"]
    timeoutSeconds: 120
  - id: e2e
    kind: command
    gate: beforePR
    exec: ["bun", "run", "e2e"]
    timeoutSeconds: 600
    paths: ["apps/web/src/pages/**"]
```

A change in `apps/web` or `packages/ui` runs `web/test`, and only a change to a page also runs `web/e2e`. A change in `apps/engine` runs only the engine's checks. A change outside every listed path, such as the root `package.json`, runs none of them, so keep the checks that every change needs in the entry policy.

A check's own `paths` must lie inside one of the import's `paths`, or the policy is invalid and the message names both. A check without `paths` uses the import's. The two `except` lists add up, and a check that sets `except` still needs its own `paths`. `dir` sets the folder that command checks run in, and a check's own `dir` starts from there: `dir: e2e` in the web file runs in `apps/web/e2e`. All `paths` stay relative to the repository root. An import inside an imported file narrows its scope in the same way.

A `go` or `pytest` check with `select` only looks at changed files inside its `dir`. When such an app depends on a shared folder outside it, also add that folder to `select.full_on`, or a change there selects no tests.

The entry policy can say what a restart runs again with an optional `rerun` key. An imported file that contains `rerun` does not load.

```yaml
rerun:
  conflict:
    run: [lint, typecheck, test]
    reviews: false
  ci:
    run: failed
```

`rerun.conflict.run` lists the command checks to run after a conflict fix. Each id must name a `kind: command` check in the policy, and an imported check uses its prefixed id, such as `team/test`. `rerun.conflict.reviews` defaults to `true`. `rerun.ci.run` is `all` (the default) or `failed`. Any other key under `rerun` makes the policy invalid.

After a restart that only resolves a merge conflict, the fixed commit runs only the `rerun.conflict.run` checks, and the other command checks that passed on the accepted commit are carried from it. With `reviews: false`, the reviews that passed there are carried too. Carried checks show "carried from <commit>: passed there, not run again after the conflict fix". This applies only when the accepted, not high-risk pull request came back from the merge queue to rebase with nothing else to fix, **When main moved before the merge** is not Closeout, main's policy is the one the accepted commit was verified with, every listed id ran on the accepted commit, CI is green on the fixed commit, the checks the turn ran there used the same policy, and the fix changes no file the accepted commit did not. Otherwise every check and review runs. GitHub CI must still pass on the fixed commit before the merge.

A command check can also have `since`, the command to run when the check only has to cover changes made after an earlier commit. It is an argv like `exec` and needs exactly one element that is `{since}`, for example `since: ["bun", "scripts/test-since.ts", "{since}"]`. Only command checks accept `since`.

Paws automatically matches [language plugins](plugins.md#language-plugins) against the trusted repository tree. Each plugin can suggest missing tools and narrow an existing test check in its project. If the runner has no matching active adapter, it records why and runs the full configured suite. Required checks and reports still have to pass. Ruby commands always run in full.

A command check can have `select` to let the runner read each failed test from the test report. `select.runner` names the test runner: `bun`, `vitest`, `jest`, `go`, `cargo`, `nextest` or `pytest`. With `bun`, `vitest` or `jest`, `exec` must start with `bun test`, with `vitest run` (or `npx vitest run`, `bunx vitest run`) or with `jest` (or `npx jest`, `bunx jest`), and pass only flags, written as `--flag=value`. The runner adds a JUnit reporter and a report file to `exec`: `--reporter=junit` for `bun`, `--reporter=default --reporter=junit --outputFile=…` for `vitest`, and `--reporters=default --reporters=jest-junit` with `JEST_JUNIT_OUTPUT_DIR` for `jest`, which needs the `jest-junit` package installed where the check runs; without it the check fails with "jest-junit is not installed". The check passes only when the command exits 0 and the report lists tests and no failures. A missing or unreadable report fails the check. A failed check lists up to 50 failed tests, by file and name, ahead of the end of the output. These three runners run only the test files a change affects: those whose imports reach a changed, added, deleted or renamed file at the base or at the head, plus the files in `always`. It follows relative imports, re-exports, literal dynamic `import()` and `require()`, workspace packages from the root `package.json` `workspaces` and `paths` aliases from the root `tsconfig.json`; imported JSON, CSS and assets count as files. It runs the whole suite instead when a file the tests reach has a non-literal `import()` or `require()` or an import it can't follow, when `package.json`, a lockfile, `tsconfig*.json`, `bunfig.toml` or a `preload` file from `bunfig.toml` changes, for `vitest` when `vitest.config.*` or `vite.config.*` changes, for `jest` when `jest.config.*` or `babel.config.*` changes, when a changed file inside the check's `paths` has a type it doesn't know, when a changed file matches `full_on`, when more files than `max_selected` are selected, or when no file is selected and `always` is empty. With `over_max: direct`, the reasons that only make the selection uncertain run the change's direct tests instead of the whole suite: a non-literal `import()` or `require()`, an import it can't follow, a changed file of a type it doesn't know, no file selected, and more files than `max_selected`. The direct tests are the test files that changed and the test files in the folder of a changed file or below it, plus the files in `always`; the result lists the reasons and leaves the rest to CI. A changed `package.json`, lockfile, `tsconfig*.json`, `bunfig.toml`, preload or runner config file, and a match for `full_on`, still run the whole suite, and so does a change with no direct test and an empty `always`. Only `bun`, `vitest` and `jest` accept `over_max: direct`; the default, `over_max: full`, runs the whole suite. An `always` entry that doesn't exist at the head fails the check. A check can't have both `select` and `since`, and only command checks accept `select`. Runners need version 0.1.102 or newer for `select`, 0.1.103 or newer for `over_max`, and 0.1.105 or newer for `over_max: direct` to cover the uncertain reasons besides `max_selected`.

With `select.runner: go`, `exec` must be `go test` with flags written as `-flag=value` and exactly one package pattern, `./...`, without `-args`. The runner lists the packages at the base and at the head with `go list -deps -test -json ./...`, using `exec`'s `-tags`, `-mod`, `-modfile`, `-race`, `-msan`, `-asan`, `-overlay`, `-pgo` and `-compiler` and the check's environment, so `GOFLAGS`, `GOOS`, `GOARCH` and `GOWORK` apply. A changed file belongs to the package that lists it, including its tests, cgo and assembly sources and embedded files, or whose `testdata/` holds it. The runner tests each changed package and every package that depends on one or whose tests do, in either listing, plus the packages in `always`, by running `exec` with `-json` and `./...` replaced by those import paths. It runs every package instead when `go list` fails, `go.mod`, `go.sum`, `go.work` or `go.work.sum` changed, a changed file matches `full_on`, no package owns a changed file, a changed file can't be read, a changed file is generated (`// Code generated … DO NOT EDIT.`) or has a `//go:generate` line, more packages than `max_selected` are affected, or none are and `always` is empty. The check fails on a failed test, a failed build, a package without a final pass or fail, or a stream that ends early, and lists each failure by package and test name.

With `select.runner: pytest`, `exec` must run pytest as `pytest`, `python -m pytest`, `uv run pytest` or `poetry run pytest` and pass only options, written as `--option=value`, without test paths, `-k` or `--junitxml`. The runner adds `-o junit_family=xunit1` and `--junitxml` with a report file to `exec`. The check fails on a failed test, a collection error or a missing report, and lists each failure by file and name.

The pytest runner runs only the test files a change affects when `select.package_roots` lists the folders, relative to the repository root, whose contents are importable top-level packages, for example `["src"]`, `["."]` or `["libs/core/src", "libs/sdk/src"]`; without it, it always runs the whole suite. Test files are those pytest collects by default, `test_*.py` and `*_test.py`. The runner reads every Python file's imports at the base and at the head with the check's own Python (`python3`, or `python` through `uv run` or `poetry run` when `exec` uses them) and the standard `ast` module. It follows `import a.b`, `from a.b import c`, relative imports, the `__init__.py` of each package on the way, modules beside each test file in its first folder without `__init__.py`, and the `conftest.py` files above each test; imports that resolve nowhere under those folders count as third party and are ignored. It runs `exec` with the selected test files and the files in `always`. It runs the whole suite instead when a `conftest.py`, `pyproject.toml`, `uv.lock`, `poetry.lock`, `requirements*.txt`, `setup.py`, `setup.cfg`, `pytest.ini` or `tox.ini` changes, when one of those config files sets `python_files`, when a file the tests reach calls `importlib.import_module`, `__import__`, `importlib.metadata.entry_points` or `pkgutil`'s module walkers, or doesn't parse, when a folder under `package_roots` holds Python files but no `__init__.py`, when a changed file under `package_roots` isn't a `.py` file, when a changed file matches `full_on`, when more files than `max_selected` are selected, or when no file is selected and `always` is empty.

With `select.runner: cargo`, `exec` must start with `cargo`, `test` and pass only flags before `--`, written as `--flag=value`, without `-p`, `--package` or `--workspace`. `cargo test` writes no report, so the result is its exit status, and the check's result says so.

With `select.runner: nextest`, `exec` must start with `cargo`, `nextest`, `run` under the same rules, and without `--profile`. The runner adds `--tool-config-file` and `--profile=paws:closeout`, a profile that writes JUnit and inherits the repository's default profile; a nextest that doesn't accept them fails the check for a missing report.

For `cargo` and `nextest`, the runner runs `cargo metadata` at the base and the head with the features, `--target` and `--manifest-path` of `exec`. A changed file belongs to the workspace crate whose folder holds it, tests, benches and examples included. The runner adds one `-p` for each changed crate, each workspace crate that depends on it in either graph, directly or through other packages, and each crate in `always`. It runs every crate instead, adding `--workspace`, when `cargo metadata` fails, a `Cargo.toml`, `Cargo.lock`, `build.rs`, `.cargo/config.toml` or `rust-toolchain` file changed, a changed file matches `full_on`, a changed crate is a proc-macro or has a build script, no workspace crate owns a changed file, more crates than `max_selected` are selected, or nothing is selected.

A command check can have `dir`, the folder `exec` runs in, relative to the repository root, for example `dir: apps/engine` for a Go module or Python project that has no `go.mod` or `pyproject.toml` at the root. It must be a normalized path inside the repository: an absolute path, `..`, `.` or a trailing `/` makes the policy invalid. When the folder doesn't exist at the head, the check fails with "dir <dir> does not exist at <head>" without running. Every other path in the policy stays relative to the repository root: `paths`, `except`, `select.always`, `select.full_on` and `select.package_roots`. A check with both `dir` and `select` runs its whole suite in `dir`, and its selection reason is "select with dir runs the full suite for runner <runner>", except with `select.runner: pytest` or `go`. The pytest runner selects inside `dir`: each `package_roots` entry must lie inside `dir`, or the policy is invalid, for example `dir: apps/coordinator` with `package_roots: ["apps/coordinator"]`. It reads imports and `conftest.py` files only inside `dir`, runs the selected test files relative to `dir`, and runs the whole suite for a changed `conftest.py`, `pyproject.toml`, lockfile or other config file only inside `dir`. When no changed file is inside `dir` and none matches `full_on`, it runs only the files in `always`, or nothing, and the check passes with the reason "no changed path is inside dir <dir>". The go runner also selects inside `dir`: it runs `go list` in `dir` at the base and the head, and only changed files inside `dir` select packages. `go.mod`, `go.sum`, `go.work` and `go.work.sum` run every package only inside `dir`, the generated-file and `//go:generate` rules apply only to files inside `dir`, and `full_on` still matches any changed path. It passes the selected packages as paths relative to `dir`, such as `./pkg/a`, and turns an `always` entry inside `dir`, such as `apps/engine/pkg/a`, into one too; other `always` entries, such as import paths, pass unchanged. When no changed file is inside `dir` and none matches `full_on`, it runs only the packages in `always`, or nothing, and passes with the reason "no change is inside <dir>". Failed test files from a JUnit report are listed relative to the repository root, with `dir` in front.

After setup, consecutive command checks with `parallel: true` run together, up to three at a time. Unmarked commands and commands that declare `resources` run on their own in policy order. Set `parallel: true` for checks that can share a checkout without interfering with each other.

### Prepare the checkout

Commands that must run before the checks, such as installing packages, go into `setup` in `.agents/paws.yaml` on main:

```yaml
version: 1
setup:
  - id: install
    run: bun install --frozen-lockfile
    timeout: 10m
  - id: generate
    run: bun run generate
    paths: ["schema/**"]
```

- An item can't have the id of another item or of a check. `run` is one line for the shell.
- `timeout` is in seconds or minutes, such as `90s`. It is 10 minutes when left out and 60 minutes at most.
- `paths` and `except` tell Closeout which changes need the item. [Browser checks](#install-packages-first) run every item.
- Up to 32 items run in order. Closeout runs them in its own fresh copy of the change before the commands, and tries a failed one once more.

Closeout reads `setup` from main, so a pull request that changes it is still checked with the version on main. A change to `setup` on main makes earlier check results invalid. Changes to other settings in the file, except `probes`, don't.

`setup` in `.agents/closeout.yaml` or an imported file is an error. Move it to `.agents/paws.yaml` and write each `exec` as one `run` line, and `timeoutSeconds: 600` as `timeout: 10m`. Update Paws first, because an older version refuses `setup` in `.agents/paws.yaml`. After the update, Paws holds work in the repository until main has the new form. Closeout can't check the pull request that moves it, so merge that one yourself.

### Choose the order

Commands and plugin checks run in the order of the file. Reviews follow them. A review with `parallel: true` doesn't wait for their results. It lines up together with them and also runs when one of them fails. Add `after` to a check that needs others to pass first:

```yaml
items:
  - id: test
    kind: command
    gate: beforePR
    exec: ["bun", "test"]
    timeoutSeconds: 1800
  - id: blackbox
    kind: black-box-verifier
    gate: beforePR
    after: [test]
    config:
      scenarios: approved
```

`after` lists ids of other checks in the policy, and every kind of check accepts it. An imported file names its own checks without a prefix, and other files use the prefixed id, such as `web/test`. An id that isn't a check, a setup step, the check itself or a circle makes the policy invalid.

- When a named check fails, the check behind it doesn't run and shows "waiting for test". The work goes back to the agent with the failure, and the waiting check runs once the named one passes.
- A named check that is skipped because no changed file matches its `paths`, or whose failure someone bypassed, holds nothing back.
- Checks with `parallel: true` still wait for the ones they name.
- A command behind a plugin check, a review or evidence can't run during the agent's turn, so Closeout runs it afterwards. With `review_first`, a `fast` command behind one that isn't `fast` doesn't hold the turn either.

### How checks and reviews run

A runner gets one command of a work item at a time, because its checks and reviews share one checkout. The command checks of the repository are one command together, and each review is one of its own. The next command starts when the runner is done with the one before it, so two reviews of the same work run one after the other. While it waits for a runner, Closeout takes no slot from other work, and it goes on after Paws restarts.

A review that breaks off, for example because its agent crashed, runs up to three times: again after 10 seconds, and once more after another 40 seconds. After that the review has failed, Closeout shows the reason, and the next Closeout asks for it again. Findings are a result, so they never start another try.

- When an agent account reaches its usage limit, the review goes on with another account that may do it, or waits until the limit ends. That doesn't count as a try.
- When an agent account is signed out, the next try uses another account. If the workspace pays with a key that was refused, the review waits for an admin to renew it, and that doesn't count as a try.

### Choose checks for each kind of work

A profile changes which checks run for the work of one routing rule. List profiles in `.agents/closeout.yaml`, and name one with `checks` on a rule in [`agents.routing`](#configure-a-repository-in-agentspawsyaml):

```yaml
# .agents/closeout.yaml
items:
  - id: test
    kind: command
    gate: beforePR
    exec: ["bun", "test"]
    timeoutSeconds: 600
  - id: independent-review
    kind: review
    gate: beforePR
    skill: .agents/skills/review/SKILL.md
    independence: { differentSession: true, differentModel: true }
    failOn: P1
  - id: plan
    kind: command
    gate: beforePR
    exec: ["terraform", "plan"]
    timeoutSeconds: 300
    optional: true
profiles:
  infra:
    skip: [test]
    add: [plan]
```

```yaml
# .agents/paws.yaml, under agents
routing:
  - {
      name: infra,
      preset: small,
      paths: ["terraform/**"],
      max_files: 3,
      max_lines: 150,
      checks: infra,
    }
```

- `optional: true` keeps a check out of Closeout until a profile adds it. Every kind of check accepts it.
- `add` lists optional checks. They always run for that work, whatever their `paths`, `except` or `minChangedLines` say, also when the change has outgrown the rule.
- `skip` lists checks that otherwise run. They are skipped only while the change fits the rule: its paths, its limits and no high-risk file. A change that doesn't fit runs every check, and Closeout says why.
- Work that no rule matches, or whose rule has no `checks`, runs every check that isn't optional.

Closeout and the pull request show which checks a profile skipped. A check that has a skipped one in its `after` doesn't wait for it.

Profiles belong in the repository's own `closeout.yaml`; an imported file with `profiles` doesn't load, but a profile can name imported checks by their prefixed id. A profile that names an unknown check, adds one that isn't optional or skips an optional one makes the policy invalid. If a rule names a profile that the policy doesn't have, Closeout blocks that work until you add the profile. Labels in an issue tracker don't choose a profile.

### See which checks run

Open **Repositories** in the dashboard and choose a repository to see the checks on its main branch, grouped by the file that defines them. Each check shows its kind or plugin, the files it covers, what it waits for, whether it is optional, and which profiles skip or add it. **Holds work** marks a check whose plugin is missing or off, or doesn't accept the check's settings. If the policy on main is invalid, the page shows Closeout's message. Local folders aren't listed there.

To try a change, enter the files it touches, pick a routing rule if one applies, and choose **Show checks**. The page lists which checks would run and why the others wouldn't. It doesn't know how long a change is, so it leaves `max_lines` and `minChangedLines` out.

Everyone with access to the repository sees the same page. To change a check, edit the files on main.

### Finish a turn early

A command check can set `fast: true` when it is cheap enough to run every round, such as format, lint, typecheck or a `select` test run. The flag does nothing unless the entry policy also has a top-level `review_first` block:

```yaml
review_first:
  since_reviews: [independent-review]
```

`review_first: {}` is enough. `since_reviews` is optional and lists 1 to 128 review ids from the same policy. A policy with `review_first` needs at least one command with `fast: true`, and at least one of them without `paths` or `except`, so every change has a fast check; otherwise it fails to load. With `review_first`, `list_checks` lists as pending only setup and the fast command checks that haven't passed at the head, so the agent's turn can end once they pass, even while evidence is missing or another command failed. Running a fast check doesn't run the other commands first. `run_check` still runs any command, and `list_checks` shows `fast` for each command. An imported file that contains `review_first` does not load. A Paws or runner older than these keys ignores them and holds the turn for every check as before, so set them only once your runners are on a release that has them.

`resources: { cpus: 4, memory_gb: 8 }` on a check says how many CPUs and how many GB of memory one run of it needs. Both are positive numbers, at most 512 CPUs and 4096 GB, and a check with `select` counts as 4 CPUs and 8 GB without it. Paws sizes the issue's VM for the largest of them, with 2 CPUs and 4 GB more for the agent turn, unless the repository's VM settings fix or cap the size. Checks with `resources` run one at a time.

### Run a check in pull request CI

Commands run on the VM by default. To use an existing CI job, set `run_in: ci` and give the job's name in `ci`. For example, if your workflow runs **Unit tests** on every pull request, including drafts, add this command to `.agents/closeout.yaml` on main.

```yaml
specVersion: "0.1"
items:
  - id: test
    kind: command
    gate: beforePR
    exec: ["bun", "test"]
    timeoutSeconds: 600
    run_in: ci
    ci: "Unit tests"
```

The workflow must run on `pull_request` and include draft pull requests. The pattern matches the whole job name. Use `*` to match several jobs, for example `ci: "Unit tests (*)"`. All matching jobs must pass on the exact commit. A skipped, cancelled or missing job cannot pass the check. After 45 minutes you can keep waiting or run the command on the VM for this commit. Remove the old `closeout.test` key from `.agents/paws.yaml`.

When a change needs a CI check, Paws pushes the branch and opens a draft after the agent finishes. The same CI results count for Closeout and the pull request. Fixes go to the same draft. Without a CI check, Paws opens the draft after Closeout. Repositories without draft support get a regular pull request.

Set [`merge.ready_for_review`](configuration.md#pull-requests) in `.agents/paws.yaml` on main to choose when Paws marks drafts ready. By default, Paws waits for Closeout acceptance, green CI and 10 minutes without a comment or push. Drafts stay outside the merge queue. Required reviews and CI still apply after the draft becomes ready.

With `rerun.ci.run: failed`, the fix after failed GitHub CI on a commit Closeout accepted runs only what the failure needs. Each command check whose `ci:` pattern matches a failed CI check runs its `since` command with `{since}` set to that commit, or its `exec` without `since`. The other command checks that passed there are carried when the fix changes none of the files in their `paths`; reviews, evidence and rules run as before. This applies only when Paws recorded the failed CI checks for that commit, every one of them matches a `ci:` pattern, main's policy is the one the commit was verified with, and the checks the turn ran used the same policy. Otherwise every check runs. GitHub CI must still pass on the fixed commit before the merge.

Runners need version 0.1.102 or newer for these keys; Paws places work only on such runners.

## Use a check from a plugin

Set `kind` to the ID of an [installed plugin](plugins.md) that checks work, and put its settings under `config`:

```yaml
items:
  - id: blackbox
    kind: black-box-verifier
    gate: beforePR
    paths: ["src/**"]
    config:
      scenarios: approved
```

This is the only place to list a plugin check. Leave out `paths` to run it on every change, and use `config: {}` for a plugin without settings. `config` is stored in the repository, so keep credentials out of it. A `pipeline` list in `.agents/paws.yaml` makes that file invalid, and Paws holds the repository's work until someone removes it on main.

Work whose changed files match `paths` never merges without this check. If the plugin isn't installed, is turned off for the workspace, didn't start or Paws runs with `PAWS_PLUGINS=off`, the work waits and says why, such as "blackbox needs the black-box-verifier plugin, which isn't installed." Install the plugin or remove that setting, restart Paws, then choose **Retry Closeout** on the work. After you update the plugin, the check runs again the next time Closeout checks the work. Work that Closeout already accepted keeps its result.

When a plugin's check fails, **Retry Closeout** runs that check again on the same commit. A check that passed keeps its result. A check runs on the issue's own VM. While that VM is being made or wakes up, the check waits, and after 30 minutes Paws asks what to do.

### Ask a person every time

Some plugin checks ask a person when they need a decision. To have a person decide on every result, also when the check passes, add `approval: always`:

```yaml
- id: contrast
  kind: accessibility
  gate: beforePR
  approval: always
  config:
    pages: ["/"]
```

The pull request waits until someone approves the files that the check saved. A check that fails goes back to the agent without asking. Leave `approval` out to let the check decide when to ask. It has no effect on other kinds of check.

### High-risk files

High-risk files is an optional [check from a plugin](plugins.md#write-a-check) that asks a person about the files that matter most to you, before the pull request opens. Install it under **Workspace › Plugins**, then add a check to `.agents/closeout.yaml` on main:

```yaml
- id: high-risk
  kind: high-risk
  gate: beforePR
  paths: ["src/auth/**", ".agents/**"]
  after: [security-review, independent-review]
  config:
    approve_when_reviews_are_clean: false
```

- `paths` lists the files to ask about. Work that changes none of them skips the check. The request lists exactly the changed files that match, including added, deleted and renamed ones.
- An approval holds for later commits as long as the same files match with the same content. When one of them changes again or another one joins, the check asks again.
- With `approve_when_reviews_are_clean: true`, the check passes without a person if every review under `after` ran for this commit, passed and reported nothing worse than P3. Otherwise it asks and names the review that didn't decide.
- A rule file that a person approved here isn't asked about again before the merge. When clean reviews decided, Paws still [asks about rule files](#choose-who-approves-rule-files).
- If the plugin is missing, turned off or fails, the pull request doesn't open and the check says why.

### Page speed

Page speed is an optional [check from a plugin](plugins.md#write-a-check). Install it under **Workspace › Plugins**. A version before 0.2.0 [moves to the new kind](plugins.md#move-older-checks-to-their-new-kind) once.

Set the app's start command and port in `.agents/paws.yaml` on main, and the command that installs its packages if it has any:

```yaml
browser_check:
  install: bun install --frozen-lockfile
  command: bun run start
  port: 3000
```

Add a check in `.agents/closeout.yaml` on main:

```yaml
items:
  - id: page-speed
    kind: page-speed
    gate: beforePR
    config:
      paths: ["/", "/reports"]
      scriptGrowthPercent: 10
      scriptGrowthBytes: 50000
```

Its configuration accepts:

- `paths`: one to sixteen internal page paths. The plugin visits every page five times on the base and five times on the change.
- `scriptGrowthPercent`: permitted percentage growth in script bytes (default 10).
- `scriptGrowthBytes`: permitted absolute growth in script bytes (default 50,000).

Use a start command that serves a production build. Development-server sizes are not representative. Use pages that do not require a sign-in. The browser measures encoded external resource body bytes and resource requests, largest contentful paint and main-thread blocking time. Inline scripts or dynamically loaded resources outside the measurement window are not measured. Cross-origin measurements with inaccessible sizes and incomplete visits block the check rather than reporting zero.

Only when script bytes exceed both thresholds does the check send work back. Timing results are informational, marked not reliable if they vary substantially. A newly added page has no base comparison. The report includes the median values, affected paths and the files that grew most. A person can accept an intentional increase using Closeout's existing bypass.

## Review a live preview

Add a preview to `.agents/paws.yaml` on the default branch. The runner starts the app on the local host or in the issue VM. Browser checks use the same command and port. The older `browser_check` setting still works for browser checks alone.

```yaml
version: 1
preview:
  install: bun install --frozen-lockfile
  command: bun run dev
  port: 3000
  path: /
  time_limit_minutes: 60
  fixtures: { NODE_ENV: development }
```

### Install packages first

A browser check first runs every item of [`setup`](#prepare-the-checkout) in the checkout, then `install`, then starts the app. `install` is one command for what only this check needs, such as a production build. Set it in `preview` or in `browser_check`. The start command has no network in a browser check, so put everything that downloads something in `setup` or `install`.

- Both have a network, `bun`, and the tools that `mise.toml` pins on the default branch. They have no credentials, so private registries don't work.
- `install` may run for 10 minutes and a setup item for its own `timeout`. Both run again each time a check opens the app: Page speed opens it ten times.
- Only browser checks use `install`. A live preview starts the app in the checkout that the agent worked in.
- When one of them fails, the check stops and shows the end of its output.

Use fixtures for non-sensitive settings. For [test credentials](plugins.md#give-a-run-test-credentials), declare a `preview` target and optionally list the permitted names in `preview.secrets`. Configure the app to listen on the runner's `HOST` and `PORT`. Avoid wildcard binds. The runner checks that the app owns the port before serving it. The preview ends when the app exits, the run ends or its time limit expires. Choose 1 to 240 minutes.

With **Direct**, open **Open live preview** on the work item. A local runner serves the app at `http://127.0.0.1:3000/` in this example. A VM uses its address toward Paws. Under **Workspace › Virtual machines › Network**, list the private subnet, such as `10.8.0.0/24`, and optionally set the preview host to a particular VM address. The runner refuses a public address. Reviewers need a route to the VM and access to the configured port. Direct uses plain HTTP, so use a trusted network.

### Optional Tailscale previews

Enable MagicDNS and HTTPS certificates in Tailscale. Use a Tailscale OAuth client authorized for both `tag:paws-runner` and `tag:paws-vm`, or create a reusable, ephemeral, preauthorized key allowed to advertise `tag:paws-vm` and save it in **Workspace › Plugins › Tailscale**. Preview VMs need the key even if Paws has a public address. To choose another tag, set `PAWS_PREVIEW_VM_TAG` on the Paws host and update the policy and key. The runner worker needs permission to use Tailscale Serve. Keep Funnel off.

Define the reviewers group and merge this grant into the tailnet policy. Check existing rules for broader grants to the same VMs.

```json
{
  "tagOwners": { "tag:paws-vm": ["autogroup:admin"] },
  "grants": [{ "src": ["group:paws-reviewers"], "dst": ["tag:paws-vm"], "ip": ["tcp:20000-20999"] }]
}
```

The default `node_port` mode picks a free HTTPS port in that range. To use preconfigured Tailscale Services, choose `expose: service` and allow reviewers to reach the service on TCP 443.

To require approval for a UI change, add this entry to the `items` list in `.agents/closeout.yaml`.

```yaml
- id: look-at-the-ui
  kind: preview
  gate: beforePR
  approval: human
  paths: ["src/dashboard/**"]
```

Open the work item while the preview is live, follow **Open live preview**, then approve the displayed commit in Paws. A different commit needs a new approval. If the preview expires, run the implementation again to get a new link.

## Configure a repository in `.agents/paws.yaml`

Every repository needs a valid `.agents/paws.yaml` on `origin/main` before Paws starts work. Paws holds new work in that repository until the file is present and valid. It names the [agents](configuration.md#choose-the-agents-in-pawsyaml) that work there and [where their VMs run](create-vm.md#choose-providers-for-a-repository), and this is the smallest file that code work can start with.

```yaml
version: 1
agents:
  implementer:
    agent: claude
  reviewer:
    agent: codex
vm:
  providers: [host]
```

You can add settings for agent presets, VM requirements, Rulecheck mode and retry limits. Changes to the file in a pull request take effect after they merge.

```yaml
version: 1
agents:
  implementer: { agent: codex, model: gpt-6.2-sol, effort: high }
  reviewer: { agent: claude, model: opus }
vm:
  resources: { cpus: 4, memory_gb: 8, disk_gb: 40 }
  max: { cpus: 8, memory_gb: 16 }
  pinned: { cpus: 4, memory_gb: 8 }
  packages: [libc6-dev, binutils, libstdc++-15-dev]
  providers: [boat, exe-dev]
rulecheck:
  mode: enforce
limits:
  ci_fix_attempts: 3
  ci_reruns: 1
  closeout_quiet_minutes: 90
  turn_recoveries: 2
  stop_hook_refusals: 3
  closeout_unavailable: 3
```

- `version` is required and must be the number `1`.
- `description` is optional and accepts 1 to 2,000 characters after trimming. It takes precedence over saved and generated descriptions. To change it, edit the file on `main`.
- `commits.session_line` is optional and defaults to `true`. Set it to `false` to leave the [session line](configuration.md#the-session-line-in-commits) out of commits.
- `closeout.check_results` defaults to `poll`. Set it to `notify` to deliver finished checks to the implementer after all runners for the repository support notifications.
- `vm` holds the VM settings. Everything in it except `vm.providers` is optional.
- `vm.resources` is optional. Each resource is an optional positive number with its own maximum. `cpus` allows up to 64, `memory_gb` up to 256 and `disk_gb` up to 1000. On exe.dev and VM hosts, `disk_gb` sets the VM's disk size, rounded up to a whole GB. The minimum sizes are 25 GB on exe.dev and 10 GB on VM hosts. VM hosts support up to 500 GB and use 30 GB when `disk_gb` is omitted. Boat picks the smallest type that meets the resource request, with fixed disks of 51, 111 or 251 GB.
- `vm.max` caps the requested issue VM size and `vm.pinned` sets the requested size before applying caps. Both accept optional `cpus` and `memory_gb` with the same ranges as `vm.resources`. A pin above the corresponding cap in the file invalidates the file. Omitted values leave the corresponding resource uncapped or unpinned. Workspace limits still apply.
- `vm.packages` is optional and accepts up to 100 Debian or Ubuntu package names. Each name must match `^[a-z0-9][a-z0-9+.-]{0,99}$`. Paws installs these packages on issue VMs.
- `vm.providers` is required for work that needs a VM. It lists where Paws may create issue VMs for this repository, in the order to try them. Use `host` for your VM hosts, `exe-dev`, `boat` or `hetzner`, or the id of another installed VM provider plugin. It accepts 1 to 20 different ids, and each must match `^[a-z][a-z0-9-]{0,63}$`. Paws uses no provider outside the list. Without it the rest of the file still counts, and [new VMs wait](create-vm.md#choose-providers-for-a-repository).

Unknown keys, out-of-range values, invalid package names, an empty or repeated `vm.providers` entry and malformed YAML invalidate the whole file. Paws reports the reason and holds new work until the file on `main` is valid.

Every key in `limits` is optional and accepts a whole number, except `item_spend_usd`, which accepts any number of US dollars.

| Key                      | Range    | When omitted                                                                                                                                                                                                                                           |
| ------------------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ci_fix_attempts`        | 1–10     | Uses [`PAWS_DEFAULT_CI_FIX_ATTEMPTS`](configuration.md#deployment-defaults), which defaults to 3.                                                                                                                                                      |
| `ci_reruns`              | 0–3      | Paws and the agent can each re-run failed or cancelled CI once per commit. Setting this key gives them a shared limit per commit.                                                                                                                      |
| `closeout_quiet_minutes` | 15–720   | After 90 minutes without a finished check, a new CI result or a state change, Paws stops Closeout and asks whether to retry or send the work back to the agent. A step still gets its own time limit.                                                  |
| `turn_recoveries`        | 0–5      | Allows two recoveries per turn before asking. The existing repeated-failure check can stop a turn earlier.                                                                                                                                             |
| `stop_hook_refusals`     | 1–10     | Refuses to finish three times for the same pending checks, then lets the turn end on the next attempt.                                                                                                                                                 |
| `closeout_unavailable`   | 1–10     | Lets the turn end on the third unavailable answer at the same commit.                                                                                                                                                                                  |
| `item_spend_usd`         | 0–10,000 | Uses the [workspace limit](configuration.md#item-limits). When the workspace has that limit, this value replaces it: Paws asks before the next agent turn once an item spent this much, and 0 turns it off. Without a workspace limit it does nothing. |
| `item_turns`             | 0–1,000  | Uses the [workspace limit](configuration.md#item-limits). When the workspace has that limit, this value replaces it: Paws asks before an item's next agent turn once it had this many, and 0 turns it off. Without a workspace limit it does nothing.  |

Rulecheck is part of Paws and its runner. Set `rulecheck.mode` to `shadow` to report findings or `enforce` to let Rulecheck gate Closeout. Paws uses `shadow` when the file omits the mode or is invalid.

The `agents` section chooses an `implementer` and a `reviewer`, which must use different models. The same model from another agent or provider counts as the same one; two agents that name no model pass. Code work waits until the file names both. Each profile requires an `agent`: the ID of an installed coding agent, `claude`, `codex` or `opencode`. If the file names one that isn't installed, Paws [installs it](plugins.md#plugins-that-paws-installs-itself) if it is one of ours. Otherwise work waits with a message that names it. You can also set `model`, `effort` and [`provider`](configuration.md#choose-the-agents-in-pawsyaml), which names the inference provider that runs the agent's models. A `fast` key from older files is ignored: agents run with fast mode off. Omitting `model` uses the agent's default model.

Use `agents.routing` to send small, well-scoped tasks to a cheaper implementer. `agents.presets` defines the presets that the rules name. Each preset has a name (1–40 letters, digits, spaces, dots, underscores or hyphens; matching ignores case) and its own implementer and reviewer. Each rule has a `name` (lowercase letters, digits and dashes), a `preset` whose implementer the route uses, up to 50 `paths` globs, `max_files` (1–100) and `max_lines` (1–2000). A file may list up to 20 rules.

```yaml
agents:
  implementer: { agent: codex, model: gpt-6.2-sol, effort: high }
  reviewer: { agent: claude, model: opus }
  presets:
    small:
      implementer: { agent: opencode }
      reviewer: { agent: claude, model: opus }
  routing:
    - {
        name: infra,
        preset: small,
        paths: ["terraform/**"],
        max_files: 3,
        max_lines: 150,
        checks: infra,
      }
```

A rule that names a preset the file doesn't define makes the file invalid, and every agent that a used preset names must be installed. Labels in an issue tracker don't choose a preset.

When Paws starts a run, it compares the task's scope estimate with the rules in order, and the first rule that fits wins. A rule fits when every estimated file matches one of its `paths` globs, the file and line counts stay within its limits, and no file is high-risk. High-risk files are those in an `.agents`, `.paws` or `.rulecheck` folder at any depth and those that the policy on main loads from elsewhere, plus those matching `merge.high_risk_paths`. Paws doesn't route an item when the estimate is missing or not confident, when the delegation has other items, when the preset's implementer matches the reviewer, or when that implementer is unusable on the repository's runners. A routed run changes only the implementer; the reviewer stays as it would be. A run keeps its route for retries. Removing a rule affects only new runs.

A rule's optional `checks` names a [profile](#choose-checks-for-each-kind-of-work) in `.agents/closeout.yaml`, so this kind of work runs other checks. The profile stays when another agent does the work, such as after Paws restarts an item that outgrew its rule. If you remove the rule or its `checks`, work that starts again runs without the profile, and Paws says so in the session.

The OpenCode plugin's `googleAiPlan` setting keeps the repository's work off OpenCode accounts signed in with a Google AI plan. Google logs prompts, code and responses on these accounts. With `false`, Paws never places the repository's items on such an account, even when it is the only free one. Without it, the workspace's plugin setting decides, and these accounts are allowed by default.

```yaml
plugin_settings:
  agent-provider:opencode:
    googleAiPlan: false
```

The optional `merge` section describes how the repository merges. Paws reads it from `main` for publication, merge and scheduling decisions.

```yaml
merge:
  packages: [apps/*, packages/*]
  parallel_files: [bun.lock]
  high_risk_paths: [src/auth/**]
  rule_files:
    ".rulecheck/**": checks
  review_apps: [acme-review]
  ignore_comment_bots: ["codecov[bot]"]
  ignore_comment_markers: ["<!-- deploy preview -->"]
  suggested_findings: next_turn
  comment_quiet_seconds: 60
  comment_max_wait_seconds: 300
```

- `packages` lists up to 100 package roots such as `apps/*` inside the repository. Defaults to none.
- `parallel_files` lists exact paths, without globs, that the overlap check does not hold work for. Defaults to none.
- `high_risk_paths` lists globs for high-risk files. No routing rule fits work that changes one, so the usual agents and every check run. After a conflict fix all checks run again too. It asks nobody: for that, add the [High-risk files check](#high-risk-files). Defaults to none.
- `rule_files` says who approves changes to Paws' own rule files. See [Choose who approves rule files](#choose-who-approves-rule-files).
- `review_apps` lists up to 100 GitHub App slugs, such as `acme-review`, whose reviews and comments Paws follows and whose checks on the head it waits for before acting on review feedback. A bot's login is its slug plus `[bot]`, so `acme-review` matches `acme-review[bot]`, in any case. Defaults to none, so no bot's feedback reaches the agent. A bot also in `ignore_comment_bots` is ignored.
- `ignore_comment_bots` lists up to 100 bot logins whose pull request comments never restart the item. Defaults to common status bots such as `codecov[bot]` and `linear[bot]`.
- `ignore_comment_markers` lists up to 100 one-line markers of at most 200 characters. A comment containing one never restarts the item. Defaults to none.
- `suggested_findings` is `off`, `next_turn` (default) or `own_turn`.
- `comment_quiet_seconds` is how long Paws waits after the latest pull request comment or changes-requested review before it sends what it collected to the agent in one fix round. Defaults to 60.
- `comment_max_wait_seconds` sends them anyway this long after the first one, even while comments keep coming. Defaults to 300, and a value below `comment_quiet_seconds` waits the quiet time. Both are whole seconds from 0 to 3600 and apply to the next comment.

#### Choose who approves rule files

A person approves each change to `.agents/**`, `.paws/**` and `.rulecheck/**` before the merge, because these files decide how Paws works on the repository. This covers folders with these names at every depth, such as `apps/web/.agents/checks.yaml`. It also covers each file that `.agents/closeout.yaml` on main loads from elsewhere: an import, a probe or a skill with its whole folder. `merge.rule_files` can leave one of the three to the checks:

```yaml
merge:
  rule_files:
    ".agents/**": person
    ".rulecheck/**": checks
```

- `person` is the default, also for a folder that isn't listed. With `checks`, the change merges like any other once Closeout accepts it.
- The choice for `.agents/**` also decides about the files that the policy loads from elsewhere.
- While Paws can't read the policy on main, every change needs a person, unless `.agents/**` is left to the checks.
- Paws reads the choice from main, so a pull request can't change the rule for itself.
- A change to this choice always needs a person, whatever it says.
- Work that came in from outside still needs a person for the exact commit.

An invalid value in `merge` invalidates the whole file. The error names the key. A missing or invalid file means the defaults above.

The optional `splits` section lets an agent propose smaller parts of a large task. Paws keeps the parts in the parent's group, links their dependencies and starts them in Paws. For a tracker issue, Paws replies with links and keeps the issue in progress until every part merges. If neither the approver nor the delegator is a workspace member, Paws replies with the steps as text and starts nothing.

```yaml
splits:
  enabled: true
  max_sub_issues: 2
  approvals_before_auto: 2
```

- `enabled` lets agents propose a split. Defaults to `true`. A sub-issue is never split again.
- `max_sub_issues` is the most sub-issues in one split, from 1 to 5. Defaults to 2.
- `approvals_before_auto` is how many splits a person must approve in the workspace before splits run without approval, from 0 to 10. Defaults to 2. At 0, splits run without approval as soon as they are on.

An invalid value in `splits` invalidates the whole file, like `merge`.

Once a split starts, the parent's issue page shows how many sub-issues merged, each sub-issue's implementation, verification and merge progress, and which merge a waiting sub-issue needs. Open questions from sub-issues you can see are listed above them, and a reply there goes to that sub-issue's question. The parent shows as waiting, not done, until every sub-issue merges. Each sub-issue's own page links back to its parent, shows its description from the split, and names the sub-issues it depends on or that depend on it; when you can't open the parent, it shows only the parent's identifier.

For the implementer, a matching route comes first. Repository profiles take precedence over service environment defaults and built-in defaults, in that order. If an implementer or reviewer profile is unusable on the repository’s runners, Paws explains the fallback in the Linear session. Paws saves the effective profiles and the trusted `main` commit with the run.

### Issue match

The first independent review answers up to 20 acceptance points and lists changes outside the request. Set `issueMatch: inform` on a different review to choose it instead. Only one review may enable issue match. Set `issueMatch: off` on the first review to skip the comparison.

With the default `inform`, the answers appear on the work page. With `issueMatch: block`, a missing point sends the work back for changes within the usual review round limit. Unclear or unchecked points and extra changes never block. A member who can see the work can choose **Counts as met** or **Not needed** and undo the decision. A decision follows the exact text through later reviews, even if the points move.
