import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HOST, lanAddresses, parseArgs, PORT, stateDir } from '../src/config.ts';

test('parseArgs: defaults, environment variables, --port/--host/--reset', () => {
  assert.deepEqual(parseArgs([], {}), { reset: false, port: PORT, host: HOST });
  assert.deepEqual(parseArgs([], { PORT: '4190', HOST: '127.0.0.1' }), { reset: false, port: 4190, host: '127.0.0.1' });
  assert.equal(parseArgs([], { PORT: 'nonsense' }).port, PORT);
  assert.deepEqual(parseArgs(['--reset'], {}), { reset: true, port: PORT, host: HOST });
  assert.deepEqual(parseArgs(['--port', '4200'], {}), { reset: false, port: 4200, host: HOST });
  assert.equal(parseArgs(['--port', '-1'], {}).port, PORT, 'a negative port is ignored');
  assert.equal(parseArgs(['--port'], {}).port, PORT, 'without a value — the default');
  assert.deepEqual(parseArgs(['--host', '127.0.0.1', '--reset'], {}), { reset: true, port: PORT, host: '127.0.0.1' });
  assert.deepEqual(parseArgs(['--unknown', 'x'], {}), { reset: false, port: PORT, host: HOST });
});

test('lanAddresses: only IPv4 without loopback, in ascending order', () => {
  const addresses = lanAddresses({
    lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true, mac: '', cidr: '', netmask: '' }],
    wlan0: [
      { address: '192.168.3.50', family: 'IPv4', internal: false, mac: '', cidr: '', netmask: '' },
      { address: 'fe80::1', family: 'IPv6', internal: false, mac: '', cidr: '', netmask: '', scopeid: 0 },
    ],
    eth0: [{ address: '10.0.0.2', family: 'IPv4', internal: false, mac: '', cidr: '', netmask: '' }],
  });
  assert.deepEqual(addresses, ['10.0.0.2', '192.168.3.50']);
});

test('stateDir: XDG_CONFIG_HOME or ~/.config', () => {
  assert.equal(stateDir({ XDG_CONFIG_HOME: '/xdg' }), '/xdg/kilo-remote');
  assert.equal(stateDir({}).endsWith('/.config/kilo-remote'), true);
});
