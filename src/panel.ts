/**
 * Панель расширения «Kilo Remote»: статус, PIN крупно, адреса для телефона (кнопки «Копировать»
 * и «Открыть»), экземпляры `kilo serve`, действия. HTML без зависимостей; стили — переменные
 * темы VS Code.
 *
 * Чистая функция: `vscode` не импортируется, поэтому проверяется тестами под Node. Инлайн-скрипт —
 * только с nonce (CSP вебвью), DOM без innerHTML: кнопки шлют команды расширению через
 * `vscode.postMessage`, расширение отвечает `{ type: 'copied', text }` для отметки на кнопке.
 * В HTML подставляются только экранированные строки; пароль экземпляра в состояние не попадает.
 */
import { bigPin } from './pin.ts';

export type BridgeStatus = 'stopped' | 'starting' | 'running' | 'port-busy';

/** Экземпляр `kilo serve` для показа — без pid и пароля. */
export interface PanelInstance {
  directory: string;
  port: number;
}

export interface PanelState {
  status: BridgeStatus;
  /** PIN текущего запуска; вне `running` — null. */
  pin: string | null;
  /** Адреса для телефона: LAN первыми, `localhost` последним. */
  addresses: string[];
  port: number;
  /** Экземпляры последнего сканирования `/proc`. */
  instances: readonly PanelInstance[];
  /** Пояснение к статусу (что делать дальше). */
  hint: string | null;
  /** Текст последней ошибки запуска. */
  error: string | null;
}

/** Команда кнопки панели → расширение. `text` — адрес или PIN для `copy`/`open`. */
export interface PanelMessage {
  command: 'start' | 'stop' | 'restart' | 'reset' | 'open' | 'copy' | 'log';
  text?: string;
}

export const PANEL_COMMANDS: ReadonlySet<string> = new Set<PanelMessage['command']>(['start', 'stop', 'restart', 'reset', 'open', 'copy', 'log']);

/** Экранирование HTML-текста и значений атрибутов. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

/** Понятное сообщение вебвью или null (данные вебвью недоверенные — форма проверяется). */
export function parsePanelMessage(value: unknown): PanelMessage | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const command = record['command'];
  if (typeof command !== 'string' || !PANEL_COMMANDS.has(command)) return null;
  const text = record['text'];
  return typeof text === 'string' && text ? { command: command as PanelMessage['command'], text } : { command: command as PanelMessage['command'] };
}

function directoryName(directory: string): string {
  const parts = directory.split('/');
  return parts.at(-1) || directory;
}

const STYLE = `
body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); padding: 0 1.5rem 2rem; max-width: 42rem; margin: 0 auto; }
h1 { font-size: 1.5rem; font-weight: 600; margin: 1.25rem 0 .25rem; }
h2 { font-size: .8rem; font-weight: 600; text-transform: uppercase; letter-spacing: .05em; color: var(--vscode-descriptionForeground); margin: 1.5rem 0 .4rem; }
p { margin: .3rem 0; }
.status { font-weight: 600; }
.status[data-status='running'] { color: var(--vscode-testing-iconPassed); }
.status[data-status='port-busy'] { color: var(--vscode-editorWarning-foreground); }
.status[data-status='stopped'], .status[data-status='starting'] { color: var(--vscode-descriptionForeground); }
.hint, .muted { color: var(--vscode-descriptionForeground); font-size: .9em; }
.error { color: var(--vscode-errorForeground); white-space: pre-wrap; }
.pin-value { font-family: var(--vscode-editor-font-family); font-size: 2rem; letter-spacing: .3em; margin-top: .25rem; }
.pin-big { font-family: var(--vscode-editor-font-family); font-size: .85rem; line-height: 1.15; margin: .5rem 0 .6rem; }
code { font-family: var(--vscode-editor-font-family); background: var(--vscode-textCodeBlock-background); padding: .1rem .4rem; border-radius: 3px; }
ul { list-style: none; padding: 0; margin: 0; }
li { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; padding: .3rem 0; }
li code { flex: 1 1 auto; }
button { font: inherit; color: var(--vscode-button-foreground); background: var(--vscode-button-background); border: none; border-radius: 3px; padding: .35rem .8rem; cursor: pointer; }
button:hover { background: var(--vscode-button-hoverBackground); }
button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
.actions { display: flex; flex-wrap: wrap; gap: .5rem; margin-top: 1.5rem; }
`;

const SCRIPT = `
(function () {
  const vscode = acquireVsCodeApi();
  for (const button of document.querySelectorAll('button[data-command]')) {
    button.addEventListener('click', () => {
      vscode.postMessage({ command: button.dataset.command, text: button.dataset.text || null });
    });
  }
  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || data.type !== 'copied' || typeof data.text !== 'string') return;
    for (const button of document.querySelectorAll('button[data-command="copy"]')) {
      if (button.dataset.text !== data.text) continue;
      const label = button.textContent;
      button.textContent = 'Скопировано';
      setTimeout(() => { button.textContent = label; }, 1500);
    }
  });
})();
`;

function button(command: PanelMessage['command'], label: string, extra: { text?: string; secondary?: boolean } = {}): string {
  const classes = extra.secondary ? ' class="secondary"' : '';
  const text = extra.text === undefined ? '' : ` data-text="${escapeHtml(extra.text)}"`;
  return `<button data-command="${command}"${classes}${text}>${escapeHtml(label)}</button>`;
}

function sectionPin(state: PanelState): string {
  if (state.status !== 'running' || state.pin === null) return '';
  const big = bigPin(state.pin).map((row) => escapeHtml(row)).join('\n');
  return `
<section>
  <h2>PIN</h2>
  <div class="pin-value">${escapeHtml(state.pin)}</div>
  <pre class="pin-big">${big}</pre>
  ${button('copy', 'Копировать PIN', { text: state.pin, secondary: true })}
  <p class="hint">PIN новый при каждом запуске. Телефоны, уже вошедшие, остаются в системе 30 дней.</p>
</section>`;
}

function sectionAddresses(state: PanelState): string {
  if (state.status !== 'running') return '';
  const items = state.addresses.map((address) => {
    const local = address.includes('localhost');
    return `<li><code>${escapeHtml(address)}</code>${button('copy', 'Копировать', { text: address })}${local ? button('open', 'Открыть в браузере', { text: address, secondary: true }) : ''}</li>`;
  });
  return `
<section>
  <h2>Адрес для телефона</h2>
  <p class="hint">Телефон — в той же сети; открывать по IP или имени хоста, не по localhost.</p>
  <ul>${items.join('')}</ul>
</section>`;
}

function sectionInstances(state: PanelState): string {
  const list = state.instances.map((instance) => `<li><code>${escapeHtml(directoryName(instance.directory))}</code> <span class="muted" title="${escapeHtml(instance.directory)}">127.0.0.1:${instance.port}</span></li>`);
  const body = list.length > 0 ? `<ul>${list.join('')}</ul>` : '<p class="hint">не найдены — откройте окно VS Code с расширением Kilo Code</p>';
  return `
<section>
  <h2>Экземпляры Kilo</h2>
  ${body}
</section>`;
}

function sectionActions(state: PanelState): string {
  const primary: string[] = [];
  if (state.status === 'stopped') primary.push(button('start', 'Запустить сервер'));
  if (state.status === 'running') primary.push(button('stop', 'Остановить'), button('restart', 'Перезапустить — новый PIN', { secondary: true }));
  if (state.status === 'port-busy') primary.push(button('start', 'Повторить запуск'));
  const always = [button('reset', 'Сбросить сессии телефонов', { secondary: true }), button('log', 'Журнал', { secondary: true })];
  return `
<div class="actions">${[...primary, ...always].join('')}</div>`;
}

/** HTML панели: `cspSource` — `webview.cspSource` (стили VS Code), `nonce` — свежий для каждой отрисовки. */
export function panelHtml(state: PanelState, cspSource: string, nonce: string): string {
  const statusText: Readonly<Record<BridgeStatus, string>> = {
    running: `Запущен — порт ${state.port}`,
    starting: 'Запускается…',
    stopped: 'Остановлен',
    'port-busy': `Порт ${state.port} занят`,
  };
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${escapeHtml(cspSource)} 'nonce-${escapeHtml(nonce)}'; script-src 'nonce-${escapeHtml(nonce)}'; base-uri 'none'; form-action 'none'">
<title>Kilo Remote</title>
<style nonce="${escapeHtml(nonce)}">${STYLE}</style>
</head>
<body>
<h1>Kilo Remote</h1>
<p class="status" data-status="${state.status}">${statusText[state.status]}</p>
${state.hint ? `<p class="hint">${escapeHtml(state.hint)}</p>` : ''}
${state.error === null ? '' : `<p class="error">${escapeHtml(state.error)}</p>`}
${sectionPin(state)}
${sectionAddresses(state)}
${sectionInstances(state)}
${sectionActions(state)}
<script nonce="${escapeHtml(nonce)}">${SCRIPT}</script>
</body>
</html>
`;
}
