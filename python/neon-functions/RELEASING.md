# Releasing `neon-functions`

`neon-functions` is published to PyPI from
[`databricks/secure-public-registry-releases-eng`](https://github.com/databricks/secure-public-registry-releases-eng),
by its own workflow there, `neon-functions.yml`. (This repository's npm packages publish from
`neon-pkgs.yml` in the same repository, which has no Python path.) The workflow checks this
repository out at a ref, which must be on `main`, then tests and builds the package, tests the
built wheel, scans the artifacts, and uploads them only after the publish job's GitHub
environment, `pypi-neon-functions`, is approved. It uses
[trusted publishing](https://docs.pypi.org/trusted-publishers/): PyPI accepts an OpenID Connect
token from that workflow and environment, so no PyPI API token is stored anywhere.

Nothing in this repository publishes it: `.github/workflows/neon-functions-python.yml` only
runs the package's tests. It has no changesets either: the version lives in `pyproject.toml`.

## One-time setup

Do these in order, before the first release. The `neon-functions` project already exists on
PyPI, as a placeholder.

1. **Create the `pypi-neon-functions` environment** in
   `databricks/secure-public-registry-releases-eng` (*Settings → Environments*), with required
   reviewers and deployments allowed only from `main`. This needs an admin of that repository.
   Do it before step 2: a dispatch creates a missing environment with no reviewers, and once the
   trusted publisher exists, PyPI would accept that environment's uploads.
2. **Add a trusted publisher to the PyPI project.** This needs an owner of `neon-functions` on
   PyPI. Signed in to PyPI, open the project's *Manage → Publishing* page
   (<https://pypi.org/manage/project/neon-functions/settings/publishing/>), and under *Add a new
   publisher* pick *GitHub* and enter:

   | Field | Value |
   | --- | --- |
   | Owner | `databricks` |
   | Repository name | `secure-public-registry-releases-eng` |
   | Workflow name | `neon-functions.yml` |
   | Environment name | `pypi-neon-functions` |

   A dry run (below) is enough to check it: its publish job exchanges the workflow's token with
   PyPI, and fails there if the publisher doesn't match.
3. **Publish the first release** as described below.
4. **Move the project into Neon's PyPI organisation**, from the organisation's *Projects*
   page, and add the people who should be able to manage it.

## Each release

1. In a pull request, bump `version` in `python/neon-functions/pyproject.toml`, run `uv lock`
   in `python/neon-functions` so `uv.lock` records the new version, and merge it. Write the
   version in its normalized form (`0.2.0rc1`, not `0.2.0-rc.1`): the release workflow looks
   for built files named with the version exactly as `pyproject.toml` spells it.
2. Do a dry run of the release workflow on `main`. `dry-run` defaults to `true`:

   ```bash
   gh workflow run neon-functions.yml --repo databricks/secure-public-registry-releases-eng \
     -f ref=main
   ```

   Check that the build and scan jobs pass, then approve the publish job's environment when it
   asks, and wait for the publish job to pass too. A dry run goes through the approval and the
   token exchange with PyPI, and skips only the upload, so a failure there means step 3 would
   fail the same way. Don't dispatch step 3 until this run has finished: the two runs share a
   concurrency group, so the real run would wait behind it.
3. Dispatch it again with the dry run turned off, and approve the publish job's environment
   when it asks. It uploads the wheel and the source distribution.

   ```bash
   gh workflow run neon-functions.yml --repo databricks/secure-public-registry-releases-eng \
     -f ref=main -f dry-run=false
   ```

   `ref` can also be a tag or a full 40-character commit SHA (a shorter one is looked up as a
   branch or tag name), as long as it is on this repository's `main`.
4. Check that the new version is listed on <https://pypi.org/project/neon-functions/> and
   installs:

   ```bash
   uv run --no-project --with neon-functions==<version> --python 3.14 \
     python -c "import neon_functions"
   ```

   Inside Databricks (laptops, Arca, CI), PyPI is reached through the registry proxy, which
   holds back versions less than 7 days old unless `neon-functions` is in the SAFE flag
   `databricks.registryProxy.pypi.allowlistJson`. Until then, the install above fails there
   for a new version; check it from outside, or read pypi.org.

PyPI never accepts a file name twice, even after the file is deleted, and a version's file names
are fixed, so a broken release is fixed with a new version. If the upload stops after the first
file, re-run only the failed publish job (*Re-run failed jobs*): it uploads the same files from
that run's artifact, and PyPI accepts a file identical to one it already has. Don't dispatch
again or use *Re-run all jobs*: both build new files, and PyPI refuses any that differ from the
ones it has. If that happens, yank the version and release the next one.
