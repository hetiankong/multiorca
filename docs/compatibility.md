# Compatibility and verification

This build targets [Orca 1.4.309](https://github.com/stablyai/orca/releases/tag/v1.4.309), [Multica 0.15.0](https://github.com/multica-ai/multica/releases/tag/v0.15.0) and Electron 45.6.1 on Apple Silicon. Exact inputs are recorded in [versions.json](../versions.json).

| Area | Evidence | Remaining boundaries |
| --- | --- | --- |
| App switching | The hidden full client completed Orca onboarding, opened a real PTY and switched by button and shortcut through three cycles. The shell PID, PTY and Multica renderer stayed the same. | Visible macOS menu routing, real multi-display dragging and native focus across Spaces require a desktop check. |
| Split view | At 1440 × 900, the half-width Orca pane left 666 × 752 CSS pixels for a working 82 × 47 terminal. The host test exercises 28%, 62%, 72% and restore. | Third-party plugin popovers and every upstream view have not been exercised. |
| Desktop session | A loopback server exercised the official email sign-in form, workspace, issue list and detail, draft restoration after reload, WebSocket push, unread count, sign-out and local credential removal. | No production account, real email, enterprise SSO or external OAuth provider is part of this test. |
| Pinned workspaces | The loopback test pins two workspaces in the toolbar, loads their separate issue lists and restores the original issue tab and unsent draft. It reloads the toolbar and Desktop renderer and checks sign-out. The host test covers overflow at 780 px, split bounds and account separation. | Desktop only. The existing Multica window manager handles a workspace that is already open in another window. |
| Runtime | A genuine bundled Multica daemon started on a disposable profile, recovered from a forced test crash under a new PID with the same identity, and stopped explicitly. The package build also exercises Orca's native terminal host. | The mock server assigns no work. Agent invocation, permissions and billable service calls are excluded. |
| Web mode | A separate process opened a local web origin, navigated within it, blocked cross-origin in-view navigation and exposed no CLI, Node or Desktop bridge. | Web mode depends on the website and does not provide native Desktop features. |
| Native integration | Checked download bytes, directory validation, voice model listing, invalid model rejection and a synthetic voice history round trip. | No microphone capture, speech recognition accuracy, actual system dialogs, delivered push banner or menu bar interaction is implied. |
| Isolation | Verified the OS sandbox of the toolbar and guest in a separate Chromium run, rejected wrong-document IPC, forced a load error and recovered with Retry. The test harness uses temporary homes and synthetic data. | Full app tests using Seatbelt turn off nested Chromium sandboxing for those test processes only. Their restricted shell environment does not validate launchd handoff or credentials. |
| Packaging | Clean source build, ARM64 CLI and helper binaries, independent bundle identity and strict recursive ad hoc code-signature verification. Hidden packaged launches verified both CLI versions, the production single-instance PID and socket, three modes, login form, and renderer identity. | No Developer ID, notarization, Windows, Linux or Intel build. |

## Intentional differences

MultiOrca owns the app lifecycle. The Orca menu remains the host menu and the toolbar provides Multica controls. The official updaters do not install releases. Default handlers for the original apps' URL schemes are left alone. Some external deep links still open the official apps. The Multica daemon profile uses the `multiorca-` prefix, so starting it on a machine with an existing runtime can create another device entry. Automatic start defaults to off.

## Local data

Packaged Orca state lives in `~/Library/Application Support/MultiOrca/`. The toolbar stores its layout there. The optional server override lives in `Multica/server.json` beneath that directory. Without an override, Desktop reads endpoint configuration from `~/.multica/desktop.json`. Multica runtime files use `~/.multica/profiles/multiorca-<host>/` and `~/.multica/multiorca_prefs.json`. Desktop browser storage is partitioned by API origin and Web storage by website origin.

The toolbar saves ordered workspace IDs in `Multica/workspace-pins.json` under the same data directory, keyed by hashes of the API URL and user ID. It resolves names and membership from the signed-in Desktop session. If this server has saved pins, MultiOrca loads that session in the background on startup so the tabs can appear in Orca view.

When testing a new endpoint, restart the application and confirm the selected server before signing in. Never paste session credentials into a server URL. Stop any runtime you started before removing a build. Removing the app does not erase profiles.
