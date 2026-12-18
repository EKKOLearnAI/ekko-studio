# Ekko Studio

Electron desktop distribution for Ekko Studio.

## Install

Download the latest macOS, Windows, or Linux installer for your CPU
architecture from the project
[GitHub Releases](https://github.com/EKKOLearnAI/ekko-studio/releases/latest).

The desktop app bundles the Web UI runtime and launches it locally from the
native shell app.

## Studio devices

Open **Device Connections → Studio** to manage saved addresses and nearby
Studios on a private Tailscale network together. **Open in new window** keeps
your current Studio running. The local desktop header also lists online
Studios marked **Tailscale** alongside your saved devices. If a saved address
matches a private Studio, its menu entry keeps your saved name and opens
over Tailscale while the device is online.

Opening the Studio tab, selecting **Refresh**, and automatic updates check
each discovered Studio's readiness over Tailscale. **Online** means the
Studio responded and is ready. **Unreachable** means Tailscale still reports
the computer as online but Studio did not respond successfully. **Offline**
means the device is offline in Tailscale and Studio could not be reached.
The check uses the same private port as opening a window.

Select **Rename** beside a device to change its display name on this computer.
This keeps the address, sign-in and open windows intact. Names for discovered
devices follow the Tailscale node ID, including offline nodes. Renaming a
combined entry updates the saved address label and the node alias together.

For private networking, use a local desktop super administrator account on
each computer. Change any active account's factory password first. Click
**Join network** on both, sign in to the same tailnet and approve the nodes
if required. Each desktop embeds its own tsnet node, so neither computer
needs a separate Tailscale client. Tailnet policies must allow TCP port 8748
between the nodes. The Studio sign-in page is reachable on that port by
any device allowed by those policies. Only Studio nodes appear in the list.
Sign in to the other Studio in the new window using that Studio's credentials.

Select **Remote desktop** beside an online Tailscale device. Both computers
must run a compatible desktop build with private networking active. Sign in
to the remote Studio as a super administrator. Studio reuses the saved
session. A host using VNC also requires its dedicated VNC password. The host
shows the connection and a **Disconnect** button while sharing. Signing out
of Studio, stopping the private network, suspending either device or locking
the viewer ends the connection.

### Use the built-in VNC viewer

On the computer you want to control, open **Device Connections → Studio →
Remote control settings**. Set up a service for the current desktop, return
to Studio, check the service status and select **Enable VNC**. Only the host
needs this setup. Update both Studio apps before enabling it.

- **macOS** — Open **System Settings → General → Sharing**. Turn on **Screen
  Sharing**, click its info button and allow VNC viewers to control the
  screen with a dedicated password. Other devices on the local network may
  also reach this service. Use it only on a trusted network. The separate
  Screen Recording and Accessibility controls apply to Studio's own capture
  and input when VNC is off.
- **Windows x64** — Select **Install TightVNC Server offline** and confirm
  to open the bundled installer. Studio checks the file size and SHA-256
  before opening the wizard. If the bundled copy is missing or damaged,
  **Select local MSI** accepts the same official TightVNC 2.8.91 x64 installer
  after the same checks. Studio never starts this installer on launch or
  update. Enabling VNC is a separate step on the host.
  Install the server as a service
  outside the Studio directory. Set a full-control VNC password, allow only
  loopback connections on port 5900 and leave firewall exceptions disabled.
  Studio updates can interrupt the connection. The service has a separate
  lifecycle and can be removed from Windows Settings.
- **Linux** — Configure a server that shares the active desktop using RFB
  3.8 and VNC password authentication. Bind it to 127.0.0.1 on port 5900.
  Wayland support depends on the desktop environment and server.

Studio connects to the host's local service over the authenticated Tailscale
session. Service detection does not test the password. Enter the VNC password
in the viewer. Never reuse an operating system password. If the server shows
the system sign-in screen, enter the system password only there. Access to
locked desktops depends on the service and system policy. Studio must be
running and connected, including after a reboot.

If the service or authentication fails, the viewer offers a retry. Changing
the VNC setting disconnects the current session. Disabling VNC restores
Studio's built-in capture. Turn off system sharing separately if needed.

### Packaging the optional Windows x64 installer

The Windows x64 packaging hook places the original TightVNC MSI, matching
GPL source ZIP (including `wix-installer/LICENSE.txt`) and notice together
in `resources/tightvnc`. Other platforms and Windows ARM64 skip this step.
Only the build host fetches the files from [TightVNC](https://www.tightvnc.com/download/).
For offline builds, set `STUDIO_TIGHTVNC_DIR` to a directory containing
both original files named in `src/main/tightvnc.json`. The build fails if
either file is missing or differs from its pinned length or SHA-256.

### Locked Windows hosts with VNC off

Update both desktops. You can connect while Windows is locked or keep a
connection open when it locks. Studio blanks the viewer, stops ordinary capture
and input, and continues checking authorization. Unlocking the PC locally
resumes sharing after a fresh authorization check. The **Disconnect** button
remains available after unlock. Older viewers disconnect on lock.

For unattended sign-in, select **Sign in to Windows** on the locked screen.
The host must already have Windows Remote Desktop enabled on TCP 3389 with
Network Level Authentication (recommended) or mandatory TLS. Windows Home
cannot host Remote Desktop. The viewer needs Windows App on macOS, Remote
Desktop Connection on Windows or FreeRDP (xfreerdp) on Linux. Windows verifies
the account and controls its privileges. Verify the remote PC's certificate
before entering credentials, especially if the client shows a name mismatch
for the temporary loopback address. Studio never asks for a Windows password.

Keep the Studio window open during native sign-in and use the native
client for the rest of that connection. The client connects to a temporary
single-use loopback listener. The existing authenticated Tailscale channel
carries the connection to the Windows Remote Desktop service on that host.
Studio does not change Windows policy or firewall settings. Closing the
Studio connection also closes the native transport. A disconnected Windows
session may remain signed in according to Windows policy.

Studio and its network node must still be running. After a reboot or Windows
sign-out, this feature is unavailable until Studio starts and reconnects.

The desktop client remembers the remote Studio session for each local user
and pair of node IDs. It stores the session encrypted with the operating
system's credential service when available, otherwise only in memory. It
never saves the password. Signing out of the remote window or using **Forget
login** removes this computer's saved session. Expiry requires a new login.

With VNC off, Studio streams one display at up to 1280 × 720 and 15 fps.
Locking a non-Windows host ends sharing on systems that report lock events.
Windows, macOS and Linux X11 can receive keyboard and pointer input when
system permissions allow it. On macOS, grant Studio Screen Recording for
viewing and Accessibility for input. Wayland uses the system screen picker
where available and supports viewing only. A desktop session is required.
Studio screen sharing uses the active desktop. Windows manages native RDP sessions separately.

Control connections use the host routing table, including VPN and TUN routes.
On each start, Studio also checks the system HTTP and HTTPS proxy rules for
the Tailscale control server. Only the first HTTP(S) proxy for that request
is used. Peer traffic and relays still use tsnet. If initial connection takes
more than 30 seconds, check the network and select **Retry**. Time spent
signing in or awaiting administrator approval does not count toward this limit.

After a successful connection, Studio remembers which local administrator
enabled sharing. Quitting closes the private windows and stops sharing.
On the next launch, including after an update, Studio reconnects in the
background when that administrator is signed in and the password checks pass.
If Tailscale needs a new sign-in, use **Sign in to Tailscale** in the Studio tab.

**Disconnect** stops sharing and turns off automatic reconnection. If a
connection fails, use **Cancel automatic reconnection** to stay offline.
Both keep saved addresses and the node identity under `$HERMES_WEB_UI_HOME/tsnet`.
Earlier versions kept the identity even after a manual disconnect, so join
once after upgrading from those versions to enable automatic reconnection.

Desktop development and packaging require Go 1.27.4 or newer. Run
`npm run build:network` from this directory to compile the local helper alone.
`npm run dev` builds it automatically and electron-builder builds it per
target before signing. Run `go test ./...` from `tsnet` to test two real nodes
against a local test control server without a Tailscale account.

## Remote server mode

The primary desktop normally runs the bundled Studio server locally. Each
remote instance connects to a running deployment such as the
[Docker Compose setup](../../docs/docker.md) and skips local server startup.

In **Device Connections → Studio**, choose **Add manually** and enter a name
and the HTTP or HTTPS address of a running Studio server. Select **Open in new
window** for each device you want to use. The desktop checks each connection
independently. If the device already has a window, it comes to the front.
Remote window titles include the device name. The original window and its
work stay open, even if a connection fails.

From a remote instance, use the local Studio row, the tray's **Open local
Studio** action or the connection failure page to open the local Studio.
Delete a saved address from a different device's window. Removing a saved
connection leaves the server and its data intact.

The existing configuration sources remain supported (the environment variable
wins on launch):

1. `EKKO_STUDIO_DESKTOP_SERVER_URL` — one-off or automated launches:

   ```sh
   EKKO_STUDIO_DESKTOP_SERVER_URL=http://192.168.1.20:6060 npm run dev
   ```

2. A persisted settings file at `$HERMES_WEB_UI_HOME/desktop-remote-server.json`
   (default `~/.hermes-web-ui/desktop-remote-server.json`):

   ```json
   { "serverUrl": "https://studio.example.com" }
   ```

The URL must use `http://` or `https://` at the root of a domain or port;
query strings and hashes are dropped. Subpath deployments such as
`https://example.com/studio` are rejected because API, Socket.IO and asset URLs
currently target the origin root. Use a dedicated hostname or port for each
Studio deployment. On startup the app polls `<serverUrl>/health/ready` for up to 30
seconds (override with `EKKO_STUDIO_DESKTOP_REMOTE_READY_TIMEOUT_MS`) before
loading the remote Web UI. This route must return Studio's `{ "status": "ready" }`
JSON without an authentication or canonical-URL redirect; configure the final
server address directly. The device manager extends this same file with a
`devices` list and keeps `serverUrl` as the selected server (or `null` for local
mode). Existing single-URL settings and the active environment URL appear in
the device list automatically. Opening a window leaves the startup address
and environment override unchanged.

A desktop-owned device button stays in the main window's upper-right corner on
macOS, and immediately before the window controls on Windows/Linux, with 8px
spacing. It opens a desktop-owned themed menu and a local management window for
adding, deleting and opening saved connections. These views are shipped with Desktop and remain usable
when an older remote UI lacks device management, the server is offline, or the
remote renderer crashes. The desktop reserves header space in older pages too.
The toolbar, manager and confirmation windows use isolated local documents and a restricted preload;
remote pages, unrelated windows and child frames cannot invoke their IPC.

The button remains hidden during the normal startup splash
and appears after the Studio header is ready; the local recovery page also keeps
it available. Its hit region is explicitly excluded from window dragging in both
the main page and the isolated view. The button, menu and manager read an allowlist
of resolved Studio appearance tokens in an isolated world, including regional
colors/alpha/radius/filter/border/shadow and global text/accent/font settings.
They retain the last appearance if the remote page stops responding. Wallpaper
resources and remote scripts are never loaded into the desktop-owned UI; a
separate management window cannot sample the main window's wallpaper backdrop.

The desktop device UI follows the language selected in Studio (the main page's
`html.lang`) across all twelve supported locales. Open menus, window titles,
forms, existing errors and connection status update live; Arabic uses RTL layout
with left-to-right server addresses. Before Studio provides a supported language,
the desktop uses the OS locale, falling back to English. If the remote page goes
offline or crashes, the desktop keeps the last language for that running window.

The local device is consistently named `localhost` in all languages; only the
display name changes, and local mode still uses a null remote server URL.
The header button is 120px wide and its menu is 224px; long names truncate with
full-name/address tooltips. The manager uses device cards and a collapsible add
form. Choose a device in the menu to open it directly. While one device
is connecting you can open others or retry failed connections. A compact
desktop-owned confirmation window protects deletion. Only that window with
its current operation token can confirm or cancel deletion.

Each remote server has its own persistent Electron session and embedded-browser
profile directory under `desktop-remote-devices/<address-hash>/` in the Web UI
home. The hash includes the normalized full server address, including scheme,
port and base path. Cookies, login tokens, localStorage, IndexedDB, service
workers, theme caches and embedded-browser tabs/site logins therefore stay with
their device, including servers that share a hostname or origin. Main, chat and
pet windows share only the current device's session. Reopening a device reuses that
device's saved login and preferences.

Existing local storage and local browser profiles keep their original locations.
Remote logins from older versions that used the default session are not copied
into the new device sessions: sign in once on each remote device after upgrading.
Deleting a connection preserves its cached login and browser profile for reuse
if the same address is added again. Desktop settings such as screenshot
shortcuts and application updates remain shared on this computer.

The legacy storage regression suite has been removed. When adding new device
storage behavior, add focused tests and inspect isolation of cookies, caches,
login storage and embedded-browser profiles with temporary device state.

Log in with the deployment's own accounts. The desktop shared token is never
injected into a remote page, and the tray's "Reset Login" action is disabled
because it only manages the local server.

Behavior differences in remote mode:

- Chat, coding agents, files, and workflows execute on the server; local
  Runtime downloads and managed command shims are skipped.
- Runtime restarts target the connected server. Local Runtime directory picking
  and legacy Windows data migration prompts are unavailable in remote mode.
  The native bridge also withholds local service restart and Runtime directory
  APIs from older remote pages. Update the remote Web UI to use the corrected
  server restart flow. Desktop updates still restart the desktop app.
- Server-side password policies apply unchanged; the desktop patch that hides
  the "change the default password" prompt is local-mode only.
- Desktop integrations (embedded browser, screenshots, update controls) remain
  available to pages loaded from the remote origin. Only connect to servers
  you control.
- The embedded browser and screenshot capture run on this computer. The browser
  Agent broker is a local loopback service; a remote Agent cannot control the
  client's embedded browser without an additional bridge. File uploads transfer
  client files to the server before server-side tools use them.
- Browser microphone capture needs a secure context. Use HTTPS for remote hosts
  other than loopback addresses, including deployments on a local network.
- The server has no built-in TLS, so put public deployments behind an HTTPS
  reverse proxy; login tokens are bearer credentials sent on every request.

### Release asset names

Installers use `Ekko.Studio-${version}-${arch}.${ext}`. Publish the new
artifacts before deploying the website download page with the matching names.

Keep the application ID, signing identity, update feeds, and Linux package
identity stable. Update manifests reference the actual artifact filenames.
Validate an upgrade from the previous signed release on macOS and Windows
before rollout.

For isolated A → B testing without a production Release, use the
[desktop update testing guide](UPDATE-TESTING.md) and the **Desktop Update Test Build**
workflow. Test packages use a fixed HTTPS test feed and never fall back to production.

## Command shims

After the packaged desktop app starts, it installs managed command shims:

| Command | Description |
| --- | --- |
| `ekko-studio` | Open the Ekko Studio desktop app |
| `ekko-studio cli ...` | Run the bundled Hermes Agent CLI |
| `ekko-studio web ...` | Run the bundled `hermes-web-ui` command |
| `ekko-studio -h` | Show wrapper help |
| `ekko-studio-mcp` | Run the managed Web UI MCP bridge |

The desktop command is `ekko-studio`; the previous managed `hermes-studio`
command is removed when the new shim is installed. No compatibility alias is created.

Use `ekko-studio cli -h` for Hermes Agent CLI help and
`ekko-studio web -h` for Web UI CLI help.

## Data directories

On Windows, the first packaged launch after the rename updates the existing
Studio startup entry from `Hermes Studio.exe` to `Ekko Studio.exe` in the same
installation directory. Its Task Manager enabled/disabled state is preserved.
No entry is created if startup was never enabled; custom entries and machine-wide
entries are left alone. The migration is safe to retry on later launches.

Hermes Agent data is stored in `~/.hermes` on Windows, macOS, and Linux.

The desktop wrapper's own Web UI state is stored separately in
`~/.hermes-web-ui` unless `HERMES_WEB_UI_HOME` is set.

## Desktop and tray icons

Regenerate the rounded Windows desktop icon and macOS, Windows, and Linux tray
icons from `build/icon.png` by running this command from the repository root:

```sh
node packages/desktop/scripts/generate-rounded-icons.mjs
```

The script preserves the original artwork and applies a transparent rounded-square
mask at each output size (16% corner radius for Windows, 26% for macOS/Linux trays).
It writes `iconWindows.png`, the multi-resolution
`icon.ico`, and the platform tray PNGs. Linux uses a separate `trayLinux.png` asset.

## China mirror environment

These mirrors are optional and are not required in CI:

```sh
export NPM_CONFIG_REGISTRY=https://registry.npmmirror.com
export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
export ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/
```

If GitHub release downloads are slow, `fetch-python.mjs` can also use a compatible
python-build-standalone release mirror:

```sh
export PBS_BASE_URL=https://github.com/astral-sh/python-build-standalone/releases/download
```

For new device features, add focused tests and verify that concurrent local and
remote windows keep their state isolated. See `../../tests/README.md`.
