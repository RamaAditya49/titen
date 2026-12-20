# Release

The npm package is **`titen-memory`**, not `titen`. The registry rejects the
short name outright:

```
403 Forbidden - PUT https://registry.npmjs.org/titen
Package name too similar to existing package vite
```

That is npm's typosquat filter, not a name collision — `npm view titen` returns
404 to this day. Do not "fix" `package.json` back to `titen`; the publish will
fail at the registry after every local check has passed. The **CLI command is
still `titen`**, because that comes from `bin`, not from the package name.

**Only a package version change pushed to protected `main` by the personal
repository owner publishes automatically to npm after preflight.** The GitHub
push actor and sender matter, not the commit author. A rerun by someone else
cannot publish automatically. Bot pushes, organization ownership and other
contributors require the manual route. No approval pause precedes automatic
npm publication. For coordinated releases use a non-owner merge to avoid
starting the npm-only path. A maintainer manually dispatches
[Release](../../.github/workflows/release.yml) on protected `main`. After
preflight and environment approval it publishes the verified npm tarball,
an annotated Git tag and GitHub Release, and the tested GHCR image. It never
deploys a server or website, updates a plugin manager, or publishes to the
[MCP Registry](../deployment/mcp-registry.md).

The separate [website handoff](#website-handoff) updates the schema-1 stable
manifest at `https://titen.dev/version.json`. It records CLI and plugin versions
independently. npm `latest` remains the package installation authority, and
host-native plugin managers remain the plugin installation authority.

## Versioning and channels

**Titen stays on `0.x` until the API stops moving.** SemVer clause 4 is explicit:
*"Major version zero (0.y.z) is for initial development. Anything MAY change at
any time."* That is an accurate description of Titen today: optional model-
driven claim enrichment is implemented but not production-activated, and
consolidation is deterministic. `1.0.0` is a promise of stability, not a
maturity badge; cut it when breaking changes stop, not when the project feels
finished.

While below `1.0.0`:

| Change | Bump | Example |
| --- | --- | --- |
| Breaking — removed route, changed response shape, renamed field | **minor** | `0.1.2` → `0.2.0` |
| Compatible feature, fix, published docs, packaging | **patch** | `0.1.1` → `0.1.2` |
| Internal tests, refactors, contributor process | **none** | no release |

There is no major bump before `1.0.0`. `^0.1.0` does not match `0.2.0`, so the
minor slot is the only breaking-change signal consumers get.

### Two dist-tags, not three

| Tag | Command | What it is |
| --- | --- | --- |
| `latest` | `npm i titen-memory` | The current deliberate release. What everyone gets. |
| `next` | `npm i titen-memory@next` | Optional prerelease for early feedback. |

Prereleases are named `0.2.0-rc.1`, `0.2.0-rc.2`. Skip `alpha` and `beta`: a
three-stage pipeline is ceremony a single-maintainer project will not honour,
and an unused stage is worse than no stage because it implies a gate nobody
runs.

The workflow derives all channels from the version. An `-rc.N` cut uses
`npm publish --tag next`, a GitHub prerelease and only the exact `v…-rc.N`
image tag. A stable cut uses npm `latest`, a regular GitHub Release and both
`v…` and `latest` image tags. To graduate an RC, prepare a new reviewed
release without the suffix. Never move `latest` to an RC.

### Ordinary merges do not change the package version

Every merged issue fix lands on `main` under `## [Unreleased]` in
[`CHANGELOG.md`](../../CHANGELOG.md). **`main` is always the truth; npm `latest`
is the last deliberate cut.** They are allowed to differ, and usually do.

Every pull request declares `none`, `patch`, or `minor`, but ordinary pull
requests never run `npm version`, edit `package.json#version`, create a tag, or
add a released changelog heading. They add notable user-facing changes only to
`Unreleased`. Only a deliberate version change starts the automatic npm path.
At release time, the maintainer chooses the highest impact in the
batch, moves those entries under the dated version, and performs one bump.

Publishing on every merge would burn permanent version numbers. Batch merges
until there is a reason to ship: a fix someone is waiting
on, a coherent set of changes, or a prerelease worth feedback.

So, when asked *which version do we use* — `main` for development, `@latest`
for anyone consuming Titen, `@next` only when a change needs testing before it
reaches `latest`.

## What ships

`package.json#files` is an allowlist:

| Included | Why |
| --- | --- |
| `src/core/**` | The shared kernel. |
| `src/runtime/bun/**` | The `titen` CLI and `Bun.serve` runtime. |
| `src/sdk.ts` | Source of truth for the SDK. |
| `dist/npm/**` | Type-stripped SDK and declaration files, built by `prepack`. |
| `dist/index.html`, `dist/dashboard/**`, `dist/_astro/**`, `scripts/dashboard-adapter.ts` | Packaged Astro dashboard and its same-origin adapter. |
| `README.md`, `SECURITY.md`, `LICENSE` | npm entrypoint, disclosure policy, and license. |

Not shipped: Astro source (`src/pages`, `src/styles`), the Cloudflare adapter
(deploy that from a clone with `wrangler`), tests, and repository-only docs.

Installing `titen-memory` brings its runtime dependencies, including WebAuthn.
The manifest declares pinned `sqlite-vec@0.1.9` as an optional peer; a vector-enabled VPS
installs it explicitly, which brings its platform binary. The repository also
retains it as a devDependency for integration tests. `astro`, `wrangler`,
`playwright`, and `miniflare` remain development-only; none belongs on a
consumer's disk.

## Publishing

### Required settings

Configure these **before** the first dispatch. Committing the workflow does
not configure external permissions or prove an artifact is available.

1. Enable GitHub Actions on standard GitHub-hosted Ubuntu runners. Protect
   `main`: require reviewed pull requests and passing [CI](../../.github/workflows/ci.yml).
   Review workflow, setup and dependency changes especially carefully. Keep
   default token permissions read-only. Allow the release workflow to create
   `v*` tags and releases, but protect tags from updates and deletion.
2. In **Settings → Environments**, create
   [`release`](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments).
   for npm OIDC only, without secrets or required reviewers. Create a second
   environment `release-review` with **Required reviewers** for the manual
   gate and GitHub Release and GHCR jobs. Restrict **both** to the selected
   branch `main` only (no tags). Keep the workflow protected: anyone able to
   replace it on main can change the owner check. To pause automatic publication,
   restore required reviewers on `release`.
3. In npm's **`titen-memory` → Settings → Trusted Publisher**, select
   [GitHub Actions](https://docs.npmjs.com/trusted-publishers/). Enter the
   exact owner and repository from `package.json#repository.url`, workflow
   filename **`release.yml`** (not its path) and environment **`release`**.
   Allow direct `npm publish`, not separate dist-tag management. Require 2FA,
   disallow publishing tokens and remove obsolete tokens. Do **not** add an
   npm token or login step. The job uses Node 24 with npm 11.5.1 or newer.
4. Allow the repository's `GITHUB_TOKEN` to write its
   [GHCR package](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry).
   For a pre-existing package, grant this repository write access under
   **Manage Actions access**. Check package visibility: a first push can be
   private. Make the intended public image public and verify an anonymous
   pull before advertising it. No registry password or PAT belongs in Actions.

### Cut a release

1. Open a release PR. Set the exact version in `package.json` and in both
   version fields of `server.json`, including any `-rc.N` suffix. Move the
   selected `Unreleased` entries to `## [VERSION] — YYYY-MM-DD` for the UTC
   publication day. Include the current `schema N` token under that heading,
   even for RCs. Update compare links and preview `bash scripts/changelog-section.sh`.
   Do not create a tag, run `npm version` or publish from the PR.
2. Merge the reviewed PR. Check CI on that exact `main` commit. Record the
   current good npm dist-tags, GitHub release and GHCR digest for rollback.
   Check that the proposed GHCR version tag is unused.
3. For an owner merge, follow the automatic npm run and verify npm only.
   Otherwise, in **Actions → Release → Run workflow**, select `main`, type
   the exact package version **without `v`**, and check the publish confirmation.
   Runs are serialized; do not start a second run to retry a partial release.
4. Review preflight, the run SHA, version and generated `notes.md` before
   approving **`release-review`** on manual runs. Preflight checks the public repository,
   branch, package, dated notes, unused version and Git tag. The version must
   advance npm `latest`; an RC must also advance `next` if present. It runs `pnpm test:all`
   (including MCP manifest and catalogue checks), verifies the npm archive and
   [smoke-tests the final image](../deployment/container.md). It retains only
   the package with notes and the image as same-run artifacts for **one day**.
5. The npm job verifies the UTC date and `main` head again and
   publishes the checked `.tgz` using OIDC with provenance and lifecycle
   scripts disabled. If `main` moved or the day changed, stop and prepare a
   fresh candidate. After npm succeeds, approve the GitHub Release and GHCR
   jobs when prompted. They use separate `contents: write` and `packages: write`
   tokens. Neither can mint npm tokens. The publishing jobs do not check out
   source, install project dependencies or rebuild the artifacts.
6. [Verify all three destinations](#after-publishing). The registry listing
   and stable website are separate reviewed operations, not side effects of
   the workflow.

For local rehearsal use `pnpm install --frozen-lockfile`,
`pnpm exec playwright install --with-deps chromium`, `pnpm test:all`,
`bash scripts/verify-pack.sh` and `bash scripts/smoke-docker.sh`. No
publishing credentials are needed. See [CONTRIBUTING.md](../../CONTRIBUTING.md#repository-stage)
for the maintained and historical type checks.

## Changelog and GitHub releases

[`CHANGELOG.md`](../../CHANGELOG.md) is the single source for release notes;
the GitHub release body is generated from it by
[`scripts/changelog-section.sh`](../../scripts/changelog-section.sh) so the two
can never drift. Do not hand-write a release body.

Keep each released changelog section easy to scan:

1. begin with a one- or two-sentence summary when the release needs context;
2. put `### Upgrade notes` first when an operator must migrate or reconfigure;
3. use the applicable Keep a Changelog headings: `Added`, `Changed`,
   `Deprecated`, `Removed`, `Fixed`, and `Security`;
4. omit empty headings; and
5. prefix every incompatible change with **`Breaking:`** and describe the
   required migration in the same item.

**Date every heading in UTC.** The heading date must equal the npm registry
publish date for that exact version, not the maintainer's local calendar day.
A late-evening publish in UTC+7 lands on the previous UTC day, and recording the
local date makes the changelog useless as a cross-reference against registry
metadata. The registry is the authority:

```bash
version=$(node -p 'require("./package.json").version')
curl -s https://registry.npmjs.org/titen-memory \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>
      console.log(JSON.parse(s).time[process.argv[1]].slice(0,10)))' "$version"
grep -n "^## \[$version\]" CHANGELOG.md
```

The two must print the same date. Re-check immediately after publication and
correct the heading through a reviewed change if the clock crossed midnight
UTC during publication. Never move the published tag. Historical headings for
0.5.7, 0.5.6, 0.5.5, and 0.2.0 were corrected this way on 2026-08-04.

The generator adds the exact install command and links to the install guide,
the matching titen.dev page, and the versioned npm package. These presentation
lines are derived from the version; the release content still comes only from
`CHANGELOG.md`.

Every published version needs a `vN.N.N` tag and a GitHub release. The one
exception on record is **0.1.0**, published from a staging tree before the
packaging work was committed — no commit represents it, so it has no tag.
Do not retrofit one onto a later commit; that would point the tag at code the
release never contained.

### Website handoff

A stable release is not complete until its static discovery surface is live.
After npm `latest`, the annotated tag, the non-draft GitHub Release and the
GHCR image agree, update a clean branch in the website repository:

```bash
pnpm release:sync <version>
pnpm release:sync <version> --check
pnpm build
```

`release:sync` reads the public GitHub Release, the package and Codex-plugin
manifests at that exact tag, and npm `latest`. It writes a reviewable Markdown
snapshot plus `src/data/release.json`; the website build itself remains offline
and deterministic. If the plugin version did not change, its previous release
date and notes link stay unchanged.

Merge and deploy the reviewed website change manually, then smoke
`/version.json`, `/releases/<version>`, the homepage release badge, and both
`titen.dev` hostnames. Do not announce the release as complete before those
checks pass. If published notes need a correction, update `CHANGELOG.md`,
replace the GitHub Release body with regenerated output, then sync and deploy
the website again.

The homepage carries the widest reach and the fewest caveats, so two claims are
checked by hand on every deploy:

- **Stability.** `"channel": "stable"` in `version.json` is a release-channel
  discriminator — `fetchStableRelease()` in `src/runtime/bun/release.ts` rejects
  a manifest without it — and it says nothing about the API. Rendering the bare
  word *stable* beside the version reads as a product-stability claim and
  contradicts both `README.md` and `CHANGELOG.md`. The badge must name the
  channel and disclose pre-1.0, for example `v0.5.7 · stable channel · pre-1.0`.
- **Vectorize.** Verification on an isolated deployment is not evidence of
  general availability. Keep status claims consistent in tables and prose.

This handoff does not use GitHub Actions, a webhook, a scheduled job, or a
runtime GitHub API request. Roll back a bad website deployment to its previous
Cloudflare Worker version; do not republish an unchanged npm release.

### Where published links live

- `README.md` links once to the stable
  [`titen-memory`](https://www.npmjs.com/package/titen-memory) package page. Its
  npm badge reads the current registry version, so releases do not hard-code a
  version there.
- `CHANGELOG.md` keeps that stable package link near the top. Each released
  version reference points to its GitHub Release, which carries the tag and
  release notes.
- Use `https://www.npmjs.com/package/titen-memory/v/<version>` only when exact
  registry evidence is needed. Do not copy version-specific npm links into the
  README, product docs, or deployment docs.
- `package.json` remains the source for npm's repository, homepage, and issue
  links; do not duplicate that metadata in release notes.

## Verifying a candidate

`scripts/verify-pack.sh` packs the current tree, checks its public contents,
installs the tarball into a throwaway directory and verifies that:

1. the packaged README contains no repository-relative references to omitted files;
2. `SECURITY.md` and key-management guidance ship with the package;
3. the dependency tree contains no build toolchain and the CLI reports the package version;
4. packed SDK declarations resolve in real TypeScript consumer projects;
5. `titen bootstrap` creates a database and an API key;
6. `titen serve` answers `/readyz` with every migration applied;
7. plain `node` can `import { TitenClient } from "titen-memory"` and `"titen-memory/sdk"`;
8. a global install under a custom npm prefix exposes an executable `titen` bin;
9. that packed global executable runs with Bun as the only runtime on `PATH`.

The bootstrap and serve checks execute the installed `node_modules/.bin/titen`
entrypoint, so a missing or invalid bin fails without importing npm's private
package normalizer or assuming where npm itself is installed. The gate therefore
works with a system npm and a custom user global prefix as well as an npm
installed under that prefix.

Run it before every publish. It exits non-zero on the first failure.
`TITEN_PACK_OUTPUT` can specify an absolute output path for the exact verified
archive; the workflow uses this instead of packing twice.

## After publishing

From a checkout of the approved commit, compare the package version, channel,
GitHub Release, annotated tag target and image revision with the run:

```bash
version=$(node -p 'require("./package.json").version')
channel=latest
if [[ $version == *-rc.* ]]; then channel=next; fi
npm view "titen-memory@$channel" version
npm view "titen-memory@$version" dist.integrity dist.attestations
gh release view "v$version" --json tagName,isDraft,isPrerelease,url
git ls-remote origin "refs/tags/v$version^{}"
image="ghcr.io/$(gh repo view --json nameWithOwner --jq '.nameWithOwner | ascii_downcase')"
docker pull --platform linux/amd64 "$image:v$version"
docker image inspect "$image:v$version" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}'
bunx "titen-memory@$version" --help
```

For stable cuts, compare the version and `latest` image digests. For RCs,
confirm the stable npm, GitHub and GHCR pointers have not moved.

The npmjs.com page renders `README.md`; its repository-only documentation and
image references use stable absolute GitHub URLs because those files are not in
the package allowlist.

## Interrupted releases and rollback

- **Before npm accepts the version:** reject a pending approval or cancel the
  run. Correct source or settings, review any changes and dispatch again.
  If the publish step timed out, inspect npm for the exact version first.
- **After npm accepts it:** never republish, unpublish to reuse a version, or
  force-move a Git tag. Compare npm's `dist.integrity` with `sha512-` followed
  by `openssl dgst -sha512 -binary titen.tgz | openssl base64 -A` on the run
  artifact. Stop on a mismatch. If an untouched downstream job failed, rerun
  only that job with fresh approval while its artifact is available and the
  channel is current. Never rerun a stale job over a newer release.
- **Partial GitHub or image publication:** inspect the existing tag's peeled
  SHA and the image digest before acting. If the correct annotated tag exists
  but the release does not, use `gh release create` with `--verify-tag` and
  `--notes-file notes.md` from that run, plus `--prerelease --latest=false`
  for an RC. If only the stable image alias is missing, restore it from the
  verified version digest. Resolve conflicts or expired artifacts through
  maintainer review; do not substitute a rebuild from today's `main`.
- **Bad release:** pause further approvals. Pin consumers to the last known
  good version or image digest; check migration compatibility before reverting
  a service. With a package owner's interactive 2FA, move the affected npm
  dist-tag back (`npm dist-tag add titen-memory@GOOD latest`, or `next` for
  an RC) and deprecate the bad version with upgrade instructions. For stable
  releases, mark the previous GitHub Release latest, restore GHCR `latest`
  from the recorded digest and roll back the website separately. Preserve the
  bad version's evidence and ship a corrected, higher version through review.
  If authorization is suspect, disable Release and remove npm trust first.

## Supply-chain assurance

The workflow requests [npm provenance](https://docs.npmjs.com/generating-provenance-statements/)
for the public package. Verify the attestation's source repository, workflow
and commit against the annotated tag; do not assume older versions published
by hand have provenance. From an npm consumer with the package installed:

```bash
npm audit signatures
npm view "titen-memory@$version" dist.integrity dist.attestations
```

Registry integrity identifies the archive bytes. Provenance links the
published archive to a workflow run; it is not a review of the source code.
