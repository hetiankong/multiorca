# Working on MultiOrca

The source of truth is the integration code in this repository. Treat `.build/` as disposable. Editing an extracted upstream tree will not survive the next integration pass.

## Build

Use an Apple Silicon Mac with the Command Line Tools, Git and Node.js 22.16+ with npm. People upgrading pins also need GitHub CLI. Run from the root.

| Command | Effect |
| --- | --- |
| `npm run setup` | Checks source archive digests, stages tools under `.tools/`, and installs locked upstream dependencies. |
| `npm run prepare:sources` | Restores each edited file from the pinned archive and checks each integration anchor. |
| `npm run build` | Compiles both desktop applications, platform helpers, remote assets, CLI, and browser/mobile resources. |
| `npm start` | Runs the developer application with a separate developer profile. |
| `npm run package` | Rebuilds and packages a local ARM64 ZIP and verifies its nested signatures. |
| `npm test` | Runs platform-independent policy and patch tests. |
| `npm run test:integration` | Runs the Chromium, account, daemon and full client checks on macOS after a build. |

After packaging, use `node test/packaged.mjs` to inspect bundle metadata, native architecture, signatures, archive integrity, and the CLI launch path. Run `npm run test:packaged` to check the real production lock, CLI versions and hidden startup. Set `MULTIORCA_TEST_APP` to an extracted .app to verify a ZIP round trip. When comparing against another checkout, set `MULTIORCA_TEST_SOURCE` as well.

The macOS package lives under `.build/orca/dist/mac-arm64/`. The redistributable file format is ZIP. Check upstream terms before redistributing any build. The developer profile differs from the packaged profile. The default Multica server choice comes from the same Desktop endpoint file.

## Upgrading

1. Start from a clean branch and run `npm run upstream`. It compares the latest stable tags and commit IDs against the lock. A retagged release is an error.
2. Run `npm run upstream -- --write` to stage changed pins. For a single project, run `npm run upstream -- orca --write` or `npm run upstream -- multica --write`. Review the upstream changelog, release assets, package managers and licenses, including EE and NOTICE files. Refresh `third_party/` when necessary.
3. Use a clean checkout or move the previous generated `.build/orca` or `.build/multica` directory aside. Run setup and package. A missing or ambiguous edit anchor must be reviewed in the upstream diff. Keep security checks and the original profile boundaries intact.
4. Run unit and integration tests. Check both dark and light appearances, background terminals, smaller split widths, login, runtime ownership, voice, file dialogs and active-session quit behavior. Use test accounts and disposable data. Do not include real terminal history, emails, endpoints or tokens in issues and screenshots.
5. Review the new package on an isolated Mac before replacing a working build. Retain the prior version and profile backup until the upgrade is verified. A source rollback cannot reverse a data migration.

## Boundaries

- `scripts/orca.mjs` adds the host entry point and responsive layout hook, isolates application identity and CLI defaults, and excludes independent app replacement.
- `scripts/multica.mjs` uses the official renderer and native modules. It removes duplicate application startup, update and menu ownership. `integration/desktop/` scopes IPC handlers to each known web contents and its trusted main frame.
- `integration/host/` owns layout, toolbar, application settings and separate Desktop/Web partitions. Remote Web content has no desktop preload. Do not expose arbitrary Electron APIs to either toolbar or remote content.
- Only use the pinned Multica CLI. Do not install a global CLI, reuse another app's daemon profile or synchronize credentials between applications.
- Test scripts use short-lived homes and local fixtures. The full-shell and daemon tests use a macOS Seatbelt boundary. The separate host test checks Chromium's own sandbox without that wrapper. Test output stays under `.cache/`.
