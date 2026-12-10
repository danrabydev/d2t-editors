# Releasing d2t

Publishing runs from `release/<version>` branches in [danrabydev/d2t-editors](https://github.com/danrabydev/d2t-editors). CI runs on pull requests, on pushes to `main` and `release/**`, and on manual dispatch. A manual dispatch of **release** re-runs CI only. It does not publish.

The Marketplace, Open VSX, and GitHub release jobs run on a push to `refs/heads/release/*`, and when [manual release](#cut-a-release-from-actions) calls that workflow with the same ref. Marketplace publish uses the `marketplace` environment. Open VSX and the GitHub release use the `release` environment.

## Preview listing and pre-release builds

Until 1.0.0, 0.x releases use **both**:

- `"preview": true` in `editors/vscode/package.json` (a Preview badge on the listing).
- The Marketplace / Open VSX **pre-release** flag, but only when the minor version is odd.

The first publish is **0.3.0**: a preview listing plus a pre-release build (`--pre-release` on `vsce package`, `vsce publish`, and `ovsx publish`). Even 0.x minors (for example 0.4.0) still have `"preview": true` but publish as regular versions. **1.0.0** is the first full release: remove `"preview"` and do not pass `--pre-release`.

The `package` job fails if the branch is not exactly `release/<version>` (matching both `package.json` files), if a 0.x release is missing `"preview": true`, if 1.0.0 or later still has it, or if a pre-release build's `engines.vscode` does not satisfy vsce's minimum (`>=1.63.0`; this extension uses `^1.85.0`).

## Cut a release from Actions

On the Actions tab, run **manual release** from `main`. It takes a `bump` of `patch`, `minor`, or `major`, and an optional exact version `x.y.z` that overrides the bump.

The cut job runs only from `main`, and only when danrabydev starts the workflow. The publish job and the pull request job need that job, so they do not run otherwise. The workflow checks out `main`. It fails before it pushes if `release/<version>` already exists, or if the tag or GitHub release `v<version>` already exists, or if the version is not greater than the version on `main`, or if `editors/vscode/changelog.yml` already has that version. A 0.x release still requires `"preview": true`. `1.0.0` and later still require that flag to be removed first. This workflow does not edit it.

`editors/vscode/changelog.yml` is the changelog, newest release first. There is no Unreleased section, and pull requests do not add bullets. `editors/vscode/CHANGELOG.md` is generated from it. The workflow prepends `## <version>` from the titles of pull requests whose merge commit is on `main` since the highest `v<x.y.z>` tag or `release/<x.y.z>` branch. A stacked pull request counts even when its base branch was not `main`. `feat` is Added, `fix` is Fixed, `security` and `sec` are Security, and `perf`, a breaking `!`, or any other user-facing title is Changed. The conventional prefix is removed and `(#N)` stays. `ci:`, `test:`, `docs:`, `chore:`, `build:`, `style:`, and `refactor:` are left out, and so is a back-merge titled `Release x.y.z`. If nothing user-facing remains, the section is `Maintenance release.` The markdown is then regenerated. Regenerate by hand with `node --experimental-strip-types editors/vscode/scripts/changelog.ts`. The odd-minor pre-release rule is unchanged.

It then pushes `release/<version>` with one commit, `release: <version>`. That commit sets the root `version` in `package.json`, `editors/vscode/package.json`, and `editors/vscode/package-lock.json`.

A push made with the workflow token does not start other workflows, so the same run calls `release.yml` with that ref. Tests, package, Marketplace publish, Open VSX (only when `PUBLISH_OPENVSX` is `true`), and the GitHub release are the same jobs as a push to `release/*`. The release is still approved in the `marketplace` and `release` environments.

Those environments decide which branches may deploy from the run's ref. For this workflow that ref is `main`, not `release/<version>`. Add `main` to the deployment branches for `marketplace` and `release`, beside `release/*`, before the first run. The publish jobs still run only for a push to `release/*` or for this call. A push or pull request to `main` does not publish.

If the tests, the package job, Marketplace publish, and the GitHub release all succeed, and Open VSX either succeeds or was skipped, the workflow opens a pull request from `release/<version>` into `main` and merges it with a merge commit. That merge updates `main` and keeps the release branch history, so the published tag stays an ancestor of `main`. If that pull request is already open, the job merges it. If the merge is refused, the job fails and prints the pull request URL. If any of those jobs fail, the pull request is not opened and `main` stays as it is. The `release/<version>` branch is left in place. To retry, delete `release/<version>` as an admin, then run manual release again. A published tag is not removed.

The pull request is opened with the workflow token, which does not start `pull_request` workflows. The release run already tested that commit, so the merge does not wait for checks. A manual dispatch of **release** on the release branch re-runs CI only and does not publish again.

No new secrets. Open VSX still uses `OVSX_PAT` on the `release` environment.

## Cut a release by hand (example: 0.3.0)

1. Open a release-prep pull request into `main`: set both `package.json` files to the same version, and set or remove `"preview"` as the rules above require. Do not add an Unreleased changelog section. If you write the notes by hand, group the pull request titles in `editors/vscode/changelog.yml` the same way **manual release** does, run `node --experimental-strip-types editors/vscode/scripts/changelog.ts`, and commit `editors/vscode/CHANGELOG.md` with it. Merge it only after CI and review.
2. Create the release branch from that `main` commit and push it with no extra commits:

   ```bash
   git checkout main
   git pull
   git checkout -b release/0.3.0
   git push -u origin release/0.3.0
   ```

   Pushing `release/0.3.0` starts the workflow. The unit and VS Code matrices run first. `package` then builds the VSIX (with `--pre-release` for odd 0.x minors) and `SHA256SUMS`, and uploads them as the `vsix` artifact. It does not publish.
3. The publish jobs wait on the `release` environment. After that check passes, `publish-marketplace` runs `vsce publish --oidc` (plus `--pre-release` when applicable). Open VSX runs only when the repository variable `PUBLISH_OPENVSX` is the string `true`.
4. After Marketplace publish succeeds, and Open VSX succeeds or was skipped, `github-release` creates `v0.3.0` on this repository at that commit. The notes are the matching section of `editors/vscode/CHANGELOG.md`. Odd 0.x minors pass `--prerelease`. The VSIX and `SHA256SUMS` are attached. If the release already exists, the job uploads those assets with `--clobber` and updates the notes and target. `--clobber` deletes an existing asset of the same name before the new upload, so a failed upload of a replacement can leave that asset missing until the job is re-run.

`v*` tags should stay immutable once a release is published. Do not retag or force-push a tag by hand. A ruleset that forbids moving `v*` tags will reject a re-run that points the tag at a different commit.

If `vsce publish --oidc` fails on the first try, upload the VSIX by hand on the Marketplace management page as a pre-release (for odd 0.x minors). The workflow does not create the GitHub release unless Marketplace publish succeeds.

## Owner setup

Do these once on this repository before the first publish. Never put secret values in the repo or in this file.

1. Create a GitHub Actions environment named `release`, and use the `marketplace` environment for Marketplace publish. Add a required reviewer. Set the deployment branch policy so `release/*` can deploy. **manual release** runs on `main`, and the environment check uses that ref, so allow `main` on both environments as well. Each publish job is its own deployment, so the reviewer approves Marketplace, Open VSX (when that job runs), and the GitHub release separately.
2. Re-point the Visual Studio Marketplace Trusted Publisher at this repository. The policy should be: repository owner `danrabydev`, repository `d2t-editors`, workflow file `release.yml`, environment `release`. Publish uses GitHub Actions OIDC (`id-token: write` on `publish-marketplace` only). No Marketplace token is stored.
3. Decide about Open VSX. Leave it off until you want it: do not set `PUBLISH_OPENVSX` to `true`. When you do, set that repository variable to the string `true` and store `OVSX_PAT` as a secret on the `release` environment. The Open VSX job publishes the same VSIX.

| Where | Name | Used for |
| --- | --- | --- |
| `release` environment | *(none for Marketplace)* | OIDC Trusted Publishing. |
| `release` environment | `OVSX_PAT` | Open VSX token. Required only after `PUBLISH_OPENVSX` is `true`. |
| Repository variable | `PUBLISH_OPENVSX` | Leave unset, or any value other than `true`, until Open VSX should publish. |
| `github-release` job | `github.token` | Creates or updates the `v<version>` release on this repository. `contents: write` is set on that job only. |

There is no cross-repository release job and no token for publishing to another repository.

Protect `main` and `release/*` so changes go through pull requests and force-pushes are blocked, and restrict who can move or delete `v*` tags.
