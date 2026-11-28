import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export type OsName = 'win32' | 'darwin' | 'linux';

export interface ExecOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  input?: string;
  timeoutMs?: number;
}

export interface ExecResult {
  /** Exit code, or null when the process was killed. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** The program is not installed (not on PATH). */
  notFound: boolean;
  timedOut: boolean;
}

/** Everything that touches the machine goes through this, so tests can point it at a temporary home. */
export interface Platform {
  os: OsName;
  home: string;
  /** Environment of this process (VS Code's, in the extension). */
  env: NodeJS.ProcessEnv;
  /** Where the bundle, the managed environment file and the change journal live. */
  dataDir: string;
  which(command: string, env?: NodeJS.ProcessEnv): string | undefined;
  exec(command: string, args: string[], options?: ExecOptions): Promise<ExecResult>;
}

export const DATA_DIR_NAME = '.corporate-network-doctor';

function osName(): OsName {
  return process.platform === 'win32' || process.platform === 'darwin' ? process.platform : 'linux';
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Finds a program on PATH, including Windows .exe/.cmd shims. Absolute paths are checked as they are. */
export function findOnPath(command: string, env: NodeJS.ProcessEnv, platform: OsName): string | undefined {
  const exts = platform === 'win32' ? ['', ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => e.toLowerCase())] : [''];
  const candidates = path.isAbsolute(command) ? [command] : (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, command));
  for (const base of candidates) {
    for (const ext of exts) {
      // On Windows an extensionless file (a Unix shell script in Git's bin folder) cannot be started.
      if (platform === 'win32' && ext === '' && !path.extname(base)) {
        continue;
      }
      if (isFile(base + ext)) {
        return base + ext;
      }
    }
  }
  return undefined;
}

/** Quotes one argument for cmd.exe, for .cmd and .bat shims (npm, yarn, az, gcloud). */
export function quoteForCmd(arg: string): string {
  if (arg && !/[\s"&|<>^%()!]/.test(arg)) {
    return arg;
  }
  return `"${arg.replace(/"/g, '""').replace(/%/g, '"^%"')}"`;
}

/** Runs a program without a shell (cmd.exe only for Windows .cmd/.bat shims), with a timeout. Never throws. */
export function execProgram(platform: OsName, resolved: string | undefined, args: string[], options: ExecOptions = {}): Promise<ExecResult> {
  if (!resolved) {
    return Promise.resolve({ code: null, stdout: '', stderr: '', notFound: true, timedOut: false });
  }
  const viaCmd = platform === 'win32' && /\.(cmd|bat)$/i.test(resolved);
  const file = viaCmd ? (options.env?.ComSpec ?? process.env.ComSpec ?? 'cmd.exe') : resolved;
  const argv = viaCmd ? ['/d', '/s', '/c', `"${[resolved, ...args].map(quoteForCmd).join(' ')}"`] : args;
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const finish = (result: ExecResult) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(result);
      }
    };
    const child = spawn(file, argv, {
      env: options.env ?? process.env,
      cwd: options.cwd,
      windowsHide: true,
      windowsVerbatimArguments: viaCmd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, options.timeoutMs ?? 60_000);
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('error', (err: NodeJS.ErrnoException) =>
      finish({ code: null, stdout, stderr: stderr || err.message, notFound: err.code === 'ENOENT', timedOut }),
    );
    child.on('close', (code) => finish({ code: timedOut ? null : code, stdout, stderr, notFound: false, timedOut }));
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input ?? '');
  });
}

/**
 * `os` decides where configuration goes (tests can choose another system's conventions);
 * finding and starting programs always follows the system this actually runs on.
 */
export function createPlatform(overrides: Partial<Pick<Platform, 'os' | 'home' | 'env' | 'dataDir'>> = {}): Platform {
  const host = osName();
  const home = overrides.home ?? os.homedir();
  const env = overrides.env ?? process.env;
  return {
    os: overrides.os ?? host,
    home,
    env,
    dataDir: overrides.dataDir ?? path.join(home, DATA_DIR_NAME),
    which: (command, lookupEnv = env) => findOnPath(command, lookupEnv, host),
    exec: (command, args, options = {}) => execProgram(host, findOnPath(command, options.env ?? env, host), args, { ...options, env: options.env ?? env }),
  };
}

/** Shows a path with the home directory as ~, for previews and messages. */
export function tildify(file: string, home: string): string {
  const rel = path.relative(home, file);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? `~${path.sep}${rel}` : file;
}

export function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}
