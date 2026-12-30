/**
 * Bridge settings: port and address, state directory, command-line arguments, LAN addresses.
 */
import { homedir, networkInterfaces } from 'node:os';
import path from 'node:path';

export const PORT = 4180;
export const HOST = '0.0.0.0';
export const SESSIONS_FILE = 'sessions.json';

/** `~/.config/kilo-remote/` — `XDG_CONFIG_HOME` is honored. */
export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env['XDG_CONFIG_HOME'] ?? path.join(homedir(), '.config');
  return path.join(base, 'kilo-remote');
}

export interface Args {
  /** `--reset`: delete all session tokens. */
  reset: boolean;
  port: number;
  host: string;
}

/** Arguments: `--reset`, `--port <n>`, `--host <address>`; the `PORT`, `HOST` variables are the defaults. */
export function parseArgs(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Args {
  const envPort = Number(env['PORT']);
  const args: Args = {
    reset: false,
    port: Number.isInteger(envPort) && envPort > 0 ? envPort : PORT,
    host: env['HOST'] ?? HOST,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = argv[i + 1];
    if (arg === '--reset') args.reset = true;
    else if (arg === '--port' && value !== undefined && Number.isInteger(Number(value)) && Number(value) > 0) {
      args.port = Number(value);
      i += 1;
    } else if (arg === '--host' && value !== undefined) {
      args.host = value;
      i += 1;
    }
  }
  return args;
}

/** IPv4 addresses of this computer on the local network (loopback excluded) — for the hint in the terminal. */
export function lanAddresses(interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces()): string[] {
  const out: string[] = [];
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) out.push(entry.address);
    }
  }
  return out.sort();
}
