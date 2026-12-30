import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  authorizationHeader,
  createRegistry,
  isKiloServe,
  listenPorts,
  parseCmdline,
  parseEnviron,
  scanInstances,
  socketInode,
  withDirectory,
} from '../src/discover.ts';

const NET_TCP = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:0CEA 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12541 1 0000000000000000 100 0 0 10 0
   1: 0100007F:1000 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 16784 1 0000000000000000 100 0 0 10 0
   2: 0100007F:1001 00000000:0000 01 0000000000000000 00:00000000 00000000  1000        0 17021 1 0000000000000000 20 4 30 10 -1
   3: 0100007F:223D 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 16283 1 0000000000000000 100 0 0 10 0
`;

test('parseCmdline: arguments are NUL-separated, trailing NUL is dropped', () => {
  assert.deepEqual(parseCmdline('/x/bin/kilo\0serve\0--port\0'), ['/x/bin/kilo', 'serve', '--port']);
  assert.deepEqual(parseCmdline(''), []);
});

test('isKiloServe: needs the serve subcommand and a kilo executable', () => {
  assert.equal(isKiloServe(['/x/bin/kilo', 'serve', '--port', '0'], '/x/kilocode.kilo-code-7.11.3-linux-x64/bin/kilo'), true);
  assert.equal(isKiloServe(['/x/bin/kilo', 'serve'], '/usr/bin/bash'), false, 'exe is not kilo');
  assert.equal(isKiloServe(['/bin/bash', '-c', 'kilo serve'], '/usr/bin/bash'), false, 'substring in arguments');
  assert.equal(isKiloServe(['/x/bin/kilo', 'run'], '/x/bin/kilo'), false);
  assert.equal(isKiloServe([], '/x/bin/kilo'), false);
});

test('parseEnviron: NAME=value entries', () => {
  const env = parseEnviron('HOME=/home/u\0KILO_SERVER_PASSWORD=s3cret\0KILO_CLIENT=vscode\0');
  assert.equal(env['KILO_SERVER_PASSWORD'], 's3cret');
  assert.equal(env['KILO_CLIENT'], 'vscode');
  assert.deepEqual(parseEnviron('=noname\0'), {});
});

test('socketInode: only socket:[N]', () => {
  assert.equal(socketInode('socket:[16784]'), '16784');
  assert.equal(socketInode('pipe:[123]'), null);
  assert.equal(socketInode('/dev/null'), null);
});

test('listenPorts: only LISTEN (0A) and only the given inodes; tcp and tcp6', () => {
  const ports = listenPorts(NET_TCP, new Set(['16784', '17021', '999']));
  assert.deepEqual(ports, [4096]);
  const tcp6 = `  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000000000000:1054 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 555 1
`;
  assert.deepEqual(listenPorts(tcp6, new Set(['555'])), [4180]);
  assert.deepEqual(listenPorts(NET_TCP, new Set()), []);
});

test('authorizationHeader / withDirectory', () => {
  assert.equal(authorizationHeader('pw'), `Basic ${Buffer.from('kilo:pw').toString('base64')}`);
  assert.equal(withDirectory('/session', '/home/u/project'), '/session?directory=%2Fhome%2Fu%2Fproject');
  // non-ASCII directory names must be percent-encoded byte-wise
  assert.equal(withDirectory('/session', '/home/u/projekt-ü'), '/session?directory=%2Fhome%2Fu%2Fprojekt-%C3%BC');
});

async function makeProc(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'kilo-remote-proc-'));
  const proc = path.join(root, 'proc');
  await mkdir(path.join(proc, 'net'), { recursive: true });
  await writeFile(path.join(proc, 'net', 'tcp'), NET_TCP);
  await writeFile(path.join(proc, 'net', 'tcp6'), '');

  async function process(pid: string, entries: Record<string, string>, links: Record<string, string>, fds: Record<string, string>): Promise<string> {
    const dir = path.join(proc, pid);
    await mkdir(path.join(dir, 'fd'), { recursive: true });
    for (const [name, content] of Object.entries(entries)) await writeFile(path.join(dir, name), content);
    for (const [name, target] of Object.entries(links)) await symlink(target, path.join(dir, name));
    for (const [fd, target] of Object.entries(fds)) await symlink(target, path.join(dir, 'fd', fd));
    return dir;
  }

  // a real instance: port 4096, inode 16784
  await process('1035', { cmdline: '/x/kilocode.kilo-code-7.11.3-linux-x64/bin/kilo\0serve\0--port\0', environ: 'HOME=/h\0KILO_SERVER_PASSWORD=secret\0KILO_PARENT_PID=900\0' },
    { exe: '/x/kilocode.kilo-code-7.11.3-linux-x64/bin/kilo', cwd: '/home/u/proj' }, { '14': 'socket:[16784]', '1': 'pipe:[1]' });
  // second instance — random port 3306 (0x0CEA), inode 12541
  await process('2000', { cmdline: '/x/kilocode.kilo-code-7.11.3-linux-x64/bin/kilo\0serve\0--port\0', environ: 'KILO_SERVER_PASSWORD=second\0' },
    { exe: '/x/kilocode.kilo-code-7.11.3-linux-x64/bin/kilo', cwd: '/home/u/other' }, { '3': 'socket:[12541]' });
  // bash with "kilo serve" in its arguments — not an instance
  await process('3000', { cmdline: '/bin/bash\0-c\0kilo serve\0' }, { exe: '/usr/bin/bash', cwd: '/home/u' }, {});
  // kilo serve without a password — not an instance
  await process('4000', { cmdline: '/x/bin/kilo\0serve\0' }, { exe: '/x/bin/kilo', cwd: '/home/u' }, { '1': 'socket:[16784]' });
  // kilo serve without a listening socket — not an instance
  await process('5000', { cmdline: '/x/bin/kilo\0serve\0', environ: 'KILO_SERVER_PASSWORD=x\0' }, { exe: '/x/bin/kilo', cwd: '/home/u' }, { '1': 'socket:[17021]' });
  // a foreign process unreadable environ: emulate it as a directory without cmdline
  await mkdir(path.join(proc, '6000'));
  return proc;
}

test('scanInstances: finds every kilo serve with a password and port, discards the rest', async () => {
  const proc = await makeProc();
  try {
    const found = await scanInstances({ procRoot: proc });
    assert.deepEqual(found, [
      { pid: 1035, port: 4096, password: 'secret', directory: '/home/u/proj' },
      { pid: 2000, port: 3306, password: 'second', directory: '/home/u/other' },
    ]);
  } finally {
    await rm(proc, { recursive: true, force: true });
  }
});

test('createRegistry: cache, rescan on a miss, instance set change notifies subscribers', async () => {
  const proc = await makeProc();
  const checks: string[] = [];
  // fetch is not needed: health is not called in byDirectory
  const registry = createRegistry({ procRoot: proc, rescanIntervalMs: 0, fetchImpl: async (input) => { checks.push(String(input)); return new Response('{}'); } });
  try {
    const first = await registry.refresh();
    assert.equal(first.length, 2);
    assert.equal((await registry.byDirectory('/home/u/proj'))?.port, 4096);
    assert.equal(await registry.byDirectory('/nope'), null);
    assert.equal(registry.current().length, 2);

    // a third instance appears — byDirectory finds it after a rescan
    const dir = path.join(proc, '7000');
    await mkdir(path.join(dir, 'fd'), { recursive: true });
    await writeFile(path.join(dir, 'cmdline'), '/x/bin/kilo\0serve\0');
    await writeFile(path.join(dir, 'environ'), 'KILO_SERVER_PASSWORD=third\0');
    await symlink('/x/bin/kilo', path.join(dir, 'exe'));
    await symlink('/home/u/third', path.join(dir, 'cwd'));
    await symlink('socket:[16283]', path.join(dir, 'fd', '5'));
    const changes: number[] = [];
    registry.onChange((instances) => changes.push(instances.length));
    assert.equal((await registry.byDirectory('/home/u/third'))?.port, 8765);
    assert.deepEqual(changes, [3]);
    assert.equal(registry.current().length, 3);

    const listed = await registry.list();
    assert.deepEqual(listed.sort((a, b) => a.directory.localeCompare(b.directory)), [
      { directory: '/home/u/other', alive: true },
      { directory: '/home/u/proj', alive: true },
      { directory: '/home/u/third', alive: true },
    ]);
    assert.equal(checks.length, 3, 'health is called for every instance');
  } finally {
    registry.close();
    await rm(proc, { recursive: true, force: true });
  }
});
