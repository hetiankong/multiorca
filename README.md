# MultiOrca

[简体中文](README.zh-CN.md) · [Build and update guide](CONTRIBUTING.md) · [Compatibility](docs/compatibility.md)

Use [Orca](https://github.com/stablyai/orca) and [Multica](https://github.com/multica-ai/multica) in the same macOS window. Keep a terminal running on the left while you read an issue on the right, or give either workspace the full window. Switching keeps both renderers alive.

![Split mode with an Orca terminal and the Multica sign-in screen](docs/split.svg)

*The preview shows the three Chromium surfaces at their measured positions in a hidden 1440 × 900 test window. It uses a disposable terminal and an empty sign-in form.*

## First run

MultiOrca is an independent, source-built preview for **Apple Silicon Macs**. You need the Xcode Command Line Tools, Node.js 22.16 or newer with npm, and Git. Allow several GB for both upstream trees and the build toolchain.

```sh
git clone https://github.com/hetiankong/multiorca.git
cd multiorca
npm run setup
npm run package
```

Open the ZIP in `dist/` and move **MultiOrca.app** to Applications. The local build uses an ad hoc signature. There is no Developer ID signature or Apple notarization. Only run software you have independently verified.

1. Complete Orca onboarding. MultiOrca keeps its own workspaces and settings.
2. Select **Multica**. By default it reads the endpoint settings from `~/.multica/desktop.json` if present, or connects to Multica Cloud. Sign in separately.
3. Select **Split** and drag the toolbar slider. Double-click the slider for a 50/50 split.

| Action | Shortcut |
| --- | --- |
| Orca | Control + Command + 1 |
| Multica | Control + Command + 2 |
| Split view | Control + Command + 3 |
| Previous / next view | Control + Command + ← / → |

MultiOrca also recognizes `multiorca://orca`, `multiorca://multica` and `multiorca://split`. To open a specific Desktop page, use a route such as `multiorca://split/issues`. The supported destinations are `issues`, `inbox`, `agents`, `projects` and `runtimes`.

### Pin Multica workspaces

In MultiOrca 0.2.0 or later, sign in with **Multica Desktop** and click the arrow next to **Multica** in the toolbar. Click the pin beside a workspace to add a tab. Click it again to unpin. Tabs keep the order you pinned them in.

![Three pinned workspaces in the toolbar with sample names](docs/workspace-tabs.png)

Click a tab to resume its last page. In split view only the Multica pane changes. Use **+N** on narrow windows to reach more workspaces. You can also select a workspace by name in the menu or press Esc to dismiss it.

Pins stay on this Mac and are separate for each server and account. They disappear at sign-out and return when you sign back in. Web mode uses the website's workspace switcher.

### Choose how Multica runs

- **Desktop** uses the upstream desktop interface, bundled CLI, native file dialogs, voice engine, issue windows, and unread notifications. The right-hand settings button lets you select endpoints and enable the optional Multica menu bar item.
- **Web** opens a configured website in a separate browser session without desktop privileges or a local daemon. Choose it under **Settings → Client**, save, and restart. Use a working Multica web deployment, not an API-only endpoint.

If another app already runs your Multica tasks, leave the new runtime stopped. MultiOrca defaults to automatic start off. To run tasks locally, sign in and use **Local runtime**. Check the correct machine and workspace before enabling agents. A local runtime can use the files and developer tools available to your account.

## Connect to self-hosted Multica

Open **MultiOrca settings** (sliders at the top right), choose **Multica Desktop**, and enter the three public endpoints of your deployment.

| Field | Example for a single reverse proxy |
| --- | --- |
| API | `https://tasks.example.org` |
| Web | `https://tasks.example.org` |
| WebSocket | `wss://tasks.example.org/ws` |

Use the API base, without an extra `/api`. If your API is on a separate host, use that host for API and WebSocket and keep Web on the sign-in site. Save, quit with **⌘Q**, reopen and sign in. Check that an issue update arrives without refreshing. The proxy must forward WebSocket upgrades at `/ws`. Use HTTPS/WSS for remote servers. HTTP/WS is supported for loopback tunnels.

The override lives in `~/Library/Application Support/MultiOrca/Multica/server.json`. **Use Desktop defaults** removes this override and reads `~/.multica/desktop.json` again. If that file is missing, Desktop uses Multica Cloud. **Multica Web** requires a working website and uses its own browser session. Changing servers does not move any server-side data.

## Upstream policy

[versions.json](versions.json) pins source commits, archive checksums and the Multica CLI checksum. The host is built from Orca, with a separately compiled Multica desktop view. Both maintain their own runtime protocols. The build preserves product branding and uses its own application ID. Neither official updater can replace the combined client.

Use **Check upstream** in the settings panel to compare installed versions with GitHub releases on demand. The check does not download installers. The command-line equivalent is `npm run upstream` with GitHub CLI. See [CONTRIBUTING.md](CONTRIBUTING.md) for upgrading one side, reproducing a build and running integration tests. See the [test matrix](docs/compatibility.md) for what has been verified and what still needs a real account or device.

## Licensing

The original integration code is [MIT](LICENSE). The build includes [Orca](third_party/Orca-LICENSE) and is built on [Multica](https://github.com/multica-ai/multica). Their respective [licenses and notices](third_party/) apply to the upstream components. Multica has additional conditions for branding, hosting and commercial embedding, and separate EE terms. This repository does not operate a hosted service or grant a license to redistribute third-party components commercially. MultiOrca is not endorsed by either upstream project.
