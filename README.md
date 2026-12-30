# Kilo Remote

[![Version](https://img.shields.io/badge/version-0.2.0-blue)](https://github.com/bezrukov-yuriy/kilo-remote/blob/master/release/kilo-remote-0.2.0.vsix?raw=true)
[![VS Code](https://img.shields.io/badge/VS%20Code-%E2%89%A51.105-0098D7?logo=visualstudiocode&logoColor=white)](https://code.visualstudio.com/)
[![Kilo Code](https://img.shields.io/badge/Kilo%20Code-tested%20on%207.11.3-FF005D)](https://github.com/Kilo-Org/kilo-code)
[![Platform](https://img.shields.io/badge/platform-Linux%20%C2%B7%20WSL%20%C2%B7%20Remote-4C1)](#-network-access)
[![Runtime dependencies](https://img.shields.io/badge/runtime%20dependencies-0-brightgreen)](#-cli-alternative-to-the-extension)

**A self-hosted web UI for [Kilo Code](https://github.com/Kilo-Org/kilo-code) sessions — one port, any browser.**

Kilo Remote runs a small web server next to VS Code and exposes your Kilo Code sessions on a **single port** (default `4180`). The server discovers the `kilo serve` API that the Kilo Code extension starts inside every VS Code window and serves a web app — together with a JSON API and a live event stream (SSE). Open that port in **any browser**: on the same computer, on a phone, tablet or another PC in the local network, or from another machine through an SSH tunnel.

```text
┌──────────────────────── VS Code ────────────────────────┐
│  Window A (project-1)          Window B (project-2)      │
│  Kilo Code                     Kilo Code                 │
│   └─ kilo serve :<port-a>       └─ kilo serve :<port-b>  │
└──────────┬──────────────────────────────┬───────────────┘
           │ loopback HTTP + SSE, Basic auth (KILO_SERVER_PASSWORD)
           │ discovered through /proc
┌──────────▼──────────────────────────────▼───────────────┐
│ Kilo Remote — VS Code extension or `npm start`          │
│ web app + /api/* + /api/events (SSE)         port 4180  │
└──────────┬──────────────────────────────────────────────┘
           │ HTTP, PIN → cookie
   ┌───────┼─────────────┬───────────────┬───────────────┐
   ▼       ▼             ▼               ▼               ▼
 desktop  phone        tablet        another PC    SSH tunnel
 browser  (LAN)        (LAN)         (LAN)         (anywhere)
```

Kilo Remote patches nothing in VS Code or Kilo Code: it is a second client of the same API that the extension's own webview uses.

## 🧩 VS Code extension

> 📥 **[Download kilo-remote-0.2.0.vsix](https://github.com/bezrukov-yuriy/kilo-remote/blob/master/release/kilo-remote-0.2.0.vsix?raw=true)** — the ready-to-install build from the [`release/`](release/) folder of this repository. It is self-contained: no runtime dependencies, no terminal and no Node.js setup on your side.

The extension is the main form of Kilo Remote: install it once, and the web server starts together with VS Code. A notification shows the PIN and the URL; the status bar item `$(radio-tower) Kilo Remote :4180` opens the **Kilo Remote** panel with everything you need to connect a browser.

| Step | Action |
|------|--------|
| 1️⃣ Install | In VS Code: **Extensions** view → `⋯` → **Install from VSIX…** → pick the downloaded file. Or once from any terminal: `code --install-extension kilo-remote-0.2.0.vsix` |
| 2️⃣ Run | Nothing to do — the server starts automatically (`kilo-remote.autoStart` is on by default) and the startup notification shows the PIN and the URL |
| 3️⃣ Open | **Kilo Remote: Open in Browser** for `http://localhost:4180`, or **Kilo Remote: Copy Access URL** (`http://<IP>:4180`) for another device in the same network |
| 4️⃣ Sign in | Enter the 6-digit PIN from the panel once per browser; the browser stays signed in for 30 days |

The VSIX file can simply be passed on to other people. **Requirements:** VS Code ≥ 1.105 (same as Kilo Code itself) and Linux or WSL — the extension runs on the same side as Kilo Code (`extensionKind: workspace`), so in a Remote window (SSH, WSL, containers) it is installed on the remote side automatically.

**Building the VSIX yourself:** `npm ci && npm run vsix` produces `release/kilo-remote-<version>.vsix` (esbuild bundles all TypeScript into `dist/extension.js`, `vsce` packs it together with `public/`, the extension icon `images/icon.png` and the font license in `licenses/`). Project dependencies are devDependencies only — for the build, the type check and packaging.

## ✨ Features

| | |
|---|---|
| 📋 | **Session list across all VS Code windows** with live statuses: `busy` — the agent is working, `waiting` — it needs a permission or an answer, `idle` — it is waiting for a prompt. The state is the colored rail on the row; sessions that need you come first, and the line under the project name says how many need a reply |
| 💬 | **Conversation view** with tool calls and reasoning as collapsible rows, code blocks with a language and a Copy button; `Enter` sends a prompt (`Shift+Enter` is a newline), a "Latest" button returns to the end of a long conversation |
| ✍️ | **New session** with a title and a first prompt; send prompts to running sessions; stop a running turn |
| 🔐 | **Permission requests and agent questions** — Allow, Always allow or Reject; answer the agent's questions right from the browser. While a request is waiting and its card is out of view, a bar under the header leads back to it |
| 🔔 | **Notifications** when an agent finishes or needs your input — across all windows at once |
| 📱 | **Installable app (PWA)** — installed from the browser onto a desktop, phone or tablet: its own window and a home-screen icon; the app opens even while the bridge is down |
| 🪟 | **Multiple windows** — sessions are grouped by project; windows appear and disappear on the fly |
| 🔑 | **PIN protection** — a new 6-digit PIN on every start; the Kilo password never leaves the machine |
| ⚡ | **Zero runtime dependencies**, a single port for the web app, the API and the event stream |

## 🔌 Ways to open it

| From where | Address | Notes |
|------------|---------|-------|
| 💻 Same computer | `http://localhost:4180` | command **Kilo Remote: Open in Browser** |
| 📱 Phone, tablet or another PC in the local network | `http://<IP>:4180` | command **Kilo Remote: Copy Access URL**; use the IP or host name, not `localhost` |
| 🔗 Another computer over SSH | `ssh -N -L 4180:localhost:4180 user@host`, then `http://localhost:4180` | encrypted in transit; works even with `kilo-remote.host: 127.0.0.1` |
| 🌐 Public internet | — | ⚠️ not recommended: there is no TLS, so the PIN and cookies travel in plain text |
| 📱 As an installed app | `http://localhost:4180` (this computer or an SSH tunnel) | a secure context is required — `localhost`/`127.0.0.1` or HTTPS; on `http://<IP>:4180` the browser does not offer it: [Install as an app](#install-as-an-app) |

Details and firewall notes: [Network access](#-network-access).

## 📑 Table of contents

- [What you can do](#-features)
- [VS Code extension](#-vs-code-extension)
  - [Commands](#-commands) · [Settings](#-settings-kilo-remote) · [Several VS Code windows](#-several-vs-code-windows)
- [CLI (alternative to the extension)](#-cli-alternative-to-the-extension)
- [How it works](#-how-it-works)
- [Network access](#-network-access)
- [Bridge API](#bridge-api)
- [systemd unit (CLI only)](#-systemd-unit-optional-cli-only) · [Security](#-security) · [Verification](#-verification) · [Limitations](#-limitations) · [Project structure](#-project-structure) · [Third-party licenses](#-third-party-licenses)

## 🧰 Commands

Command palette, prefix **Kilo Remote:**

| Command | What it does |
|---------|--------------|
| Start Server | Start the bridge in this window and open the panel |
| Stop Server | Stop the bridge; other windows will not take it over automatically |
| Restart Server (New PIN) | Stop and start — the PIN is new, signed-in devices stay signed in |
| Show PIN and Access URLs | Open the panel |
| Copy Access URL | If there are several LAN addresses — pick one; copies `http://<IP>:<port>` |
| Open in Browser | Open `http://localhost:<port>` in this computer's browser |
| Sign Out All Devices | Same as `npm start -- --reset`; works without the server (asks for confirmation) |
| Probe Live Kilo Server | Same as `npm run probe`: response shapes and event types go to the "Kilo Remote" log |
| Show Log | OutputChannel "Kilo Remote": startup, addresses, instances, errors (the PIN is never logged) |

## 🔧 Settings `kilo-remote.*`

| Setting | Default | Meaning |
|---------|---------|---------|
| `port` | `4180` | Port of the bridge's HTTP server |
| `host` | `0.0.0.0` | Bind address: `0.0.0.0` — reachable from the local network, `127.0.0.1` — this computer only (e.g. behind an SSH tunnel) |
| `autoStart` | `true` | Start the server with VS Code and take it over when the owner window closes |
| `notifyOnStart` | `true` | Notification with the PIN and URL on automatic start |
| `probeSeconds` | `10` | How many seconds the probe listens for events |

Changing `port`/`host` restarts the server on the fly.

## 🪟 Several VS Code windows

The extension is loaded in every window, but there is one server per computer: the window that first takes the port owns it; the others show `$(warning) Kilo Remote :4180` ("port busy" — the PIN and URLs are in the owner window's panel or in the `npm start` terminal). With `autoStart` such windows check the port every 10 seconds and, once the owner is gone (the window was closed or reloaded), start the server themselves — the PIN appears in a notification. An explicit stop with the command is recorded in `~/.config/kilo-remote/stopped.json` (stop time): for one minute other windows do not start the server on their own. The same applies to the CLI: while the extension is running, `npm start` reports that the port is busy — only one of them runs.

## 💻 CLI (alternative to the extension)

The same bridge started from a terminal — for headless setups, systemd or development:

```bash
npm start                    # run the bridge; the PIN is printed to the terminal
npm start -- --reset         # delete all device session tokens (sign out every browser)
npm start -- --port 4190     # another port (or the PORT environment variable)
npm start -- --host 0.0.0.0  # bind address (or HOST)
npm run probe                # read-only probe of the live server (10 s of events)
npm run probe -- 3           # listen to events for 3 seconds
npm test                     # unit tests
npm run typecheck            # tsc --noEmit (strict, noUncheckedIndexedAccess)
npm run build && npm run smoke   # build dist/extension.js and check the bundle under Node with a vscode mock
npm run vsix                 # build and package release/kilo-remote-<version>.vsix
```

The CLI needs Node ≥ 24: TypeScript is stripped on the fly (`node src/main.ts`), zero runtime dependencies. Type checking and building the extension require `npm ci` (devDependencies: `typescript` ≥ 5.8 with `@types/node`, `@types/vscode`, `esbuild`, `@vscode/vsce`).

## 🔍 How it works

### Instance discovery

The bridge scans `/proc`: processes `…/bin/kilo serve --port 0` are selected by `cmdline` and `exe`. The `KILO_SERVER_PASSWORD` password is read from `environ`, the workspace directory from `cwd`, and the port by matching socket inodes (`fd/*`) against the LISTEN rows in `/proc/net/tcp{,6}`. Liveness is checked with `GET /global/health`. Rescans happen on list requests, every 5 seconds, and on an SSE disconnect. The Kilo password never leaves the bridge.

### Several VS Code windows

Each VS Code window starts its own `kilo serve` with its own directory — the bridge finds all of them; in the session list, sessions are grouped by the window's directory (project name and path), and notifications arrive from all windows at once, even while you are reading a conversation in another project. A new window appears in the list on the fly, a closed one disappears (`bridge.removed`).

The session database is shared by all servers, and `directory` in a request only filters it — but live statuses, events and permission requests are known only to the window's "own" server, which is why the bridge always talks to the server of the matching directory. Limitation: two windows with the **same** directory are not distinguished — the first server found is used, and the statuses of the second window are not visible.

### Notifications

When an agent turn finishes (`busy → idle`) or the agent asks for a permission / asks a question (`→ waiting`), the page shows a message: `Session "…" finished (project)` or `Session "…" is waiting for a reply (project)`. Statuses are compared with the previous load, so a completion is noticed after returning from another session and after the browser was in the background (iOS pages do not run code in the background — the comparison happens on return).

- **On the page** — a toast at the bottom of the screen and a message for screen readers; works always, over plain HTTP too. While the tab is open, messages arrive even with the screen off (Chrome may freeze a background tab after a few minutes — the message then appears on return).
- **System notifications** (Android notification shade, sound, with the screen off) — the bell button in the header of the list → "Allow". The Notification API only works on secure origins: on `http://<IP>:4180` the browser reports `permission: denied` and the button is not shown — HTTPS is required (out of scope). On `localhost` and on HTTPS the button appears by itself.

### Install as an app

The page is a Progressive Web App: the manifest (`manifest.webmanifest` with PNG icons 192 and 512 px, plus maskable icons for Android) and the service worker (`sw.js`) let the browser install it. The installed app starts in its own window — from the desktop, the Start menu, the dock or the home screen — like a native app, without the browser's address bar.

| Browser | How to install |
|---------|----------------|
| Chrome, Edge on a desktop | the install icon in the address bar or menu → **Install Kilo Remote**…; or the ⬇ button in the header of the session list |
| Chrome, Samsung Internet on Android | menu → **Install app** / **Add to Home screen**; or the ⬇ button in the session list |
| Safari on iPhone and iPad | **Share → Add to Home Screen** |
| Firefox | Android: menu → **Add to Home screen** / **Install**; on the desktop there is no installation — a bookmark instead |

- **A secure context is required**: `http://localhost:4180` or `http://127.0.0.1:4180` (this computer — also through an SSH tunnel) or HTTPS. On `http://<IP>:4180` from the local network the browser has no service workers and offers nothing — the page itself works there as before.
- **The installed app is bound to the address** it was installed from — host and port. Another port, or `localhost` instead of `127.0.0.1`, is another app: install from the address you always use.
- **Without the bridge** the installed app still opens: the shell (the page, scripts, styles, icons) is cached by the service worker and the list shows "No connection to the bridge" — sessions and events need the bridge; nothing from the API is ever cached. While the bridge is reachable, the page, scripts and styles always come from the network (fresh after every update), icons refresh in the background.
- On iPhone and iPad the app may ask for the PIN once more when it is first started from the home screen — the sign-in belongs to the browser.

### Authentication

A 6-digit PIN (`crypto.randomInt`) is generated on every start and printed in the terminal in large type together with the LAN addresses (IPv4 from `os.networkInterfaces()`) and the list of instances. `POST /api/pin {pin}` → cookie `kilo_remote` (HttpOnly, SameSite=Strict, 30 days). `~/.config/kilo-remote/sessions.json` stores only sha256 hashes of the tokens and their expiry. Limit: 5 wrong PINs from an address in 10 minutes → 429 with `Retry-After`; a correct PIN resets the counter.

<a id="bridge-api"></a>
<details>
<summary>📡 <strong>Bridge API</strong> — <code>/api/*</code>, SSE and error codes</summary>

All `/api/*` paths require the `kilo_remote` cookie (except `POST /api/pin`). POST accepts `application/json` only. The instance directory (`dir`) comes from the query of a GET or the body of a POST; an unknown directory → 404.

| Method | Path | Body | Response | Description |
|--------|------|------|----------|-------------|
| POST | `/api/pin` | `{ pin: "123456" }` | `{ ok: true }` + cookie | Exchange the PIN for a session token |
| GET | `/api/instances` | — | `[{ directory, alive }]` | Discovered instances |
| GET | `/api/sessions?dir=` | — | `[SessionRow]` | Root sessions, newest first |
| GET | `/api/pending?dir=` | — | `{ permissions, questions }` | Pending replies (Kilo objects as is) |
| GET | `/api/messages?dir=&id=` | — | `[{ info, parts }]` | Messages of a session (as is) |
| GET | `/api/events` | — | SSE | Event stream (see below) |
| POST | `/api/sessions` | `{ dir, title? }` | Kilo response | Create an empty session |
| POST | `/api/prompt` | `{ dir, id, text }` | Kilo response or `202 { pending: true }` | Send a prompt to a session |
| POST | `/api/abort` | `{ dir, id }` | `{ ok: true }` | Stop the current turn |
| POST | `/api/permission` | `{ dir, requestId, reply: 'once' \| 'always' \| 'reject', message? }` | `{ ok: true }` | Reply to a permission request |
| POST | `/api/question` | `{ dir, requestId, answers: string[][] }` | `{ ok: true }` | Answer the agent's questions |
| POST | `/api/question-reject` | `{ dir, requestId }` | `{ ok: true }` | Dismiss the agent's question |

**SessionRow**: `{ id, title, time: { created, updated }, status: 'busy' | 'waiting' | 'idle', pending }`. Status `waiting` means there are unanswered permissions/questions.

**Kilo response shapes** (verified against the extension bundle and on a live server): all three permission replies go to `POST /permission/{id}/reply` with `{ reply, interactive: true, message? }` — this version has no separate `/reject`; a question answer goes to `POST /question/{id}/reply` with `answers` as an **array of arrays of strings**, one per question (selected options or the answer text): `{ "answers": [["Yes"]] }`. The server rejects strings instead of arrays (`Expected QuestionAnswer`).

**Prompt**: Kilo replies to `POST /session/{id}/message` with the assistant message — i.e. only after the whole agent turn, which can take minutes. The bridge waits a short time (`PROMPT_WAIT_MS`, 20 seconds): a fast error is passed through as is (502), a long turn keeps running in the background and the bridge answers `202 { pending: true }` — the page follows the turn over SSE and reloads the messages.

**SSE** (`/api/events`): the types `session.*`, `message.*`, `permission.*`, `question.*` (except `*.delta` — the bridge does not forward token deltas, the page reloads the messages), plus `bridge.ready` (the instance upstream connected), `bridge.reconnected` (reconnection after a disconnect) and `bridge.removed` (the instance is gone — a window was closed) — on these the page reloads its data; `: ping` every 15 seconds.

**Error codes**: 401 — no cookie, 403 — foreign Origin, 404 — unknown directory, 405 — wrong method, 413 — body over 256 KB, 415 — not JSON, 429 — PIN limit, 502 — Kilo is unreachable (`kilo_unavailable`) or answered with an error (`kilo_error`, with the text).

</details>

## 🌐 Network access

The bridge listens on `0.0.0.0:4180`; at startup it prints this computer's IPv4 addresses — any device in the same network opens `http://<address>:4180`. Use the IP or host name, not `localhost`.

- **SSH tunnel** (from another computer, encrypted): `ssh -N -L 4180:localhost:4180 user@host`, then open `http://localhost:4180` locally. With `kilo-remote.host: 127.0.0.1` the bridge is not reachable from the network at all — only through the tunnel.
- **Do not publish the port through a public tunnel or expose it to the internet** — the PIN and cookies travel in plain text.

<details>
<summary>🪟 <strong>WSL specifics</strong> (mirrored and NAT networking, Hyper-V firewall)</summary>

- **WSL in `networkingMode=mirrored` mode**: WSL uses the IP of the Windows host, `localhost:4180` from the host works right away, but incoming LAN connections are blocked by the Hyper-V firewall — in mirrored mode it is always on, and `firewall=false` in `.wslconfig` does not disable it. Once, in PowerShell **as Administrator**:
  ```powershell
  New-NetFirewallHyperVRule -Name "kilo-remote" -DisplayName "Kilo Remote (WSL)" -Direction Inbound -VMCreatorId '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}' -Protocol TCP -LocalPorts 4180
  ```
  The rule survives a reboot; another port needs its own rule. To narrow the addresses: `-RemoteAddresses 192.168.3.0/24`. The broad alternative is to allow all inbound traffic to WSL: `Set-NetFirewallHyperVVMSetting -Name '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}' -DefaultInboundAction Allow`.

  **Check from the phone, not from the computer itself via its own IP.** A check from the host with `curl.exe http://192.168.x.x:4180` times out even with the rule in place — this is not a sign of a problem: by default WSL routes only the host's loopback traffic (`127.0.0.1`) into the container, and the host connecting to its own LAN IP is a separate case. To make that work too, add to `.wslconfig` and run `wsl --shutdown` (restarts all distros and VS Code sessions):
  ```ini
  [experimental]
  hostAddressLoopback = true
  ```
  The setting also affects Docker inside WSL (working around problems with it is the reason it is off by default), so it is optional: a phone needs only the firewall rule.

  A nuance of mirrored mode: `localhost`/`127.0.0.1` are shared with Windows, so if the bridge is stopped, a connection to port 4180 may not be refused immediately but hang — set a timeout in scripts (`curl --max-time 5`).
- **WSL in NAT mode**: port forwarding on the Windows side is needed — `netsh interface portproxy add v4tov4 listenport=4180 listenaddress=0.0.0.0 connectport=4180 connectaddress=<WSL IP>` — plus an allowing firewall rule for port 4180.

</details>

## 🐧 systemd unit (optional, CLI only)

Not needed with the extension installed: the extension already starts the server with VS Code.

```bash
cp kilo-remote.service ~/.config/systemd/user/kilo-remote.service
systemctl --user daemon-reload
systemctl --user enable --now kilo-remote
journalctl --user -u kilo-remote -n 40 --no-pager
```

The PIN of the new run is printed in the journal. Every restart of the unit generates a new PIN, but devices with a live cookie stay signed in (30 days).

## 🔒 Security

Plain HTTP without TLS — on a home Wi-Fi network the PIN and the cookie are visible to a sniffer; this is a deliberate trade-off (use an SSH tunnel or a TLS-terminating reverse proxy when crossing untrusted networks). CSRF is protected: SameSite=Strict, JSON-only POST, `Origin` = `Host` check. Static files are served without authentication (the page asks for the PIN itself). A prompt sent from the browser is executed by the agent with Kilo's usual permissions — the server itself asks for confirmation according to its policy. The reply shows up both in VS Code and in the browser, whichever is first. `/proc` is read only for the same user that runs VS Code.

## ✅ Verification

Automated tests — `npm test`; the full check before publishing a VSIX: `npm run typecheck && npm test && npm run build && npm run smoke && npm run vsix` (sequentially).

<details>
<summary>🧪 <strong>What was verified end-to-end</strong></summary>

On a live server (Kilo Code 7.11.3, the development machine) the following was verified through the bridge and in a phone browser (375 px): PIN (wrong → message, correct → list), session list with live statuses, conversation with tools, prompt from the phone → assistant reply, "Stop" (`busy` → `idle`), agent question → card → answer "Yes"/"No" → the agent continues, "New session" with a title and a first prompt, sign-in survives a bridge restart, dark and light theme.

The permission card could not be triggered live: in that workspace the `code` agent runs bash without asking (`*: allow`). The reply shape was verified against the extension code (`permission.reply({requestID, reply, interactive: true, message?})`).

Two windows with different directories, notifications about completion and questions (in the list, from someone else's session, from another project, in a hidden tab), a window appearing and disappearing were verified end-to-end in headless Chrome against three fake `kilo serve` instances (the rig — `test/fakeKilo.ts` + `/proc` fixtures).

Extension: `test/bridge.test.ts` verifies the bridge start as a whole (`startBridge` life cycle: port, PIN, sessions survive a restart, `EADDRINUSE`, reset), `test/panel.test.ts` — the panel HTML (CSP with nonce, escaping, buttons by status) and webview message parsing. `npm run smoke` runs the built `dist/extension.js` under Node with the `vscode` module replaced by a mock (`scripts/vscode-mock.mjs`): activation with autostart, page and API respond, the panel shows the PIN, start/stop commands, `deactivate` frees the port. In live VS Code (Remote-WSL, Kilo Code 7.11.3) the following was verified: VSIX installation via `code --install-extension`, autostart in the extension host (`0.0.0.0:4180`), the page, static files and `401` without a cookie.

PWA: `test/sw.test.ts` runs the service worker under Node with a mocked Cache storage and a `fetch` over the real `public/` — the shell is cached on install and the caches of old versions are removed on activate; `/api/*`, other origins and non-GET requests are never touched; the page and the code are network-first (the cache without a network), images and the fonts are stale-while-revalidate, a navigation with nothing cached gets an offline page. `test/pwa.test.ts` — the install prompt (`beforeinstallprompt` is captured once and offered once) and the registration of the worker. `test/server.test.ts` checks that the page, the manifest, the icons (PNG sizes as declared), the font files and `sw.js` (a JavaScript MIME type) are served and agree with each other.

</details>

## 🚧 Limitations

- The server API is internal and depends on the Kilo version (tested on 7.11.3); after an update run `npm run probe` or the command "Kilo Remote: Probe Live Kilo Server" and, if the shapes differ, fix the types in `src/kiloClient.ts`.
- A session created from the browser may not open as a tab in the VS Code panel — it shows up in History.
- While a session is `busy`, the input field is locked (the server's behavior on a prompt into a busy session was not verified).
- The bridge does not forward token deltas (`*.delta`) — the page reloads the messages (at most once per second).
- Kilo may automatically retry an agent turn after a model failure (`session.status: retry`) — a repeated user message appears in the conversation. This is server behavior, not the bridge's.
- After "Stop" the turn is cut off immediately; the assistant message stays incomplete (the `completed` time is set, `finish` is missing).
- Only live instances; the history of closed windows (`~/.local/share/kilo/kilo.db`) is out of scope. Two windows with the same directory are not distinguished.
- System notifications on a phone are HTTPS-only; over HTTP, messages are shown on the page.
- Installation as an app needs a secure context — `localhost`/`127.0.0.1` or HTTPS; on `http://<IP>:4180` it is not offered. An installed app is bound to the host and port it was installed from.
- No model/agent selection, attachments, diffs, multiple users, HTTPS.
- The extension is ESM (`"type": "module"`, bundle `dist/extension.js`), hence VS Code ≥ 1.94; `^1.105.0` is declared to follow Kilo Code. Linux only (`/proc`); discovery works only when the extension and Kilo Code run on the same side (in a Remote window — on the remote side).

## 📁 Project structure

```
kilo-remote/
├── package.json          VS Code extension manifest (icon, commands, settings) and npm scripts
├── tsconfig.json, .gitignore, .vscodeignore
├── README.md, AGENTS.md, kilo-remote.service
├── images/               icon.png — the extension icon (rendered from public/icon.svg)
├── release/              ready-to-install VSIX files (kilo-remote-<version>.vsix)
├── src/
│   ├── bridge.ts       starts the whole bridge — shared by the CLI and the extension; { ok|error }, EADDRINUSE
│   ├── main.ts         CLI: arguments, banner with the PIN, process handlers (SIGINT, uncaught)
│   ├── extension.ts    VS Code extension: commands, status bar, panel, autostart, several windows
│   ├── panel.ts        panel HTML — a pure function without vscode (CSP with nonce, no innerHTML)
│   ├── pin.ts          the PIN in large type (banner and panel)
│   ├── config.ts       port/host, state directory, arguments, LAN addresses
│   ├── discover.ts     /proc → instances {pid, port, password, directory}; registry with rescans
│   ├── kiloClient.ts   client of the Kilo API: Basic auth, {ok|error}, SSE parser, reconnection
│   ├── auth.ts         PIN, attempt limit, session tokens (sha256), cookie
│   ├── events.ts       event hub: one upstream per instance, fan-out to clients
│   ├── server.ts       HTTP server of the bridge: routes, static files, CSP, Origin check
│   └── probe.ts        read-only probe of the live server (CLI and extension command)
├── scripts/             smoke check of the bundle (vscode-mock.mjs, loader, smoke-extension.mjs); make-icons.mjs — renders the PNG icons (`npm run icons`)
├── dist/               extension build (git-ignored): extension.js — esbuild ESM bundle
├── public/             web app (vanilla ES modules, no innerHTML): app.js, notify.js (notifications), pwa.js (service worker registration, install button), sw.js (service worker), style.css (the design: the colors of the Kilo logo, dark/light theme); the Golos Text font (golos-latin/cyrillic/latin-ext.woff2); icons: icon.svg (the logo), icon-32/192/512.png, icon-maskable-192/512.png, apple-touch-icon.png
├── licenses/           third-party licenses: golos-text-OFL.txt (SIL OFL 1.1)
└── test/               node --test: /proc fixtures, PIN/tokens, fake kilo serve, status tracker, whole bridge, panel, service worker (sw.test.ts), install prompt (pwa.test.ts)
```

State is only `~/.config/kilo-remote/sessions.json` (hashes of device tokens) and the explicit-stop marker `stopped.json` (extension); `XDG_CONFIG_HOME` is respected. The PIN is never written to files.

## 📄 Third-party licenses

The web app is set in [Golos Text](https://github.com/googlefonts/golos-text) — Copyright 2019 The Golos Text Project Authors, licensed under the SIL Open Font License, Version 1.1. The font files (`public/golos-*.woff2`) are bundled in the VSIX together with the license text (`licenses/golos-text-OFL.txt`).
