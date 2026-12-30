/**
 * Bridge entry point for running from a terminal: arguments, the banner with the PIN, process handlers.
 * The start itself is `startBridge` (`bridge.ts`); the VS Code extension uses it too.
 *
 *   npm start                 — start the bridge (the PIN is printed to the terminal)
 *   npm start -- --reset      — delete all device session tokens and exit
 *   npm start -- --port 4190  — a different port (or the PORT variable)
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeInstances, resetSessionStore, startBridge } from './bridge.ts';
import { lanAddresses, parseArgs, SESSIONS_FILE, stateDir } from './config.ts';
import type { Instance } from './discover.ts';
import { bigPin } from './pin.ts';

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

function printBanner(port: number, pin: string, instances: readonly Instance[]): void {
  console.log('');
  console.log('  Kilo Remote');
  for (const address of lanAddresses()) console.log(`  http://${address}:${port}`);
  console.log(`  http://localhost:${port}`);
  console.log('');
  console.log('  PIN');
  for (const row of bigPin(pin)) console.log(`  ${row}`);
  console.log('');
  console.log(`  Instances    ${describeInstances(instances)}`);
  // the digits line — next to the "large" PIN: the ASCII art is easy to misread in a narrow terminal or a log
  console.log(`  PIN (digits) ${pin}`);
  console.log('');
  console.log('  Ctrl+C to stop. The PIN is neither logged nor saved.');
  console.log('');
}

const args = parseArgs(process.argv.slice(2));
const sessionsFile = path.join(stateDir(), SESSIONS_FILE);

if (args.reset) {
  await resetSessionStore(sessionsFile);
  console.log(`All devices are signed out (${sessionsFile}): the PIN will be required on the next sign-in.`);
  process.exit(0);
}

const result = await startBridge({
  port: args.port,
  host: args.host,
  publicDir,
  sessionsFile,
  onInstances: (instances) => console.log(`Instances: ${describeInstances(instances)}`),
});
if (!result.ok) {
  console.error(result.error.message);
  process.exit(1);
}
const bridge = result.bridge;
printBanner(bridge.port, bridge.pin, bridge.instances());

let stopping = false;
function shutdown(): void {
  if (stopping) return;
  stopping = true;
  void (async () => {
    await bridge.stop();
    console.log('Kilo Remote stopped.');
  })();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// The service is long-lived: an unexpected error is logged, the process keeps running
process.on('uncaughtException', (error) => {
  console.error(`Uncaught error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
});
process.on('unhandledRejection', (reason) => {
  console.error(`Unhandled promise rejection: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`);
});
