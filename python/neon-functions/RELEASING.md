# Releasing `neon-functions`

`neon-functions` is published to PyPI from
[`databricks/secure-public-registry-releases-eng`](https://github.com/databricks/secure-public-registry-releases-eng),
by the same `neon-pkgs.yml` workflow that publishes this repository's npm packages. The
workflow checks this repository out at a ref, tests and builds the package, scans the
artifacts, and uploads them only after the publish job's GitHub environment is approved. It
uses [trusted publishing](https://docs.pypi.org/trusted-publishers/): PyPI accepts an OpenID
Connect token from that workflow, so no PyPI API token is stored anywhere.

Nothing in this repository publishes it: `.github/workflows/neon-functions-python.yml` only
runs the package's tests. It has no changesets either: the version lives in `pyproject.toml`.

## One-time setup

Do these in order, before the first release.

1. **Check the name is free.** <https://pypi.org/project/neon-functions/> should answer
   "404 Not Found".
2. **Add `neon-functions` to the release workflow.** `neon-pkgs.yml` in
   `databricks/secure-public-registry-releases-eng` needs a `neon-functions` choice for its
   `package` input, with a publish job behind a GitHub environment that has required reviewers
   and allows only `main`. That repository's owners review the change.
3. **Register a pending trusted publisher on PyPI.** This needs an owner of Neon's PyPI
   organisation. Signed in to PyPI, open *Your account → Publishing*
   (<https://pypi.org/manage/account/publishing/>), and under *Add a new pending publisher*
   pick *GitHub* and enter:

   | Field | Value |
   | --- | --- |
   | PyPI Project Name | `neon-functions` |
   | Owner | `databricks` |
   | Repository name | `secure-public-registry-releases-eng` |
   | Workflow name | `neon-pkgs.yml` |
   | Environment name | the environment the `neon-functions` publish job names |

   A pending publisher does **not** reserve the name: the name is only taken when the first
   release is uploaded, so do step 4 straight away.
4. **Publish the first release** as described below. The upload creates the project, owned by
   the account that registered the pending publisher, and turns the pending publisher into a
   normal one.
5. **Move the project into Neon's PyPI organisation**, from the organisation's *Projects*
   page, and add the people who should be able to manage it.

## Each release

1. In a pull request, bump `version` in `python/neon-functions/pyproject.toml`, run `uv lock`
   in `python/neon-functions` so `uv.lock` records the new version, and merge it.
2. Do a dry run of the release workflow on `main`:

   ```bash
   gh workflow run neon-pkgs.yml --repo databricks/secure-public-registry-releases-eng \
     -f package=neon-functions -f ref=main
   ```

   Check that the test, build and scan jobs pass.
3. Dispatch it again with the dry run turned off, and approve the publish job's environment
   when it asks. It uploads the wheel and the source distribution.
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
fixed with a new version.
