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
├── .vscodeignore             only dist/, public/, images/icon.png, package.json, README.md and licenses/ go into the VSIX
├── images/                    icon.png — the extension icon (`icon` in package.json): 256×256 PNG rendered from public/icon.svg
├── licenses/                  third-party licenses shipped in the VSIX: golos-text-OFL.txt (the web app font, SIL OFL 1.1)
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
├── scripts/                  smoke check of the bundle under Node (vscode-mock.mjs, vscode-mock-loader.mjs, smoke-extension.mjs); make-icons.mjs renders the PNG icons from public/icon.svg (`npm run icons`)
├── public/                   web app: vanilla ES modules, no innerHTML; flat — the server answers 404 to paths with a directory
│   ├── index.html            shell; the server CSP forbids inline scripts and style attributes
│   ├── app.js                PIN, list (`#/`), session (`#/s?dir=&id=`), new session (`#/new`); EventSource
│   ├── notify.js             notifications: toast, aria-live, Notification API, status transition tracker
│   ├── pwa.js               service worker registration, the install prompt (`beforeinstallprompt`), `isStandalone` — no DOM at import time
│   ├── sw.js                the service worker (a classic script): the shell offline, installability; never handles /api/*
│   ├── style.css             the design of the web app: the colors of the Kilo logo, dark/light theme via prefers-color-scheme
│   ├── golos-latin.woff2, golos-cyrillic.woff2, golos-latin-ext.woff2   the self-hosted font (Golos Text, SIL OFL 1.1 — licenses/)
│   ├── manifest.webmanifest
│   ├── icon.svg              the logo (the source for every icon); favicon and the SVG icon of the manifest
│   ├── icon-32.png           PNG favicon for browsers without SVG favicons
│   ├── icon-192.png, icon-512.png, icon-maskable-192.png, icon-maskable-512.png   manifest icons (`any` and `maskable`)
│   ├── apple-touch-icon.png  180×180, the iOS home screen icon
└── test/
    ├── discover.test.ts      /proc fixtures in tmpfs: parseCmdline, isKiloServe, parseEnviron, socketInode, listenPorts
    ├── auth.test.ts          PIN, verifyPin, rate limiter, session store, cookies
    ├── config.test.ts        arguments, LAN addresses, state directory
    ├── kiloClient.test.ts    fake node:http server: parseSessions, parseStatuses, parsePending, buildSessionRows, SSE parser
    ├── notify.test.ts        status transition tracker (`createStatusTracker`, `projectOf` from public/notify.js)
    ├── sw.test.ts            the service worker in node:vm (mocked Cache storage, `fetch` over public/): install, activate, the strategies
    ├── pwa.test.ts           install prompt and service worker registration (public/pwa.js)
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
| `npm run icons` | Render the PNG icons from `public/icon.svg` (`scripts/make-icons.mjs`, pure Node): `public/icon-*.png`, `apple-touch-icon.png` and the extension icon `images/icon.png` |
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
- **web app design** (`public/style.css`): the identity is the Kilo logo — graphite and the logo yellow; yellow is only for primary actions and the live ("running") indicator, red (`--alert`) is "needs you" (a waiting session, a pending card, Reject). The state of a session is the rail on the left edge of its row (`data-status` on `a.row`), the same rail marks a pending card. Type: Golos Text, self-hosted (three subsets declared with `unicode-range` as Google Fonts does) and preloaded from `index.html`; the system monospace is for what the machine said — code, commands, paths, the PIN. The CSP has no `font-src`, so fonts come from `self` only: a font file goes into `public/` (flat), into `CONTENT_TYPES` of `src/server.ts` and into `SHELL` of `sw.js`. Components set their own `display`, so `[hidden] { display: none !important }` must stay. In the session screen: `Enter` sends, `Shift+Enter` is a newline; the "Latest" button appears when the page is scrolled away from the end; the bar under the header appears while a pending card is out of view; one round of updates lands the page in one place (`scrollTarget` + `settle()`): a card that just appeared wins over following the end of the conversation.
- **icons**: `public/icon.svg` is the single source of the logo — straight-sided filled shapes only (`<path>` with M/L/H/V/Z, `<rect>`, `<polygon>`; the renderer has no curves and no strokes). The PNGs (`public/icon-32.png`, `icon-192.png`, `icon-512.png`, `icon-maskable-192.png`, `icon-maskable-512.png`, `apple-touch-icon.png` and `images/icon.png` — the extension icon, 256×256, `icon` in package.json) are rendered from it by `npm run icons` and committed — after changing the SVG, run it.
- **PWA** (`public/sw.js`, `public/pwa.js`, `manifest.webmanifest`): the service worker never handles `/api/*` (the SSE stream included), other origins and non-GET requests — nothing from the API is cached. `SHELL` in `sw.js` is every file of `public/` except the worker itself (`test/sw.test.ts` compares the list with the directory): a new file in `public/` goes there too. Strategies: navigations, scripts and styles — network first (the server answers `no-cache`), images, the manifest and the fonts — stale-while-revalidate; `waitUntil` is called synchronously in the `fetch` handler, the network promise starts there too. The manifest needs PNG icons 192 and 512 for the installation (Chrome does not count SVG for that) and a maskable one for Android; `id` keeps the identity of the installed app stable. The registration and the "Install app" button live in `pwa.js` (`beforeinstallprompt`: captured once, offered once; Safari and Firefox do not fire it — there is no button there); `pwa.js` touches no DOM at import time — it is imported under Node in `test/pwa.test.ts`.
- **several VS Code windows**: an instance = a `kilo serve` process (pid:port), the key for the API is the directory. Requests go only to the instance's own server (`byDirectory`), the instance's events carry its `dir`. A change in the set of upstreams is the `bridge.removed`/`bridge.ready` event, the page reloads the list of instances.
- **completion notifications** — on the page, in `public/notify.js`: both screens call `trackSessions(dir, rows)` after every reload; the tracker compares statuses and notifies about `→ idle` and `→ waiting` (the first observation is the baseline). One state per page, the DOM is touched inside functions — the module is imported in `test/notify.test.ts` under Node (`allowJs` is enabled for this; types — JSDoc). Stale responses (superseded by a newer request) never reach the screens — otherwise a completion is shown twice.
- **secrets**: `KILO_SERVER_PASSWORD`, the PIN and the tokens are never logged (the PIN is shown in the banner, the panel, the status bar and the notification, but not in the OutputChannel).
- **extension (`src/extension.ts`)**: the server runs in the extension host — no `process.on` handlers are registered here, startup errors arrive as `{ ok: false, error }` from `startBridge` (code `EADDRINUSE` → status "port busy", not an error). One server per computer: the window that took the port owns it; the others, with `autoStart`, check the port every 10 s and take the server over once the owner is gone; an explicit stop with the command writes `~/.config/kilo-remote/stopped.json` (a fresh marker forbids autostart in other windows), `deactivate` does not write the marker. Changing `port`/`host` — restart on the fly.
- **panel (`src/panel.ts`)** — a pure function without importing `vscode` (verified under Node): the inline script and styles only with a nonce, no `innerHTML`, all texts through `escapeHtml`; `PanelState` has neither the password nor the pids of the instances. Only commands from `PANEL_COMMANDS` are accepted from the webview, and the addresses and the PIN are checked against the shown ones — `openExternal`/the clipboard are never invoked with someone else's text.
- **bundle**: ESM (`"type": "module"`, esbuild `--format=esm --external:vscode`), hence VS Code ≥ 1.94; `engines.vscode` — not lower than the `@types/vscode` version and the requirement of Kilo Code; `extensionKind: ["workspace"]` — the extension works on the same side as `kilo serve` (in a Remote window — on the remote side). Static files — `context.asAbsolutePath('public')`, `public/`, `images/icon.png`, `licenses/` and `dist/` are the only things that go into the VSIX (`.vscodeignore`). `src/probe.ts` is imported by the extension: the CLI entry is behind the guard `process.argv[1] === fileURLToPath(import.meta.url)`, the logic is `probeAll(seconds, log)`.
- **after a Kilo update**: run `npm run probe` (or the command "Kilo Remote: Probe Live Kilo Server") and, if the shapes differ, fix the types in `src/kiloClient.ts`.

## 5. Out of scope

The server API is internal and depends on the Kilo version. A session created from the browser may not open as a tab in the VS Code panel. While a session is `busy`, the input field is locked. The bridge does not forward token deltas (`*.delta`). Only live instances — the history of closed windows is out of scope. Two windows with the same directory are not distinguished (the first server is used). System notifications on a phone are HTTPS-only (the Notification API does not work on `http://<IP>`); over HTTP — toasts on the page. Installation as an app needs a secure context (`localhost`/`127.0.0.1` or HTTPS) — on `http://<IP>` the browser has no service workers; an installed app is bound to the host and port it was installed from. No model/agent selection, attachments, diffs, multiple users, HTTPS. Extension: Linux only (`/proc`), no marketplace publishing (the VSIX is installed locally), no QR code and no choice of the owner window.
