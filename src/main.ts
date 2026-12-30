/**
 * Вход моста для запуска из терминала: аргументы, баннер с PIN, обработчики процесса.
 * Сам запуск — `startBridge` (`bridge.ts`), им же пользуется расширение VS Code.
 *
 *   npm start                 — запустить мост (PIN печатается в терминал)
 *   npm start -- --reset      — удалить сессионные токены телефонов и выйти
 *   npm start -- --port 4190  — другой порт (или переменная PORT)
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
  console.log(`  Экземпляры   ${describeInstances(instances)}`);
  // строка с цифрами — рядом с «крупным» PIN: псевдографику в узком терминале или журнале легко прочесть неверно
  console.log(`  PIN (цифры)  ${pin}`);
  console.log('');
  console.log('  Ctrl+C — остановить. PIN не логируется и не сохраняется.');
  console.log('');
}

const args = parseArgs(process.argv.slice(2));
const sessionsFile = path.join(stateDir(), SESSIONS_FILE);

if (args.reset) {
  await resetSessionStore(sessionsFile);
  console.log(`Сессии телефонов сброшены (${sessionsFile}): при следующем входе понадобится PIN.`);
  process.exit(0);
}

const result = await startBridge({
  port: args.port,
  host: args.host,
  publicDir,
  sessionsFile,
  onInstances: (instances) => console.log(`Экземпляры: ${describeInstances(instances)}`),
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
    console.log('Kilo Remote остановлен.');
  })();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// Сервис долгоживущий: неожиданная ошибка журналируется, процесс продолжает работать
process.on('uncaughtException', (error) => {
  console.error(`Непойманная ошибка: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
});
process.on('unhandledRejection', (reason) => {
  console.error(`Необработанный отказ промиса: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`);
});
