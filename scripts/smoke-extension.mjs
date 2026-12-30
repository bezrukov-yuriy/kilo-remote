/**
 * Smoke check of the built extension bundle (`dist/extension.js`) under Node, without VS Code:
 * the `vscode` module is replaced by a mock (loader hook), the extension is activated with
 * auto-start, the server answers `/`, the panel shows the PIN, start/stop commands work, and
 * after `deactivate` the port is free and no explicit-stop marker is written.
 *
 *   npm run build && npm run smoke
 *
 * The real `/proc` is read (read-only): upstream connections to `kilo serve` are opened only
 * when a device subscribes to events; there are none here.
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

// isolated bridge state: the session file and the stop marker go into a temporary directory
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
    if (Date.now() > deadline) throw new Error(`Timed out waiting: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const runningPort = () => /:(\d+)$/.exec(mock.state.status?.text ?? '')?.[1];
const command = (id) => {
  const handler = mock.state.commands.get(id);
  if (!handler) throw new Error(`Command is not registered: ${id}`);
  return handler;
};

try {
  // a random high port and loopback only: do not interfere with a real bridge if one is running
  mock.state.config.port = 20000 + Math.floor(Math.random() * 20000);
  const context = { subscriptions: [], extensionPath: repoRoot, asAbsolutePath: (relative) => path.join(repoRoot, relative) };
  await extension.activate(context);
  assert.equal(mock.state.commands.size, 9, 'all commands registered');
  assert.equal(mock.state.status.shown, true, 'status bar item shown');

  await waitFor(() => runningPort() !== undefined, 'server auto-start');
  const port = Number(runningPort());
  const index = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(index.status, 200);
  assert.match(await index.text(), /<!doctype html/i);
  assert.match(mock.state.status.text, /\$\(radio-tower\) Kilo Remote :\d+/);
  const started = mock.state.messages.find((m) => m.kind === 'info' && /PIN \d{6}/.test(m.message));
  assert.ok(started, 'start notification with the PIN');
  assert.equal(mock.state.messages.some((m) => m.kind === 'error'), false, 'no errors');

  // panel: PIN and addresses in the HTML
  await command('kilo-remote.showPanel')();
  const panel = mock.state.panels.at(-1);
  const pin = /class="pin-value">(\d{6})</.exec(panel.webview.html)?.[1];
  assert.ok(pin, 'panel shows the PIN');
  assert.match(panel.webview.html, /http:\/\/localhost:\d+/);
  assert.match(panel.webview.html, /<script nonce="[A-Za-z0-9_-]+">/);
  assert.equal(panel.revealed, 1);

  // panel button "Copy PIN" → clipboard + button feedback
  await panel.onMessage({ command: 'copy', text: pin });
  assert.ok(mock.state.messages.some((m) => m.kind === 'clipboard' && m.message === pin), 'PIN copied');
  assert.deepEqual(panel.received, { type: 'copied', text: pin });
  // a foreign text from the webview is not copied
  await panel.onMessage({ command: 'copy', text: 'https://evil.example' });
  assert.equal(mock.state.messages.some((m) => m.kind === 'clipboard' && m.message.includes('evil')), false);
  await panel.onMessage({ command: 'rm -rf' });

  // stop by command: the port is free, the status bar offers "start"
  await command('kilo-remote.stop')();
  assert.equal(await isPortFree(port), true);
  assert.match(mock.state.status.text, /\$\(circle-outline\) Kilo Remote/);
  assert.equal(mock.state.status.command, 'kilo-remote.start');

  // start again by command: port from settings, the API requires the PIN
  await command('kilo-remote.start')();
  const secondPort = runningPort();
  assert.ok(secondPort !== undefined);
  assert.equal((await fetch(`http://127.0.0.1:${secondPort}/api/instances`)).status, 401, 'API requires the PIN');

  // deactivate: the server stops without the explicit-stop marker
  await extension.deactivate();
  assert.equal(await isPortFree(Number(secondPort)), true);
  const { access } = await import('node:fs/promises');
  await assert.rejects(access(path.join(stateRoot, 'kilo-remote', 'stopped.json')), 'no marker is written — another window takes over the server');
  await command('kilo-remote.showLog')();

  console.log(`OK: the bundle activates, the server answered on ports ${port} and ${secondPort}, commands and the panel work, deactivate frees the port.`);
} finally {
  await rm(stateRoot, { recursive: true, force: true });
}
