/**
 * The "Kilo Remote" VS Code extension: the bridge server runs inside the extension host — no console needed.
 *
 * The extension is loaded in every VS Code window, but the server is one per machine: the window that
 * claims the port first keeps it; the others show "port busy" and, with `kilo-remote.autoStart`, check
 * the port every 10 seconds and take over the server once the owner disappears (the window was closed
 * or reloaded). An explicit stop by command writes a timestamp to `~/.config/kilo-remote/stopped.json`:
 * a fresh marker (within a minute) means "stopped intentionally" — other windows do not raise the server on their own.
 *
 * The PIN and access URLs are in the panel (`kilo-remote.showPanel`), the status bar and the start notification;
 * the log is the "Kilo Remote" OutputChannel (the PIN is never written to the log). `process.on` handlers
 * are not registered here: the process belongs to VS Code, not the bridge.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import * as vscode from 'vscode';
import { defaultSessionsFile, describeInstances, resetSessionStore, startBridge } from './bridge.ts';
import type { BridgeHandle } from './bridge.ts';
import { HOST, lanAddresses, PORT, stateDir } from './config.ts';
import { isRecord } from './kiloClient.ts';
import { panelHtml, parsePanelMessage } from './panel.ts';
import type { BridgeStatus, PanelInstance } from './panel.ts';
import { probeAll } from './probe.ts';

/** How often windows waiting for their turn check whether the port has become free. */
const STANDBY_INTERVAL_MS = 10_000;
/** Port check timeout: in WSL mirrored mode a closed port may not refuse the connection. */
const PORT_CHECK_TIMEOUT_MS = 2_000;
/** An explicit-stop marker newer than this blocks auto-start in other windows. */
const MANUAL_STOP_FRESH_MS = 60_000;
const STOPPED_FILE = 'stopped.json';
const OUTPUT_CHANNEL = 'Kilo Remote';

interface Settings {
  port: number;
  host: string;
  autoStart: boolean;
  notifyOnStart: boolean;
  probeSeconds: number;
}

interface RuntimeState {
  status: BridgeStatus;
  bridge: BridgeHandle | null;
  port: number;
  host: string;
  /** The user stopped the server — auto-start is disabled until an explicit command. */
  stoppedByUser: boolean;
  error: string | null;
}

const state: RuntimeState = { status: 'stopped', bridge: null, port: PORT, host: HOST, stoppedByUser: false, error: null };

let context: vscode.ExtensionContext;
let output: vscode.OutputChannel;
let statusItem: vscode.StatusBarItem;
let panel: vscode.WebviewPanel | null = null;
let standbyTimer: ReturnType<typeof setInterval> | null = null;

// ─── Settings and helpers ───────────────────────────────────────────────────────

/** `kilo-remote.*` settings; an invalid port or probe duration falls back to the default. */
function readSettings(): Settings {
  const config = vscode.workspace.getConfiguration('kilo-remote');
  const port = config.get<number>('port', PORT);
  const seconds = config.get<number>('probeSeconds', 10);
  return {
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : PORT,
    host: config.get<string>('host', HOST) || HOST,
    autoStart: config.get<boolean>('autoStart', true),
    notifyOnStart: config.get<boolean>('notifyOnStart', true),
    probeSeconds: Number.isInteger(seconds) && seconds > 0 && seconds <= 600 ? seconds : 10,
  };
}

function warn(message: string): void {
  output.appendLine(message);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.stack ?? error.message : String(error);
}

/** Access URLs: LAN addresses (sorted) with `localhost` last. */
function addresses(): string[] {
  const list = lanAddresses().map((ip) => `http://${ip}:${state.port}`);
  list.push(`http://localhost:${state.port}`);
  return list;
}

/** Instances for the panel — directory and port only (password and pid never reach the webview). */
function panelInstances(): PanelInstance[] {
  return (state.bridge?.instances() ?? []).map(({ directory, port }) => ({ directory, port }));
}

function stoppedFile(): string {
  return path.join(stateDir(), STOPPED_FILE);
}

/** The "stopped by command" marker — for windows waiting for the port to free up. */
async function markManualStop(): Promise<void> {
  const file = stoppedFile();
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ at: Date.now() }), 'utf8');
  } catch {
    // the marker is only a hint for other windows; without it they simply take over the server themselves
  }
}

async function clearManualStop(): Promise<void> {
  await rm(stoppedFile(), { force: true }).catch(() => undefined);
}

/** Whether the server was stopped by command within the last minute (in this or another window). */
async function stoppedManually(): Promise<boolean> {
  let text: string;
  try {
    text = await readFile(stoppedFile(), 'utf8');
  } catch {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) && typeof parsed['at'] === 'number' && Date.now() - parsed['at'] < MANUAL_STOP_FRESH_MS;
  } catch {
    return false;
  }
}

/** Is the port free: a successful connection means busy; an error or timeout means free. */
function isPortFree(port: number, host: string): Promise<boolean> {
  const target = host === '0.0.0.0' || host === '::' || host === '' ? '127.0.0.1' : host;
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: target });
    const finish = (free: boolean) => {
      socket.destroy();
      resolve(free);
    };
    socket.setTimeout(PORT_CHECK_TIMEOUT_MS, () => finish(true));
    socket.once('connect', () => finish(false));
    socket.once('error', () => finish(true));
  });
}

// ─── UI: status bar and panel ───────────────────────────────────────────────────

const STATUS_LABEL: Readonly<Record<BridgeStatus, string>> = {
  running: 'running',
  starting: 'starting',
  stopped: 'stopped',
  'port-busy': 'port busy',
};

const STATUS_ICON: Readonly<Record<BridgeStatus, string>> = {
  running: '$(radio-tower)',
  starting: '$(sync~spin)',
  stopped: '$(circle-outline)',
  'port-busy': '$(warning)',
};

/** Status explanation for the panel and the status bar tooltip. */
function statusHint(): string {
  const elsewhere = 'The Kilo Remote server is already running in another VS Code window or an `npm start` process — the PIN and access URLs are there.';
  switch (state.status) {
    case 'running':
      return 'Open the access URL on a device in the same network and enter the PIN.';
    case 'starting':
      return '';
    case 'stopped':
      return state.error ?? 'The server is stopped.';
    case 'port-busy':
      return readSettings().autoStart ? `${elsewhere} When it stops, this window takes over the server on its own.` : elsewhere;
  }
}

function tooltip(): vscode.MarkdownString {
  const lines: string[] = [`**Kilo Remote** — ${STATUS_LABEL[state.status]}`];
  if (state.status === 'running') {
    lines.push(...addresses(), `PIN: ${state.bridge?.pin ?? ''}`, `Instances: ${describeInstances(state.bridge?.instances() ?? [])}`);
  } else if (state.status === 'port-busy') {
    lines.push(`http://localhost:${state.port}`, statusHint());
  } else if (state.error !== null) {
    lines.push(state.error);
  }
  lines.push(state.status === 'stopped' ? 'Click to start' : 'Click to open the panel');
  return new vscode.MarkdownString(lines.join('\n\n'));
}

/** Updates the status bar and the open panel from the current state. */
function updateUi(): void {
  const withPort = state.status === 'running' || state.status === 'port-busy';
  statusItem.text = `${STATUS_ICON[state.status]} Kilo Remote${withPort ? ` :${state.port}` : ''}`;
  statusItem.tooltip = tooltip();
  statusItem.command = state.status === 'stopped' ? 'kilo-remote.start' : 'kilo-remote.showPanel';
  renderPanel();
}

function renderPanel(): void {
  if (!panel) return;
  const webview = panel.webview;
  webview.html = panelHtml(
    {
      status: state.status,
      pin: state.bridge?.pin ?? null,
      addresses: addresses(),
      port: state.port,
      instances: panelInstances(),
      hint: statusHint(),
      error: state.error,
    },
    webview.cspSource,
    randomBytes(16).toString('base64url'),
  );
}

function showPanel(): void {
  if (!panel) {
    const created = vscode.window.createWebviewPanel('kilo-remote.panel', 'Kilo Remote', vscode.ViewColumn.One, { enableScripts: true });
    created.onDidDispose(() => {
      panel = null;
    }, undefined, context.subscriptions);
    created.webview.onDidReceiveMessage((message: unknown) => void onPanelMessage(message), undefined, context.subscriptions);
    panel = created;
  }
  renderPanel();
  panel.reveal(vscode.ViewColumn.One);
}

/** Panel buttons; only commands from `PANEL_COMMANDS` arrive from the webview, and addresses are checked against the ones shown. */
async function onPanelMessage(raw: unknown): Promise<void> {
  const message = parsePanelMessage(raw);
  if (!message) return;
  const text = message.text;
  switch (message.command) {
    case 'start':
      await start(true);
      break;
    case 'stop':
      await stop(true);
      break;
    case 'restart':
      await restart();
      break;
    case 'reset':
      await resetSessions();
      break;
    case 'open': {
      const target = text !== undefined && addresses().includes(text) ? text : `http://localhost:${state.port}`;
      await vscode.env.openExternal(vscode.Uri.parse(target));
      break;
    }
    case 'copy':
      await copyAddress(text);
      break;
    case 'log':
      output.show();
      break;
  }
}

// ─── Actions ────────────────────────────────────────────────────────────────────

function notifyStarted(): void {
  const first = addresses()[0] ?? `http://localhost:${state.port}`;
  void vscode.window.showInformationMessage(`Kilo Remote is running — PIN ${state.bridge?.pin ?? ''}, ${first}`, 'Panel', 'Copy Access URL').then((choice) => {
    if (choice === 'Panel') showPanel();
    else if (choice === 'Copy Access URL') void copyAddress();
  });
}

/** Starts the server in this window; `manual` means by command: open the panel, and warn when the port is busy. */
async function start(manual: boolean): Promise<void> {
  if (state.status === 'running' || state.status === 'starting') return;
  const settings = readSettings();
  state.status = 'starting';
  state.error = null;
  state.port = settings.port;
  state.host = settings.host;
  updateUi();
  output.appendLine(`Starting on ${settings.host}:${settings.port}…`);
  const result = await startBridge({
    port: settings.port,
    host: settings.host,
    publicDir: context.asAbsolutePath('public'),
    sessionsFile: defaultSessionsFile(),
    onError: (message, error) => output.appendLine(`${message} ${errorText(error)}`),
    warn,
    onInstances: (instances) => {
      output.appendLine(`Instances: ${describeInstances(instances)}`);
      updateUi();
    },
  });
  if (result.ok) {
    state.bridge = result.bridge;
    state.port = result.bridge.port;
    state.status = 'running';
    state.stoppedByUser = false;
    await clearManualStop();
    for (const address of addresses()) output.appendLine(`  ${address}`);
    output.appendLine(`  Instances    ${describeInstances(result.bridge.instances())}`);
    updateUi();
    if (manual) showPanel();
    else if (settings.notifyOnStart) notifyStarted();
    return;
  }
  state.error = result.error.message;
  output.appendLine(result.error.message);
  if (result.error.code === 'EADDRINUSE') {
    // another port owner — another window or `npm start`; wait for it to free up when auto-start is on
    state.status = 'port-busy';
    if (settings.autoStart) scheduleStandby();
    if (manual) {
      void vscode.window.showWarningMessage(`Kilo Remote: port ${settings.port} is busy — the server is already running in another window or process.`, 'Panel').then((choice) => {
        if (choice === 'Panel') showPanel();
      });
    }
  } else {
    state.status = 'stopped';
    void vscode.window.showErrorMessage(`Kilo Remote: ${result.error.message}`, 'Log').then((choice) => {
      if (choice === 'Log') output.show();
    });
  }
  updateUi();
}

/** Stops the server in this window; `manual` means by command: writes the explicit-stop marker so other windows do not raise the server on their own. */
async function stop(manual: boolean): Promise<void> {
  if (manual && state.status === 'port-busy') {
    void vscode.window.showInformationMessage('Kilo Remote: the server is running in another VS Code window or an `npm start` process — stop it there. This window will no longer take over the server on its own.');
  }
  clearStandby();
  if (manual) {
    state.stoppedByUser = true;
    await markManualStop();
  }
  const bridge = state.bridge;
  state.bridge = null;
  state.status = 'stopped';
  state.error = null;
  if (bridge) {
    await bridge.stop();
    output.appendLine('Kilo Remote stopped.');
  }
  updateUi();
}

async function restart(): Promise<void> {
  await stop(false);
  await start(true);
}

function scheduleStandby(): void {
  if (standbyTimer) return;
  standbyTimer = setInterval(() => void standbyTick(), STANDBY_INTERVAL_MS);
}

function clearStandby(): void {
  if (!standbyTimer) return;
  clearInterval(standbyTimer);
  standbyTimer = null;
}

/** The port is free: start the server here unless it was stopped by command in another window. */
async function standbyTick(): Promise<void> {
  if (state.status !== 'port-busy') {
    clearStandby();
    return;
  }
  const settings = readSettings();
  if (!settings.autoStart || settings.port !== state.port || settings.host !== state.host) {
    clearStandby();
    return;
  }
  if (!(await isPortFree(state.port, state.host))) return;
  if (await stoppedManually()) {
    clearStandby();
    state.status = 'stopped';
    state.stoppedByUser = true;
    updateUi();
    return;
  }
  output.appendLine('The port is free — starting the server in this window.');
  await start(false);
}

/** Settings changed: a different port/host restarts the server; enabling auto-start starts it unless it was stopped by command. */
async function onSettingsChanged(): Promise<void> {
  const settings = readSettings();
  const endpointChanged = settings.port !== state.port || settings.host !== state.host;
  if (state.status === 'running' || state.status === 'port-busy') {
    if (endpointChanged) {
      output.appendLine('Port or host settings changed — restarting.');
      const manual = state.status === 'running';
      await stop(false);
      await start(manual);
      return;
    }
    if (state.status === 'port-busy') {
      if (settings.autoStart) scheduleStandby();
      else clearStandby();
    }
    updateUi();
    return;
  }
  if (state.status === 'stopped' && settings.autoStart && !state.stoppedByUser && !(await stoppedManually())) await start(false);
}

/** Copies an address (or a PIN from the panel) to the clipboard; without `text` — pick from the LAN addresses. */
async function copyAddress(text?: string): Promise<void> {
  let target: string | null = null;
  if (text !== undefined) {
    // copy only what the panel showed: the PIN of the current run or one of the addresses
    target = text === state.bridge?.pin || addresses().includes(text) ? text : null;
  } else {
    const lan = lanAddresses();
    if (lan.length === 0) target = `http://localhost:${state.port}`;
    else if (lan.length === 1) target = `http://${lan[0] ?? 'localhost'}:${state.port}`;
    else {
      const pick = await vscode.window.showQuickPick(lan.map((ip) => ({ label: `http://${ip}:${state.port}` })), {
        title: 'Kilo Remote Access URL',
        placeHolder: 'Pick the network address the device is on',
      });
      target = pick?.label ?? null;
    }
  }
  if (target === null) return;
  await vscode.env.clipboard.writeText(target);
  if (panel && text !== undefined) void panel.webview.postMessage({ type: 'copied', text });
  else vscode.window.setStatusBarMessage(`Kilo Remote: copied ${target}`, 3000);
}

async function openInBrowser(): Promise<void> {
  if (state.status !== 'running') {
    void vscode.window.showInformationMessage('Kilo Remote: the server is not running.');
    return;
  }
  await vscode.env.openExternal(vscode.Uri.parse(`http://localhost:${state.port}`));
}

/** Deletes all device session tokens — the same as `npm start -- --reset`; works without the server too. */
async function resetSessions(): Promise<void> {
  const choice = await vscode.window.showWarningMessage('Kilo Remote: sign out all devices? Each device will need the PIN again.', { modal: true }, 'Sign Out');
  if (choice !== 'Sign Out') return;
  if (state.bridge) await state.bridge.resetSessions();
  else await resetSessionStore(defaultSessionsFile(), warn);
  output.appendLine('Device sessions signed out.');
  void vscode.window.showInformationMessage('Kilo Remote: device sessions signed out.');
}

/** Read-only probe of live Kilo servers (response shapes, event types) — output goes to the OutputChannel. */
async function runProbe(): Promise<void> {
  const seconds = readSettings().probeSeconds;
  output.show(true);
  output.appendLine(`— Kilo probe: listening for events for ${seconds} s —`);
  try {
    await probeAll(seconds, (line) => output.appendLine(line));
  } catch (error) {
    output.appendLine(`Probe: error ${errorText(error)}`);
  }
}

const COMMANDS: ReadonlyArray<readonly [string, () => Promise<unknown> | void]> = [
  ['kilo-remote.start', () => start(true)],
  ['kilo-remote.stop', () => stop(true)],
  ['kilo-remote.restart', () => restart()],
  ['kilo-remote.showPanel', () => showPanel()],
  ['kilo-remote.copyAddress', () => copyAddress()],
  ['kilo-remote.openInBrowser', () => openInBrowser()],
  ['kilo-remote.resetSessions', () => resetSessions()],
  ['kilo-remote.probe', () => runProbe()],
  ['kilo-remote.showLog', () => output.show()],
];

// ─── Activation ─────────────────────────────────────────────────────────────────

export async function activate(extensionContext: vscode.ExtensionContext): Promise<void> {
  context = extensionContext;
  output = vscode.window.createOutputChannel(OUTPUT_CHANNEL);
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  extensionContext.subscriptions.push(
    output,
    statusItem,
    ...COMMANDS.map(([command, handler]) => vscode.commands.registerCommand(command, handler)),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('kilo-remote')) void onSettingsChanged();
    }),
  );
  updateUi();
  statusItem.show();

  if (process.platform !== 'linux') {
    void vscode.window.showWarningMessage('Kilo Remote: `kilo serve` discovery reads /proc and works on Linux only. In a remote window the extension must run on the same side as Kilo Code.');
  }
  if (typeof AbortSignal.any !== 'function') {
    void vscode.window.showErrorMessage('Kilo Remote: the Node.js version in the internal process of this VS Code is too old (AbortSignal.any is required).');
    return;
  }
  const settings = readSettings();
  if (settings.autoStart && !(await stoppedManually())) await start(false);
}

/** The window is closing or reloading: the server stops without the marker — another window will take it over. */
export async function deactivate(): Promise<void> {
  await stop(false);
}
