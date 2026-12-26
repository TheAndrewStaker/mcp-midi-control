# Release Runbook

End-to-end checklist for cutting a release. Walk it top to bottom. Each step
names what "done" looks like and what has gone wrong before.

The release model (see `CLAUDE.md`, "Versioning and releases"): every PR is one
squashed commit on `main`; each version is one release commit carrying the
version bump and its `CHANGELOG.md` entry, plus an annotated `v<x.y.z>` tag, the
GitHub release, the `fractal-midi` npm publish at the same version, and the
`stable` branch moved to it.

> **How a release flows (since 0.10.3).** Feature PRs squash-merge into
> `main` as usual. The assistant prepares a release PR into `main` with the
> bump, the changelog and the gate results. The maintainer presses
> **Squash and merge**. `.github/workflows/release-on-merge.yml` then tags,
> releases, publishes to npm and moves `stable`. Nobody pushes `main`, a tag
> or `stable` by hand, and nobody runs `npm publish`.

---

## 0. Scope

- [ ] Decide the version. Patch = fixes only; minor = a new tool, capability
      or device. Read `git log <last release commit>..HEAD` against the
      `[Unreleased]` CHANGELOG entry so nothing shipped is missing from it and
      nothing in it is overstated.
- [ ] Every device whose behaviour changed has its asks and status updated on
      `docs/contributing/devices/<id>.md` (preflight checks the tier and
      transport, not the prose).

## 1. Gates that need no device

`npm run release-gate` chains everything below plus the hardware gates; run
the parts separately so a hardware absence does not hide a software failure.

| Command | Notes |
|---|---|
| `npm run preflight` | Build, typecheck, every test, the size and docs gates. Also rebuilds `dist/`, which Claude Desktop runs |
| `npx tsx scripts/primitives-verify.ts --strict` | Strict corpus check |
| `npx tsx scripts/verify-re-ledger.ts --strict` | Fails on research items older than 60 days unless re-mined or marked `(deferred: YYYY-MM-DD reason)` with a real reason |
| `npm run test:release-extras` | Verify chain, lineage resources, coverage audit |
| `npm run build:installer` then `npm run verify-release-zip` | **Not in preflight, but the tag workflow runs it.** Extracts the ZIP into a clean temp dir, boots the bundled node, `describe_device` on every device, and a mock Axe-Fx II apply / read / export / translate. It has caught a release-breaking failure two releases running; never tag without it |
| `npm run build:mcpb` then `npm run verify-mcpb-bundle` | The Claude Desktop extension (win32-x64 only today) |

A push to a `release/**` branch also runs `.github/workflows/release-bundle.yml`,
which builds and verifies the ZIP on a clean Windows runner before any tag
exists.

## 2. Hardware pass

Run with the devices whose behaviour changed. Each harness skips absent
devices.

**Free the ports first.** The harnesses start their own server, so nothing
else may be using the devices:

- Fully quit Claude Desktop (from the tray; closing the window leaves its
  server running). Close AM4-Edit, Axe-Edit and the other vendor editors.
- A Claude Code session in this folder may stay connected **if it makes no
  device tool call** during the run: the server opens a port only on a device
  call. The Axe-Fx II is the exception: once any call touches it, that server
  keeps its port for the rest of its life, so restart that session's server
  first (`/mcp` > reconnect) and leave it untouched.
- Do **not** use `/mcp` > disable to free the ports. It is saved per folder,
  and the agent sweep's own `claude -p` children then start with the server
  disabled; the sweep's preflight refuses with "MCP disabled".

| Command | What it does |
|---|---|
| `npm run launch-verify` | Reads plus self-restoring writes on every connected device. No saves |
| `npm run live-regression` | Reads, identity writes and refused writes |
| `npm run agent-sweep:<device>:real` | A real agent drives the device through its regression cases; working-buffer edits only. Costs model usage |

Then exercise each new behaviour once through the real MCP tools in a session
(the shipped path), against the front panel. Use scratch locations only, and
never save over a preset that is not yours to replace.

## 3. Release prep (on a release branch off `main`)

- [ ] `npm run release:bump -- x.y.z` moves the root, every workspace
      `package.json` (including `packages/fractal-midi`) and the lock file to
      the release version. Only entries at the current version move.
- [ ] Add `## [x.y.z] - YYYY-MM-DD` to `CHANGELOG.md`, above the previous
      release. The release notes are copied from this section, matching the
      heading exactly; `release:bump` and the workflow both refuse without it.
- [ ] `npm run preflight` again after the bump, and the section 1 gates that
      are not in preflight (strict primitives, strict RE ledger,
      `test:release-extras`, `build:mcpb` + `verify-mcpb-bundle`). The
      workflow only re-runs preflight and the ZIP check.
- [ ] Push the branch as `release/x.y.z`: `release-bundle.yml` builds and
      verifies the Windows ZIP on a clean runner before anything is tagged.

## 4. The release PR

- [ ] Open the PR `release/x.y.z` -> `main` (only the bump and the changelog;
      the work itself is already on `main`), titled **`x.y.z: <summary>`**.
      The squash commit's subject comes from this title. The workflow decides
      "release" from the version (a `package.json` version with no tag yet),
      and warns when the title does not match it.
- [ ] PR body: what ships, the gates run and their results, what was NOT run
      (hardware not connected), and known issues.
- [ ] The repo's squash setting must be "Pull request title and description"
      (Settings > General > Pull Requests). With the default, a PR holding a
      single commit takes that commit's message as the subject instead.

## 5. Merge (maintainer) and what happens next

The maintainer presses **Squash and merge**. That puts the release commit on
`main`, and `release-on-merge.yml` runs:

1. **check**: does the `package.json` version `x.y.z` lack a tag (a new
   release) or carry one on this same commit (a re-run); does `CHANGELOG.md`
   have the entry; is `fractal-midi` at the same version. Any other push to
   `main` does nothing.
2. **release** (`release.yml` on that commit, Windows): preflight, the ZIP
   build and its hermetic check, **then** the annotated tag `vx.y.z` (as
   github-actions[bot]), then the GitHub release with both ZIPs, the SHA256
   and the changelog section. A failure before the tag leaves no tag.
3. **npm**: publishes `packages/fractal-midi` through npm trusted publishing
   (no token, provenance attached). Skips when the version is already on npm.
4. **stable**: fast-forwards the `stable` branch to the newest release tag.
   Mac installs clone `stable` (`docs/INSTALL-MAC.md`), so they never get
   unreleased work from `main`.

About 15 to 20 minutes in all. Watch it on the Actions tab.

**One-time setup** (done once, not per release): on npmjs.com, fractal-midi >
Settings > Trusted Publisher > GitHub Actions: `TheAndrewStaker` /
`mcp-midi-control` / `release-on-merge.yml`. npm accepts it only because
`packages/fractal-midi/package.json` `repository.url` names this repo; keep
it that way.

**When something fails**

- Fix the cause on main through a normal PR only if code is wrong; for a
  flaky runner, use **Re-run failed jobs**. Re-runs are safe: a tag that
  already exists on the same commit is reused, an existing GitHub release
  gets its assets replaced, and a version already on npm is skipped.
- **Run workflow** on the `release-on-merge` Actions page retries the version
  in `package.json` at the tip of `main`.
- npm by hand, if trusted publishing fails: in a worktree at the tag,
  `npm ci`, `npm run build -w fractal-midi`, `npm login`, then
  `npm publish` in `packages/fractal-midi` (on Windows PowerShell use
  `npm.cmd`).
- A tag pushed by hand still runs `release.yml` on its own.

## 6. After the release

- [ ] Confirm the release page, the download, and `npm view fractal-midi
      version`.
- [ ] Follow up on the GitHub issues the release closes (owner-approved text).
- [ ] Watch for install reports in the first days.

**Clean-machine smoke test.** When the installer, `setup.cmd`, the bundled
Node version or the config merge changed in this release, also test the ZIP
on a Windows 11 machine with no Node or developer tools: extract (to a path
with spaces too), run `setup.cmd`, check the `mcp-midi-control` entry in
`claude_desktop_config.json`, relaunch Claude Desktop, list the MIDI ports,
build one tone, then run `uninstall.cmd` and confirm only our entry is
removed. If it fails, withdraw per Rollback below.

**Rollback.** Never force-push `main` or `stable`, or move a tag. Ship a fix as the next
patch. A broken npm version gets `npm deprecate fractal-midi@x.y.z "<why>"`,
never `npm unpublish`.
