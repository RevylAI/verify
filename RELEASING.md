# Releasing Verify

Publishing packages and pushing tags are maintainer actions. Preparing this repository does not authorize either action.

## Validate a release

Use a clean checkout of the reviewed `main` revision and the tool versions required by the package manifests. Run from the repository root:

```bash
npm ci
npm run build
npm run typecheck
npm test
npm run check:package
npm run check:links -- --release
npm pack --dry-run --workspace ./packages/verify
npm pack --dry-run --workspace ./packages/revyl-verify
```

For Python:

```bash
cd python
uv sync --frozen
uv run --frozen ruff check .
uv run --frozen ruff format --check .
uv run --frozen mypy
uv run --frozen pytest
uv build
uv run --frozen python -m twine check --strict dist/*
uv run --frozen python scripts/check_package.py
```

`check:links` fetches every http(s) link in the skill, the three READMEs, `llms.txt` and the docs index and fails unless each answers 200, and fails when a pinned link or install command names an older version than the package it belongs to (`vX.Y.Z` against `packages/verify/package.json`, `py/vX.Y.Z` against `python/pyproject.toml`, `go/vX.Y.Z` against `Version` in `go/client.go`). Its few exceptions are explicit in `scripts/check-links.mjs` and print a note: links to the version being released are checked against the checkout, because its tag doesn't exist yet; docs.revyl.com guides listed in `UNPROMOTED_GUIDES` are checked through their copy under `packages/verify/docs/guides/` until docs.revyl.com publishes them (remove each one then); and npm package pages are checked through registry.npmjs.org, because www.npmjs.com refuses scripted requests. It also reads every page in docs.revyl.com's `llms.txt` and checks the `@revyl/verify`, `revyl-verify` and Go module pins there, because those pages publish from cognisim-monorepo and nothing in this repository links some of them: a page may pin this checkout's version, or, while it isn't published yet, the release before it, since the docs update merges right after the release publishes. Without `--release` a page that pins anything else prints a warning; with it, the gate fails. The release and Python release workflows run it with `--release`.

Review both npm archives and the Python wheel and source distribution. Package checks validate archive contents and local fake-server behavior; they do not prove publication permissions or live service behavior.

## Prepare a version

Set the same version in `packages/verify/package.json`, `packages/revyl-verify/package.json` (its version and its exact `@revyl/verify` dependency), the alias README's versioned links, the version links in the skill and the version map at the top of the three READMEs, and the `@revyl/verify` pin of every example, including `examples/guides/*`, then run `npm install` to update `package-lock.json`. Add a `## X.Y.Z (unreleased)` section to `CHANGELOG.md` and replace `unreleased` with the release date just before tagging. Docs pages for the release ship in the same change; the docs.revyl.com update merges right after the release is published.

## Agent plugin

The repository root is the `revyl-verify` plugin: `skills/revyl-verify/SKILL.md` is the skill that `init` installs and the npm package ships, `.claude-plugin/` lists it for Claude Code, `.cursor-plugin/marketplace.json` for Cursor, and `plugin.json` (Agent Plugins format) for Capy and other clients. When the skill changes, raise `version` in both `plugin.json` and `.claude-plugin/plugin.json` in the same change, so Claude Code, Cursor and Capy see an update; a Capy organization that added the plugin from GitHub still clicks **Sync** on its page.

## Package rules

Keep the scoped npm package and its alias at the same version, with the alias depending on that exact scoped version. The Go module and Python distribution use their own versions and tags. Never reuse a published version or move an existing tag.

Before any publication, inspect the public registry for the exact package and version. A published version is immutable; network, authorization, malformed-response and registry failures are blockers, not permission to retry blindly.

## Publication

Publication requires a separate maintainer approval. For each package (`@revyl/verify` and `revyl-verify`), configure an npm Trusted Publisher with provider **GitHub Actions**, organization **RevylAI**, repository **verify**, workflow filename **release.yml**, and an empty environment name. Under Allowed actions, enable **npm publish**. The workflow uses Node 24, npm 11.5.1 or later, GitHub OIDC, and no npm token or GitHub environment approval.

After both publishers are configured, publish the reviewed release by pushing an annotated `vX.Y.Z` tag. The workflow validates that both npm package versions match the tag and that a nonempty matching `CHANGELOG.md` section exists before publishing. It runs the full build and checks, compares each packed archive with any exact version already on npm, publishes the scoped package before the alias, and creates an idempotent GitHub release using those validated notes. Stable versions use npm's `latest` dist-tag; prerelease versions use `next` and create a GitHub prerelease. Re-running an identical tag is safe; an existing version with different bytes fails closed. Use the workflow's `dry_run` dispatch input to validate a branch without publishing.

New npm Trusted Publisher configurations expire if they do not complete their first successful publish within two days. Configure them close to the first tag-based release, or recreate expired entries before publishing. Go tags such as `go/vX.Y.Z` do not trigger this workflow.

After publication, verify the exact package version, integrity, dist-tags and archive contents from a fresh consumer. A successful local build or dry run is not proof of publication.

## Python

`.github/workflows/release-python.yml` publishes `revyl-verify` from an annotated `py/vX.Y.Z` tag on a `main` commit whose `python/pyproject.toml` version matches. It needs, once: a PyPI trusted publisher for project **revyl-verify**, owner **RevylAI**, repository **verify**, workflow **release-python.yml**, environment **pypi**; a GitHub environment named `pypi` (limit deployments to `py/v*` tags); the repository variable `VERIFY_PYPI_PUBLISH_ENABLED=true`; and a public repository, which attestations require. The workflow skips a version already on PyPI and validates without publishing on manual dispatch. Python tags create no GitHub release. After publication, install the exact version into a clean virtual environment and import it.
