/**
 * Smoke-проверка собранного бандла расширения (`dist/extension.js`) под Node, без VS Code:
 * модуль `vscode` подменяется моком (loader-hook), расширение активируется с автозапуском,
 * сервер отвечает на `/`, панель показывает PIN, команды старт/стоп работают, после
 * `deactivate` порт свободен и метка явной остановки не ставится.
 *
 *   npm run build && npm run smoke
 *
 * `/proc` читается настоящий (только чтение): upstream-соединения к `kilo serve` открываются
 * лишь при подписке телефона на события, здесь их нет.
 */
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { register } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

// изолированное состояние моста: файл сессий и метка остановки уходят во временный каталог
const stateRoot = await mkdtemp(path.join(tmpdir(), 'kilo-remote-smoke-'));
process.env.XDG_CONFIG_HOME = stateRoot;

register('./vscode-mock-loader.mjs', import.meta.url);
const mock = await import('./vscode-mock.mjs');
const extension = await import('../dist/extension.js');

function isPortFree(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    const finish = (free) => {
      socket.destroy();
      resolve(free);
    };
    socket.setTimeout(2000, () => finish(true));
    socket.once('connect', () => finish(false));
    socket.once('error', () => finish(true));
  });
}

async function waitFor(condition, what) {
  const deadline = Date.now() + 5000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`Не дождались: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const runningPort = () => /:(\d+)$/.exec(mock.state.status?.text ?? '')?.[1];
const command = (id) => {
  const handler = mock.state.commands.get(id);
  if (!handler) throw new Error(`Команда не зарегистрирована: ${id}`);
  return handler;
};

try {
  // случайный высокий порт и только loopback: не мешаем настоящему мосту, если он запущен
  mock.state.config.port = 20000 + Math.floor(Math.random() * 20000);
  const context = { subscriptions: [], extensionPath: repoRoot, asAbsolutePath: (relative) => path.join(repoRoot, relative) };
  await extension.activate(context);
  assert.equal(mock.state.commands.size, 9, 'все команды зарегистрированы');
  assert.equal(mock.state.status.shown, true, 'элемент статус-бара показан');

  await waitFor(() => runningPort() !== undefined, 'автозапуск сервера');
  const port = Number(runningPort());
  const index = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(index.status, 200);
  assert.match(await index.text(), /<!doctype html/i);
  assert.match(mock.state.status.text, /\$\(radio-tower\) Kilo Remote :\d+/);
  const started = mock.state.messages.find((m) => m.kind === 'info' && /PIN \d{6}/.test(m.message));
  assert.ok(started, 'уведомление о запуске с PIN');
  assert.equal(mock.state.messages.some((m) => m.kind === 'error'), false, 'ошибок нет');

  // панель: PIN и адреса в HTML
  await command('kilo-remote.showPanel')();
  const panel = mock.state.panels.at(-1);
  const pin = /class="pin-value">(\d{6})</.exec(panel.webview.html)?.[1];
  assert.ok(pin, 'панель показывает PIN');
  assert.match(panel.webview.html, /http:\/\/localhost:\d+/);
  assert.match(panel.webview.html, /<script nonce="[A-Za-z0-9_-]+">/);
  assert.equal(panel.revealed, 1);

  // кнопка панели «Копировать PIN» → буфер обмена + отметка кнопке
  await panel.onMessage({ command: 'copy', text: pin });
  assert.ok(mock.state.messages.some((m) => m.kind === 'clipboard' && m.message === pin), 'PIN скопирован');
  assert.deepEqual(panel.received, { type: 'copied', text: pin });
  // чужой текст из вебвью не копируется
  await panel.onMessage({ command: 'copy', text: 'https://evil.example' });
  assert.equal(mock.state.messages.some((m) => m.kind === 'clipboard' && m.message.includes('evil')), false);
  await panel.onMessage({ command: 'rm -rf' });

  // остановка командой: порт свободен, в статус-баре «запустить»
  await command('kilo-remote.stop')();
  assert.equal(await isPortFree(port), true);
  assert.match(mock.state.status.text, /\$\(circle-outline\) Kilo Remote/);
  assert.equal(mock.state.status.command, 'kilo-remote.start');

  // повторный запуск командой: порт из настроек, API требует PIN
  await command('kilo-remote.start')();
  const secondPort = runningPort();
  assert.ok(secondPort !== undefined);
  assert.equal((await fetch(`http://127.0.0.1:${secondPort}/api/instances`)).status, 401, 'API требует PIN');

  // deactivate: сервер останавливается без метки явной остановки
  await extension.deactivate();
  assert.equal(await isPortFree(Number(secondPort)), true);
  const { access } = await import('node:fs/promises');
  await assert.rejects(access(path.join(stateRoot, 'kilo-remote', 'stopped.json')), 'метку не ставим — другое окно подхватит сервер');
  await command('kilo-remote.showLog')();

  console.log(`OK: бандл активируется, сервер отвечал на портах ${port} и ${secondPort}, команды и панель работают, deactivate освобождает порт.`);
} finally {
  await rm(stateRoot, { recursive: true, force: true });
}
