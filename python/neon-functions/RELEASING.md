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
   asks. A dry run goes through the approval and the token exchange with PyPI, and skips only
   the upload.
3. Dispatch it again with the dry run turned off, and approve the publish job's environment
   when it asks. It uploads the wheel and the source distribution.

   ```bash
   gh workflow run neon-functions.yml --repo databricks/secure-public-registry-releases-eng \
     -f ref=main -f dry-run=false
   ```

   `ref` can also be a tag or a commit SHA, as long as it is on this repository's `main`.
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

PyPI never lets a version be uploaded twice, even after it is deleted, so a broken release is
fixed with a new version. If the upload stops after the first file, re-run the failed publish
job: it uploads the same files from that run's artifact. If PyPI then refuses a file it already
has, yank the version and release the next one.
