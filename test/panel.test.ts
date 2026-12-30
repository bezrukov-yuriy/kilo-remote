import { test } from 'node:test';
import assert from 'node:assert/strict';
import { panelHtml, parsePanelMessage } from '../src/panel.ts';
import type { PanelState } from '../src/panel.ts';

const RUNNING: PanelState = {
  status: 'running',
  pin: '123456',
  addresses: ['http://192.168.1.5:4180', 'http://localhost:4180'],
  port: 4180,
  instances: [{ directory: '/home/u/proj', port: 4096 }],
  hint: 'Open the access URL on a device',
  error: null,
};

test('panel: CSP with nonce, PIN in large digits, addresses with buttons, instances, actions', () => {
  const html = panelHtml(RUNNING, 'https://webview.example', 'nonce-abc');
  assert.match(html, /Content-Security-Policy" content="default-src 'none'; style-src https:\/\/webview\.example 'nonce-nonce-abc'; script-src 'nonce-nonce-abc'; base-uri 'none'; form-action 'none'"/);
  assert.match(html, /<style nonce="nonce-abc">/);
  assert.match(html, /<script nonce="nonce-abc">/);
  assert.doesNotMatch(html, /innerHTML/);

  assert.match(html, /class="status" data-status="running">Running — port 4180</);
  assert.match(html, /class="pin-value">123456</);
  assert.match(html, /class="pin-big">[\s\S]*███/);
  assert.match(html, /<button data-command="copy" class="secondary" data-text="123456">Copy PIN<\/button>/);
  assert.match(html, /<code>http:\/\/192\.168\.1\.5:4180<\/code><button data-command="copy" data-text="http:\/\/192\.168\.1\.5:4180">Copy<\/button><\/li>/);
  assert.match(html, /<button data-command="open" class="secondary" data-text="http:\/\/localhost:4180">Open in Browser<\/button>/);
  assert.equal((html.match(/data-command="open"/g) ?? []).length, 1, 'Open is only for localhost');

  assert.match(html, /<code>proj<\/code> <span class="muted" title="\/home\/u\/proj">127\.0\.0\.1:4096</);
  assert.match(html, /<p class="hint">Open the access URL on a device<\/p>/);
  for (const command of ['stop', 'restart', 'reset', 'log']) assert.match(html, new RegExp(`data-command="${command}"`));
  assert.doesNotMatch(html, /data-command="start"/);
});

test('panel: status drives the buttons; no PIN or addresses without the server', () => {
  const stopped = panelHtml({ ...RUNNING, status: 'stopped', pin: null, addresses: [], hint: 'The server is stopped.', error: 'Boom <test>' }, 'https://x', 'n');
  assert.match(stopped, /data-status="stopped">Stopped</);
  assert.match(stopped, /<button data-command="start">Start Server<\/button>/);
  assert.match(stopped, /<p class="hint">The server is stopped\.<\/p>/);
  assert.match(stopped, /<p class="error">Boom &lt;test&gt;<\/p>/);
  // no copy or stop buttons (the panel script mentions copy — so check the button tag)
  assert.doesNotMatch(stopped, /class="pin-value"|<button data-command="copy"|<button data-command="stop"|<test>/);

  const busy = panelHtml({ ...RUNNING, status: 'port-busy', pin: null, addresses: [] }, 'https://x', 'n');
  assert.match(busy, /data-status="port-busy">Port 4180 is busy</);
  assert.match(busy, /<button data-command="start">Retry Start<\/button>/);
  assert.doesNotMatch(busy, /class="pin-value"|<button data-command="stop"/);

  const starting = panelHtml({ ...RUNNING, status: 'starting', pin: null, addresses: [], hint: '' }, 'https://x', 'n');
  assert.match(starting, /data-status="starting">Starting…</);
  assert.doesNotMatch(starting, /class="hint"/);
  assert.doesNotMatch(starting, /<button data-command="start"|<button data-command="stop"|class="pin-value"/);
});

test('panel: texts are escaped; without instances there is a hint', () => {
  const html = panelHtml({ ...RUNNING, instances: [{ directory: '/x/<img src=x onerror=alert(1)>', port: 1 }], hint: '<b>&"' }, 'https://x', 'n" onload="x');
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /title="\/x\/&lt;img src=x onerror=alert\(1\)&gt;"/);
  assert.match(html, /<code>&lt;img src=x onerror=alert\(1\)&gt;<\/code>/);
  assert.match(html, /<p class="hint">&lt;b&gt;&amp;&quot;<\/p>/);
  assert.match(html, /<script nonce="n&quot; onload=&quot;x">/);

  const empty = panelHtml({ ...RUNNING, instances: [] }, 'https://x', 'n');
  assert.match(empty, /none found — open a VS Code window with the Kilo Code extension/);
});

test('parsePanelMessage: only known commands, text is optional', () => {
  assert.deepEqual(parsePanelMessage({ command: 'copy', text: 'http://localhost:4180' }), { command: 'copy', text: 'http://localhost:4180' });
  assert.deepEqual(parsePanelMessage({ command: 'stop' }), { command: 'stop' });
  assert.deepEqual(parsePanelMessage({ command: 'stop', text: '' }), { command: 'stop' });
  assert.equal(parsePanelMessage({ command: 'rm -rf' }), null);
  assert.equal(parsePanelMessage({ text: 'x' }), null);
  assert.equal(parsePanelMessage('stop'), null);
  assert.equal(parsePanelMessage(null), null);
});
