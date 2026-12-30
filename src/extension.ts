/**
 * Расширение VS Code «Kilo Remote»: сервер моста работает внутри extension host — консоль не нужна.
 *
 * Расширение загружается в каждом окне VS Code, сервер же один на машину: окно, первым занявшее
 * порт, его и держит; остальные показывают «порт занят» и при `kilo-remote.autoStart` каждые
 * 10 секунд проверяют порт и подхватывают сервер, когда владелец исчез (окно закрыли,
 * перезагрузили). Явная остановка командой пишет время в `~/.config/kilo-remote/stopped.json`:
 * свежая метка (минута) означает «остановили намеренно» — другие окна сервер сами не поднимают.
 *
 * PIN и адреса — в панели (`kilo-remote.showPanel`), статус-баре и уведомлении при старте;
 * журнал — OutputChannel «Kilo Remote» (PIN в журнал не пишется). Обработчики `process.on`
 * здесь не регистрируются: процесс принадлежит VS Code, а не мосту.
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

/** Период проверки «не освободился ли порт» в окнах, ждущих своей очереди. */
const STANDBY_INTERVAL_MS = 10_000;
/** Таймаут проверки порта: в mirrored-режиме WSL закрытый порт может не отбивать соединение. */
const PORT_CHECK_TIMEOUT_MS = 2_000;
/** Метка явной остановки младше этого срока запрещает автозапуск в других окнах. */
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
  /** Пользователь остановил сервер — автозапуск запрещён до явной команды. */
  stoppedByUser: boolean;
  error: string | null;
}

const state: RuntimeState = { status: 'stopped', bridge: null, port: PORT, host: HOST, stoppedByUser: false, error: null };

let context: vscode.ExtensionContext;
let output: vscode.OutputChannel;
let statusItem: vscode.StatusBarItem;
let panel: vscode.WebviewPanel | null = null;
let standbyTimer: ReturnType<typeof setInterval> | null = null;

// ─── Настройки и вспомогательные ───────────────────────────────────────────────

/** Настройки `kilo-remote.*`; неверный порт или длительность зонда — значения по умолчанию. */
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

/** Адреса для телефона: LAN (отсортированы) и `localhost` последним. */
function addresses(): string[] {
  const list = lanAddresses().map((ip) => `http://${ip}:${state.port}`);
  list.push(`http://localhost:${state.port}`);
  return list;
}

/** Экземпляры для панели — только каталог и порт (пароль и pid в вебвью не уходят). */
function panelInstances(): PanelInstance[] {
  return (state.bridge?.instances() ?? []).map(({ directory, port }) => ({ directory, port }));
}

function stoppedFile(): string {
  return path.join(stateDir(), STOPPED_FILE);
}

/** Метка «остановили командой» — для окон, ждущих освобождения порта. */
async function markManualStop(): Promise<void> {
  const file = stoppedFile();
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ at: Date.now() }), 'utf8');
  } catch {
    // метка — только подсказка другим окнам; без неё они просто подхватят сервер сами
  }
}

async function clearManualStop(): Promise<void> {
  await rm(stoppedFile(), { force: true }).catch(() => undefined);
}

/** Остановлен ли сервер командой за последнюю минуту (в этом или другом окне). */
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

/** Свободен ли порт: соединение установилось — занят; ошибка или таймаут — свободен. */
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

// ─── Интерфейс: статус-бар и панель ─────────────────────────────────────────────

const STATUS_LABEL: Readonly<Record<BridgeStatus, string>> = {
  running: 'запущен',
  starting: 'запускается',
  stopped: 'остановлен',
  'port-busy': 'порт занят',
};

const STATUS_ICON: Readonly<Record<BridgeStatus, string>> = {
  running: '$(radio-tower)',
  starting: '$(sync~spin)',
  stopped: '$(circle-outline)',
  'port-busy': '$(warning)',
};

/** Пояснение к статусу для панели и подсказки статус-бара. */
function statusHint(): string {
  const elsewhere = 'Сервер Kilo Remote уже запущен в другом окне VS Code или процессом `npm start` — PIN и адрес там.';
  switch (state.status) {
    case 'running':
      return 'Откройте адрес на телефоне в той же сети и введите PIN.';
    case 'starting':
      return '';
    case 'stopped':
      return state.error ?? 'Сервер остановлен.';
    case 'port-busy':
      return readSettings().autoStart ? `${elsewhere} Когда он остановится, это окно подхватит сервер само.` : elsewhere;
  }
}

function tooltip(): vscode.MarkdownString {
  const lines: string[] = [`**Kilo Remote** — ${STATUS_LABEL[state.status]}`];
  if (state.status === 'running') {
    lines.push(...addresses(), `PIN: ${state.bridge?.pin ?? ''}`, `Экземпляры: ${describeInstances(state.bridge?.instances() ?? [])}`);
  } else if (state.status === 'port-busy') {
    lines.push(`http://localhost:${state.port}`, statusHint());
  } else if (state.error !== null) {
    lines.push(state.error);
  }
  lines.push(state.status === 'stopped' ? 'Клик — запустить' : 'Клик — панель');
  return new vscode.MarkdownString(lines.join('\n\n'));
}

/** Обновить статус-бар и открытую панель по текущему состоянию. */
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

/** Кнопки панели; из вебвью приходят только команды из `PANEL_COMMANDS`, адреса сверяются с показанными. */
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

// ─── Действия ───────────────────────────────────────────────────────────────────

function notifyStarted(): void {
  const first = addresses()[0] ?? `http://localhost:${state.port}`;
  void vscode.window.showInformationMessage(`Kilo Remote запущен — PIN ${state.bridge?.pin ?? ''}, ${first}`, 'Панель', 'Копировать адрес').then((choice) => {
    if (choice === 'Панель') showPanel();
    else if (choice === 'Копировать адрес') void copyAddress();
  });
}

/** Запустить сервер в этом окне; `manual` — по команде: открыть панель, а при занятом порте — предупреждение. */
async function start(manual: boolean): Promise<void> {
  if (state.status === 'running' || state.status === 'starting') return;
  const settings = readSettings();
  state.status = 'starting';
  state.error = null;
  state.port = settings.port;
  state.host = settings.host;
  updateUi();
  output.appendLine(`Запуск на ${settings.host}:${settings.port}…`);
  const result = await startBridge({
    port: settings.port,
    host: settings.host,
    publicDir: context.asAbsolutePath('public'),
    sessionsFile: defaultSessionsFile(),
    onError: (message, error) => output.appendLine(`${message} ${errorText(error)}`),
    warn,
    onInstances: (instances) => {
      output.appendLine(`Экземпляры: ${describeInstances(instances)}`);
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
    output.appendLine(`  Экземпляры   ${describeInstances(result.bridge.instances())}`);
    updateUi();
    if (manual) showPanel();
    else if (settings.notifyOnStart) notifyStarted();
    return;
  }
  state.error = result.error.message;
  output.appendLine(result.error.message);
  if (result.error.code === 'EADDRINUSE') {
    // другой владелец порта — другое окно или `npm start`; ждём освобождения, если включён автозапуск
    state.status = 'port-busy';
    if (settings.autoStart) scheduleStandby();
    if (manual) {
      void vscode.window.showWarningMessage(`Kilo Remote: порт ${settings.port} занят — сервер уже запущен в другом окне или процессе.`, 'Панель').then((choice) => {
        if (choice === 'Панель') showPanel();
      });
    }
  } else {
    state.status = 'stopped';
    void vscode.window.showErrorMessage(`Kilo Remote: ${result.error.message}`, 'Журнал').then((choice) => {
      if (choice === 'Журнал') output.show();
    });
  }
  updateUi();
}

/** Остановить сервер в этом окне; `manual` — по команде: ставится метка, чтобы другие окна не подняли сервер сами. */
async function stop(manual: boolean): Promise<void> {
  if (manual && state.status === 'port-busy') {
    void vscode.window.showInformationMessage('Kilo Remote: сервер запущен в другом окне VS Code или процессом `npm start` — остановите его там. Это окно больше не будет подхватывать сервер само.');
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
    output.appendLine('Kilo Remote остановлен.');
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

/** Порт освободился: запускаем сервер здесь, если его не остановили командой в другом окне. */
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
  output.appendLine('Порт освободился — запускаем сервер в этом окне.');
  await start(false);
}

/** Изменение настроек: другой порт/адрес — перезапуск; включение автозапуска — старт, если не останавливали командой. */
async function onSettingsChanged(): Promise<void> {
  const settings = readSettings();
  const endpointChanged = settings.port !== state.port || settings.host !== state.host;
  if (state.status === 'running' || state.status === 'port-busy') {
    if (endpointChanged) {
      output.appendLine('Настройки порта или адреса изменились — перезапуск.');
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

/** Скопировать адрес (или PIN из панели) в буфер обмена; без `text` — выбор из адресов LAN. */
async function copyAddress(text?: string): Promise<void> {
  let target: string | null = null;
  if (text !== undefined) {
    // копируем только то, что показала панель: PIN текущего запуска или один из адресов
    target = text === state.bridge?.pin || addresses().includes(text) ? text : null;
  } else {
    const lan = lanAddresses();
    if (lan.length === 0) target = `http://localhost:${state.port}`;
    else if (lan.length === 1) target = `http://${lan[0] ?? 'localhost'}:${state.port}`;
    else {
      const pick = await vscode.window.showQuickPick(lan.map((ip) => ({ label: `http://${ip}:${state.port}` })), {
        title: 'Адрес Kilo Remote для телефона',
        placeHolder: 'Выберите адрес сети, в которой находится телефон',
      });
      target = pick?.label ?? null;
    }
  }
  if (target === null) return;
  await vscode.env.clipboard.writeText(target);
  if (panel && text !== undefined) void panel.webview.postMessage({ type: 'copied', text });
  else vscode.window.setStatusBarMessage(`Kilo Remote: скопировано ${target}`, 3000);
}

async function openInBrowser(): Promise<void> {
  if (state.status !== 'running') {
    void vscode.window.showInformationMessage('Kilo Remote: сервер не запущен.');
    return;
  }
  await vscode.env.openExternal(vscode.Uri.parse(`http://localhost:${state.port}`));
}

/** Удалить все сессионные токены телефонов — то же, что `npm start -- --reset`, работает и без сервера. */
async function resetSessions(): Promise<void> {
  const choice = await vscode.window.showWarningMessage('Kilo Remote: удалить все сессии телефонов? Каждому телефону снова понадобится PIN.', { modal: true }, 'Удалить');
  if (choice !== 'Удалить') return;
  if (state.bridge) await state.bridge.resetSessions();
  else await resetSessionStore(defaultSessionsFile(), warn);
  output.appendLine('Сессии телефонов сброшены.');
  void vscode.window.showInformationMessage('Kilo Remote: сессии телефонов сброшены.');
}

/** Read-only зонд живых серверов Kilo (формы ответов, типы событий) — в OutputChannel. */
async function runProbe(): Promise<void> {
  const seconds = readSettings().probeSeconds;
  output.show(true);
  output.appendLine(`— зонд Kilo: события слушаем ${seconds} с —`);
  try {
    await probeAll(seconds, (line) => output.appendLine(line));
  } catch (error) {
    output.appendLine(`Зонд: ошибка ${errorText(error)}`);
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

// ─── Активация ──────────────────────────────────────────────────────────────────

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
    void vscode.window.showWarningMessage('Kilo Remote: обнаружение `kilo serve` читает /proc и работает только в Linux. В удалённом окне расширение должно работать на той же стороне, что и Kilo Code.');
  }
  if (typeof AbortSignal.any !== 'function') {
    void vscode.window.showErrorMessage('Kilo Remote: версия Node во внутреннем процессе этого VS Code слишком старая (нужен AbortSignal.any).');
    return;
  }
  const settings = readSettings();
  if (settings.autoStart && !(await stoppedManually())) await start(false);
}

/** Окно закрывается или перезагружается: сервер останавливается без метки — его подхватит другое окно. */
export async function deactivate(): Promise<void> {
  await stop(false);
}
