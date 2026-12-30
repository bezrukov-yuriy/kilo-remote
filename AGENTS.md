# AGENTS.md

A guide for agents and people who work on the project.

## 1. What it is

**Kilo Remote** is a self-hosted web UI for [Kilo Code](https://github.com/Kilo-Org/kilo-code) sessions (VS Code extension, tested on 7.11.3). It starts an HTTP server — "the bridge" — on a single port (default 4180), discovers the `kilo serve` HTTP servers that the Kilo Code extension runs in the extension host of every VS Code window (one server per workspace directory), and serves a web app, a JSON API and an SSE event stream on that port. Any browser can open it: on the same computer (`localhost`), from a phone, tablet or another PC in the local network, or from another machine through an SSH tunnel. From the browser: see session statuses and conversations, create a session with a first prompt, send prompts, answer permission requests and agent questions, get notifications when an agent turn finishes or the agent asks a question. The bridge patches nothing in VS Code/Kilo: it is a second client of the same API that the extension's own webview uses.

Two forms of the same bridge: the **VS Code extension** (the main one — the server starts from VS Code, installed from `kilo-remote-<version>.vsix`, no console) and the **CLI** (`npm start`, the alternative — terminal/systemd). Starting the bridge is shared — `startBridge` in `src/bridge.ts`. Ready-to-install VSIX files are committed to `release/` and linked from the top of `README.md`.

## 2. Structure

```
kilo-remote/
├── package.json              extension manifest (main, engines.vscode, commands, configuration) and npm scripts; all commands run from the root
├── tsconfig.json             strict, noUncheckedIndexedAccess, verbatimModuleSyntax, erasableSyntaxOnly; types: node, vscode
├── .vscodeignore             only dist/, public/, package.json and README.md go into the VSIX
├── README.md                 documentation for users
├── AGENTS.md                 this file
├── kilo-remote.service       systemd USER unit (template, CLI only)
├── release/                  ready-to-install VSIX files: kilo-remote-<version>.vsix (output of `npm run vsix`)
├── src/
│   ├── bridge.ts             starts the whole bridge (store, PIN, registry, subscriptions, server) → { ok | error }; shared by the CLI and the extension
│   ├── main.ts               CLI: arguments, banner with the PIN, process handlers (SIGINT, uncaught)
│   ├── extension.ts          extension: commands, status bar, panel, autostart, several windows, OutputChannel
│   ├── panel.ts              panel HTML — a pure function without vscode: CSP with nonce, no innerHTML, webview message parsing
│   ├── pin.ts                the PIN in large type (CLI banner and panel)
│   ├── config.ts             port, host, state directory (~/.config/kilo-remote), arguments, LAN addresses
│   ├── discover.ts           discovery of `kilo serve` through /proc: cmdline, exe, environ, fd/*, /proc/net/tcp{,6}
│   ├── kiloClient.ts         client of the Kilo API: fetch with Basic auth, SSE parser, reconnection
│   ├── events.ts             event hub: one upstream per instance, fan-out to clients, bridge.ready/reconnected
│   ├── auth.ts               PIN → cookie, attempt limit, session tokens (sha256 hash), cookie helpers
│   ├── server.ts             HTTP server of the bridge: /api/* routes, static files, CSP, CSRF protection
│   └── probe.ts              read-only probe of the live server: `probeAll(seconds, log)`; CLI entry — behind the argv[1] guard
├── dist/                     extension build (git-ignored): extension.js — esbuild ESM bundle + sourcemap
├── scripts/                  smoke check of the bundle under Node: vscode-mock.mjs, vscode-mock-loader.mjs, smoke-extension.mjs
├── public/                   web app: vanilla ES modules, no innerHTML
│   ├── index.html            shell; the server CSP forbids inline scripts and style attributes
│   ├── app.js                PIN, list (`#/`), session (`#/s?dir=&id=`), new session (`#/new`); EventSource
│   ├── notify.js             notifications: toast, aria-live, Notification API, status transition tracker
│   ├── style.css             dark/light theme via prefers-color-scheme
│   ├── manifest.webmanifest, icon.svg
└── test/
    ├── discover.test.ts      /proc fixtures in tmpfs: parseCmdline, isKiloServe, parseEnviron, socketInode, listenPorts
    ├── auth.test.ts          PIN, verifyPin, rate limiter, session store, cookies
    ├── config.test.ts        arguments, LAN addresses, state directory
    ├── kiloClient.test.ts    fake node:http server: parseSessions, parseStatuses, parsePending, buildSessionRows, SSE parser
    ├── notify.test.ts        status transition tracker (`createStatusTracker`, `projectOf` from public/notify.js)
    ├── server.test.ts        fake server fakeKilo.ts: routes, authorization, errors, SSE fan-out, two instances
    ├── bridge.test.ts        startBridge as a whole: port, PIN, sessions survive a restart, EADDRINUSE, reset, stop
    ├── panel.test.ts         panel HTML: CSP/nonce, escaping, buttons by status, parsePanelMessage
    ├── pin.test.ts           bigPin
    └── fakeKilo.ts           fake `kilo serve`: HTTP + SSE on loopback, arbitrary responses
```

## 3. Commands

| Command | What it does |
|---------|--------------|
| `npm start` | CLI: run the bridge (`node src/main.ts`); the PIN is printed in large type in the terminal |
| `npm start -- --reset` | Delete all device session tokens and exit |
| `npm start -- --port 4190` | Another port (or the PORT variable, default 4180) |
| `npm start -- --host 0.0.0.0` | Bind address (or HOST, default 0.0.0.0) |
| `npm run probe` | Read-only probe of the live server (response shapes, 10 s of events) |
| `npm run probe -- 3` | Listen to events for 3 seconds |
| `npm test` | `node --test test/*.test.ts` |
| `npm run typecheck` | `tsc --noEmit -p tsconfig.json` (devDependencies: `typescript` ≥ 5.8, `@types/node`, `@types/vscode`) |
| `npm run build` | esbuild: `src/extension.ts` → `dist/extension.js` (ESM, `external:vscode`, target node20) |
| `npm run smoke` | The built bundle under Node with a `vscode` mock (`scripts/`): activation, autostart, page, panel, start/stop, deactivate |
| `npm run vsix` | `build` + `vsce package` → `release/kilo-remote-<version>.vsix`; install: `code --install-extension <file>` or "Install from VSIX…" |

Dependencies are devDependencies only (extension build, type check, packaging); the runtime has none: `node_modules` does not get into the VSIX, esbuild inlines all TypeScript into one file. Before publishing a VSIX: `npm run typecheck && npm test && npm run build && npm run smoke && npm run vsix` (sequentially, never in parallel), then commit the updated file in `release/` and keep the download link at the top of `README.md` pointing at the current version.

## 4. Code rules

- **language**: everything in the project — code comments, doc comments, UI strings, logs, tests, documentation (`README.md`, this file), package manifest — is written in English. Do not add texts in other languages.
- **erasable TypeScript only**: no `enum`, no parameter properties, no namespaces.
- **imports**: `import type` for types; `.ts` extensions in all imports.
- **style**: 2 spaces, semicolons, single quotes.
- **forbidden**: `any`, `!`, `@ts-ignore`.
- **strict mode**: `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `erasableSyntaxOnly`.
- **documentation**: doc comments in English on exported entities.
- **error handling**: services return `{ ok: false, error }` instead of throwing.
- **`/proc` parsing**: pure functions, verified against fixtures in `test/`.
- **new server routes**: start with a test in `test/server.test.ts` using `test/fakeKilo.ts`.
- **request shapes to Kilo** (`src/kiloClient.ts`, `src/server.ts`) are verified against the extension bundle and a live server: prompt `{ parts: [{ type: "text", text }] }`; a permission reply — always `/permission/{id}/reply` with `{ reply, interactive: true, message? }` (including `reject`); a question reply — `/question/{id}/reply` with `answers: string[][]` (an array of arrays — one per question). Do not change them to "obvious" shapes without verification: the server rejects strings instead of arrays.
- **long agent turns**: `POST /session/{id}/message` answers only after the whole turn; the bridge waits `PROMPT_WAIT_MS` (20 s) and answers `202 { pending: true }`, the turn continues in the background. The wait timer is cleared (`clearTimeout`), otherwise it keeps the event loop alive for an extra 20 seconds.
- **static files**: no file in `public/` uses `innerHTML`.
- **several VS Code windows**: an instance = a `kilo serve` process (pid:port), the key for the API is the directory. Requests go only to the instance's own server (`byDirectory`), the instance's events carry its `dir`. A change in the set of upstreams is the `bridge.removed`/`bridge.ready` event, the page reloads the list of instances.
- **completion notifications** — on the page, in `public/notify.js`: both screens call `trackSessions(dir, rows)` after every reload; the tracker compares statuses and notifies about `→ idle` and `→ waiting` (the first observation is the baseline). One state per page, the DOM is touched inside functions — the module is imported in `test/notify.test.ts` under Node (`allowJs` is enabled for this; types — JSDoc). Stale responses (superseded by a newer request) never reach the screens — otherwise a completion is shown twice.
- **secrets**: `KILO_SERVER_PASSWORD`, the PIN and the tokens are never logged (the PIN is shown in the banner, the panel, the status bar and the notification, but not in the OutputChannel).
- **extension (`src/extension.ts`)**: the server runs in the extension host — no `process.on` handlers are registered here, startup errors arrive as `{ ok: false, error }` from `startBridge` (code `EADDRINUSE` → status "port busy", not an error). One server per computer: the window that took the port owns it; the others, with `autoStart`, check the port every 10 s and take the server over once the owner is gone; an explicit stop with the command writes `~/.config/kilo-remote/stopped.json` (a fresh marker forbids autostart in other windows), `deactivate` does not write the marker. Changing `port`/`host` — restart on the fly.
- **panel (`src/panel.ts`)** — a pure function without importing `vscode` (verified under Node): the inline script and styles only with a nonce, no `innerHTML`, all texts through `escapeHtml`; `PanelState` has neither the password nor the pids of the instances. Only commands from `PANEL_COMMANDS` are accepted from the webview, and the addresses and the PIN are checked against the shown ones — `openExternal`/the clipboard are never invoked with someone else's text.
- **bundle**: ESM (`"type": "module"`, esbuild `--format=esm --external:vscode`), hence VS Code ≥ 1.94; `engines.vscode` — not lower than the `@types/vscode` version and the requirement of Kilo Code; `extensionKind: ["workspace"]` — the extension works on the same side as `kilo serve` (in a Remote window — on the remote side). Static files — `context.asAbsolutePath('public')`, `public/` and `dist/` are the only things that go into the VSIX (`.vscodeignore`). `src/probe.ts` is imported by the extension: the CLI entry is behind the guard `process.argv[1] === fileURLToPath(import.meta.url)`, the logic is `probeAll(seconds, log)`.
- **after a Kilo update**: run `npm run probe` (or the command "Kilo Remote: Probe Live Kilo Server") and, if the shapes differ, fix the types in `src/kiloClient.ts`.

## 5. Out of scope

The server API is internal and depends on the Kilo version. A session created from the browser may not open as a tab in the VS Code panel. While a session is `busy`, the input field is locked. The bridge does not forward token deltas (`*.delta`). Only live instances — the history of closed windows is out of scope. Two windows with the same directory are not distinguished (the first server is used). System notifications on a phone are HTTPS-only (the Notification API does not work on `http://<IP>`); over HTTP — toasts on the page. No model/agent selection, attachments, diffs, multiple users, HTTPS. Extension: Linux only (`/proc`), no marketplace publishing (the VSIX is installed locally), no QR code and no choice of the owner window.
