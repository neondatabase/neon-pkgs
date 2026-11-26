# Releasing `neon-functions`

`neon-functions` is published to PyPI from this repository by
`.github/workflows/neon-functions-publish.yml`, using
[trusted publishing](https://docs.pypi.org/trusted-publishers/): PyPI accepts an OpenID Connect
token from that workflow, so no PyPI API token is stored anywhere. It isn't part of the npm
release flow, and it has no changesets: the version lives in `pyproject.toml`.

## One-time setup

These steps need an owner of Neon's PyPI organisation and an admin of
`neondatabase/neon-pkgs`. Do them in this order, before the first release.

1. **Check the name is free.** <https://pypi.org/project/neon-functions/> should answer
   "404 Not Found".
2. **Create the GitHub environment.** In `neondatabase/neon-pkgs`, go to *Settings →
   Environments → New environment* and name it `pypi`. Under *Deployment branches and tags*,
   choose *Selected branches and tags* and add `main`. Adding required reviewers is optional;
   with them, every publish waits for an approval.
3. **Register a pending trusted publisher on PyPI.** Signed in to PyPI, open *Your account →
   Publishing* (<https://pypi.org/manage/account/publishing/>), and under *Add a new pending
   publisher* pick *GitHub* and enter:

   | Field | Value |
   | --- | --- |
   | PyPI Project Name | `neon-functions` |
   | Owner | `neondatabase` |
   | Repository name | `neon-pkgs` |
   | Workflow name | `neon-functions-publish.yml` |
   | Environment name | `pypi` |

   A pending publisher does **not** reserve the name: the name is only taken when the first
   release is uploaded, so do step 4 straight away.
4. **Publish the first release** as described below. The upload creates the project, owned
   by the account that registered the pending publisher, and turns the pending publisher into
   a normal one.
5. **Move the project into Neon's PyPI organisation**, from the organisation's *Projects* page,
   and add the people who should be able to manage it.

## Each release

1. In a pull request, bump `version` in `python/neon-functions/pyproject.toml`, run `uv lock`
   in `python/neon-functions` so `uv.lock` records the new version, and merge it.
2. Run the workflow on `main`, from *Actions → Publish neon-functions to PyPI → Run workflow*,
   or:

   ```bash
   gh workflow run neon-functions-publish.yml --repo neondatabase/neon-pkgs --ref main
   ```

   It tests and builds the package, then uploads the wheel and the source distribution.
   Re-running it is safe: files PyPI already has are skipped.
3. Check that the new version is listed on <https://pypi.org/project/neon-functions/> and
   installs:

   ```bash
   uv run --no-project --with neon-functions==<version> python -c "import neon_functions"
   ```

PyPI never lets a version be uploaded twice, even after it is deleted, so a broken release is
fixed with a new version.
