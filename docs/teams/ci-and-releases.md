# Fork CI & Release Process

This document explains how CI and releases work on the T3 Code Teams fork while staying as close as possible to upstream's release architecture ([03_release.md](../operations/03_release.md)) and keeping merges from `upstream/main` low-conflict.

---

## 1. Workflow isolation strategy

To avoid recurring merge conflicts in upstream's large workflow files (`.github/workflows/ci.yml` and `.github/workflows/release.yml`), we leave upstream workflows untouched and maintain two dedicated fork workflows:

- **[`.github/workflows/teams-ci.yml`](../../.github/workflows/teams-ci.yml)** — Fork CI on standard GitHub-hosted runners (`ubuntu-24.04`), running lint, typecheck, desktop/CLI build, unit/web/server tests, Rust checks, release smoke tests, and the multi-member `test_teams_e2e` suite.
- **[`.github/workflows/teams-release.yml`](../../.github/workflows/teams-release.yml)** — Fork release pipeline for Team builds.
  1. `resolve_commit` selects the source commit and version with `.github/scripts/check-nightly-release.cjs` and `.github/scripts/release-version.cjs`. Then `preflight` reads the upstream base with `scripts/resolve-team-release-metadata.ts`.
  2. `quality`, `test`, `test_web`, `test_server` (skippable on `preview` dispatch with `skip_tests=true`).
  3. `build_bundle` (builds server/web/Electron JS bundle once, reading public relay config from repo `vars.*` or falling back to `.env.example`).
  4. **Direct reuse of upstream's [`.github/workflows/release-desktop.yml`](../../.github/workflows/release-desktop.yml)** for all 6 platform targets (`macOS arm64`, `macOS x64`, `Linux x64`, `Linux arm64`, `Windows x64`, `Windows arm64`) on standard GitHub-hosted runners (`macos-15`, `ubuntu-24.04`, `ubuntu-24.04-arm`, `windows-2025`, `windows-11-arm`) with `relay_client_tracing: false`.
  5. `release` — publishes CLI archives (`t3-*.tar.gz` / `t3-*.zip`), `SHA256SUMS`, desktop installers (`.dmg`, `.AppImage`, `.deb`, `.exe`), and merged updater manifests (`latest*.yml` / `nightly*.yml`).
  6. `update_feed` — maintains the `update-feed` release (`nightly.json`) for nightly desktop auto-updates.
  7. `finalize` _(optional)_ — bumps package versions on `main` after a stable release.

### Disabling upstream-only workflows in GitHub Actions

In the fork's GitHub UI (**Actions → Workflows**), disable upstream workflows that target `pingdotgg`'s private infrastructure or Blacksmith runners:

- `ci.yml`, `release.yml`, `deploy-relay.yml`, `relay-preview*.yml`, `desktop-macos-preview*.yml`, `web-preview.yml`, `publish-aur.yml`, `pr-vouch.yml`, `issue-vouch.yml`, `pr-limits.yml`, `pr-size.yml`, `mobile-*.yml`.

Because `teams-ci.yml` and `teams-release.yml` carry `github.repository != 'pingdotgg/t3code'`, they run exclusively on the fork.

---

## 2. Fork self-update & installer references

`scripts/build-desktop-artifact.ts` reads `GITHUB_REPOSITORY` (or `T3CODE_DESKTOP_UPDATE_REPOSITORY`) when generating `electron-updater` config, and the following fork references point to `Moonsong-Labs/t3code-team` so packaged desktop apps and Linux servers never self-update back to upstream:

| File                                                                                                                                        | What it controls                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| [`packages/shared/src/cliRelease.ts`](../../packages/shared/src/cliRelease.ts)                                                              | Server/CLI self-update archive URLs and GitHub Releases API checks    |
| [`apps/web/src/components/desktopUpdate.logic.ts`](../../apps/web/src/components/desktopUpdate.logic.ts)                                    | Fallback release repository in the web update UI                      |
| [`apps/desktop/src/app/DesktopStartupRecovery.ts`](../../apps/desktop/src/app/DesktopStartupRecovery.ts)                                    | "Open releases" recovery link                                         |
| [`scripts/install.sh`](../../scripts/install.sh) & [`scripts/install.ps1`](../../scripts/install.ps1)                                       | Curl/PowerShell CLI installer repository                              |
| [`scripts/npm-launcher/t3.mjs`](../../scripts/npm-launcher/t3.mjs) & [`scripts/build-npm-launcher.ts`](../../scripts/build-npm-launcher.ts) | Only needed if publishing a scoped npm launcher (e.g. `@your-org/t3`) |

---

## 3. Secrets & Variables Reference

### Zero-secret bootstrap (works out of the box)

No external secrets are required to cut working `preview`, `nightly`, or `stable` releases with `teams-release.yml` — only the built-in `GITHUB_TOKEN`.

- **Linux** (AppImage, `.deb`, CLI archives, server self-update): works 100% with no signing certificates.
- **macOS & Windows**: installers and CLI archives build and run, with ad-hoc/unsigned binaries (macOS Gatekeeper / Windows SmartScreen warnings apply, and macOS `electron-updater` requires a signed+notarized build to auto-install updates).

### Optional Signing Secrets (for seamless desktop auto-updates & zero OS warnings)

Because `teams-release.yml` forwards `secrets: inherit` to upstream's `release-desktop.yml`, adding these secrets activates full code signing with **zero workflow edits**:

#### macOS (Apple Developer Program — $99/year)

- **`CSC_LINK`**: Base64-encoded `.p12` **Developer ID Application** certificate exported from macOS Keychain. Used by `electron-builder` and macOS `codesign` to sign the `.app`, `.dmg`, and CLI binary so macOS trusts the publisher and `electron-updater` can apply updates automatically.
- **`CSC_KEY_PASSWORD`**: Passphrase that unlocks the `.p12` file in `CSC_LINK`.
- **`APPLE_API_KEY`**, **`APPLE_API_KEY_ID`**, **`APPLE_API_ISSUER`**: App Store Connect API key (`.p8` contents, Key ID, Issuer UUID) used for **Apple Notarization** (`notarytool`) so macOS Gatekeeper lets users open the `.dmg` without "damaged / unidentified developer" warnings.
- **`MACOS_PROVISIONING_PROFILE`** _(optional)_ & repo var **`APPLE_TEAM_ID`**: Only needed if enabling Apple Passkey / Associated Domains entitlements.

#### Windows (Microsoft Azure Trusted Signing)

- **`AZURE_TENANT_ID`**, **`AZURE_CLIENT_ID`**, **`AZURE_CLIENT_SECRET`**: Microsoft Entra ID service principal credentials authenticating CI to Azure.
- **`AZURE_TRUSTED_SIGNING_ENDPOINT`**: Regional Trusted Signing endpoint URL (e.g., `https://eus.codesigning.azure.net`).
- **`AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`**: Name of your Azure Trusted Signing account.
- **`AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME`**: Certificate profile name configured in Azure Trusted Signing.
- **`AZURE_TRUSTED_SIGNING_PUBLISHER_NAME`**: Exact publisher subject name (`CN=...`) matching the signing certificate.
- Together, these sign the Windows `.exe` installer and binaries via Azure Trusted Signing so Windows SmartScreen trusts the installer and `electron-updater` can verify signatures.

### Optional Repository Variables

| Variable                      | Default         | Purpose                                                                                                                                                                      |
| ----------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ENABLE_NIGHTLY_SCHEDULE`     | unset (`false`) | Set to `true` to enable daily scheduled nightlies (`03:18 UTC`).                                                                                                             |
| `PAUSE_NIGHTLY`               | unset (`false`) | Set to `true` to temporarily pause scheduled nightlies.                                                                                                                      |
| `ENABLE_VERSION_BUMP`         | unset (`false`) | Set to `true` to let `finalize` commit stable version bumps to `main` via `GITHUB_TOKEN` (or configure `RELEASE_APP_ID` + `RELEASE_APP_PRIVATE_KEY` for protected branches). |
| `T3CODE_RELAY_URL`, `CLERK_*` | `.env.example`  | Override only if hosting your own T3 Connect relay & Clerk instance.                                                                                                         |
| `OPENAI_API_KEY` _(secret)_   | unset           | Optional AI-summarized release notes; falls back to GitHub's native generated release notes when unset.                                                                      |

---

## 4. Tagging & Upstream Merge Hygiene

1. **Never import upstream tags into your fork:**
   ```sh
   git config remote.upstream.tagOpt --no-tags
   ```
   This guarantees upstream `vX.Y.Z` tags never collide with your fork's own release tags or push your nightlies out of `releases.atom`.
2. **Track stable upstream releases only (never `upstream/main`):**
   - Upstream's `main` branch carries daily `*-nightly.*` churn. This fork merges **only published stable upstream release tags** (`vX.Y.Z`, excluding `*-nightly.*` and `*-preview.*`).
   - Always use a `--no-ff` merge commit (never rebase `main`) so `git merge-base` stays accurate across future upstream releases:
     ```sh
     VERSION="v0.1.14"
     UPSTREAM_SHA=$(git ls-remote --tags upstream "refs/tags/${VERSION}^{}" | awk '{print $1}')
     UPSTREAM_SHA=${UPSTREAM_SHA:-$(git ls-remote --tags upstream "refs/tags/${VERSION}" | awk '{print $1}')}
     git fetch --no-tags upstream "$UPSTREAM_SHA"
     git checkout -b "chore/sync-upstream-${VERSION}" origin/main
     git merge --no-ff "$UPSTREAM_SHA" -m "chore(sync): merge upstream ${VERSION} (${UPSTREAM_SHA:0:10})"
     ```
   - Update `UPSTREAM_T3CODE_VERSION` and `UPSTREAM_T3CODE_COMMIT` in [`packages/shared/src/forkVersion.ts`](../../packages/shared/src/forkVersion.ts) as part of every upstream sync PR, and keep the fork's own SemVer in `apps/{desktop,server,web}/package.json` and `packages/contracts/package.json` (do not overwrite it with upstream's version).
   - For mechanical JSON conflicts in `apps/{web,desktop}/src/i18n/translations/*.json`, merge both key sets (keeping all upstream entries + all fork entries) and verify with `vp run i18n:check`.
   - Verify with `vp run check:changed` and `vp run scenarios:team` before merging to `main`, then rebase any active feature worktrees onto the updated `main`.
3. **Fork version naming convention & cutting a release:**
   - **Clean fork SemVer for tags, manifests, and binaries:** use standard 3-part SemVer (`v0.1.0`, `v0.1.1`, `v0.2.0`, ...) for stable releases and `X.Y.Z-nightly.YYYYMMDD.N` / `X.Y.Z-preview.YYYYMMDD.N` for prereleases. Do **not** embed upstream versions in tags with `-` (SemVer/`electron-updater` treats `-...` as prerelease and skips it on the `latest` channel) or `+` (GitHub Releases rewrites `+` to `.` in asset filenames, breaking `SHA256SUMS`/`latest*.yml`, and upstream mobile's release parser rejects `+`).
   - **Upstream base tracked in one place:** [`packages/shared/src/forkVersion.ts`](../../packages/shared/src/forkVersion.ts) (`UPSTREAM_T3CODE_VERSION` + `UPSTREAM_T3CODE_COMMIT`) is the single source of truth. It is surfaced automatically across:
     - **GitHub Release titles & notes** via [`scripts/resolve-team-release-metadata.ts`](../../scripts/resolve-team-release-metadata.ts) and [`.github/workflows/teams-release.yml`](../../.github/workflows/teams-release.yml) — e.g. tag `v0.1.0` publishes **`T3 Code Team v0.1.0 (upstream v0.1.14)`** with ``#### Based on upstream T3 Code v0.1.14 (`c0eed7328d`).``, and nightlies publish **`T3 Code Team Nightly 0.1.1-nightly.YYYYMMDD.N (upstream v0.1.14, <sha>)`**.
     - **Desktop / Web UI**: Settings → About shows `0.1.0 (upstream v0.1.14)` and copies the full label.
     - **CLI (`t3 --version`)**: prints `t3 v0.1.0 (upstream v0.1.14)` in interactive terminals while keeping exact `t3 v0.1.0` on non-TTY stdout for compatibility. SSH and service installation verify Team builds separately with `t3 __ssh-helper team-version`.
   - **Test build (safe draft):** Actions → **Teams Release** → `channel=preview`, `targets=mac-and-linux` (builds Apple Silicon macOS + Linux, skipping Intel macOS and Windows; optionally `skip_tests=true` for faster turnaround). Unsigned macOS `arm64` `.dmg`/`.zip` + Linux server `t3-*-linux-*.tar.gz` archives build with zero signing secrets.
   - **Nightly:** Actions → **Teams Release** → `channel=nightly` on `main`.
   - **Stable:** Actions → **Teams Release** → `channel=stable` on `main` (recommended for the first fork release: pass `version=0.1.0`; for subsequent releases leave `version` empty to promote the latest nightly). If tagging manually instead, verify no stale upstream tag exists locally first (`git rev-parse v0.1.0` — delete it with `git tag -d v0.1.0` if it points to an upstream commit) before running `git tag v0.1.0 origin/main && git push origin v0.1.0`.
4. **Never delete the `update-feed` release** once created—nightly desktop clients read `nightly.json` from it.

Desktop update feeds, release notes and CLI upgrade links use
<https://github.com/Moonsong-Labs/t3code-team/releases>. Local desktop builds also
default to this repository when neither `T3CODE_DESKTOP_UPDATE_REPOSITORY` nor
`GITHUB_REPOSITORY` is supplied. Mock update builds retain their local feed.

## Migrating an existing Team service

Services installed with the shared `runtime/versions` cache (including v0.1.15 and v0.1.16) need a one-time reinstall. Their launchers cannot safely select a Team build by version alone. Schedule a restart when the server is idle.

As the service owner, install the new CLI from the **Moonsong-Labs/t3code-team** release and run `~/.local/bin/t3 service install` using the same T3 home and service options. If the updated desktop already downloaded that release over SSH, you can instead run `~/.t3/runtime/team-versions/<version>/t3 service install` directly. Use the numeric version without the leading `v`. Confirm that `t3 service status` reports a running service and reconnect the desktop.

The service keeps its existing data and `runtime/service-state.json` location. Leave the old cache alone. Never copy binaries or completion markers from it into `runtime/team-versions`.
