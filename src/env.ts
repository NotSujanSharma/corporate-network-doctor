import * as fs from 'node:fs';
import * as path from 'node:path';
import { Platform, readText, tildify } from './platform';
import { CommandError, Setting, Stage } from './settings';

/**
 * Persistent user environment variables.
 *
 * macOS and Linux: the variables live in one file we own (~/.corporate-network-doctor/env.sh),
 * and each shell start-up file gets a three-line block that sources it. Removing the last
 * variable removes the file and the blocks. fish gets its own conf.d file.
 *
 * Windows: user environment variables (HKCU\Environment), set through .NET so that Explorer
 * and newly started programs see them.
 */

export const BEGIN = '# >>> corporate-network-doctor >>>';
export const END = '# <<< corporate-network-doctor <<<';

export function envFile(p: Platform): string {
  return path.join(p.dataDir, 'env.sh');
}

export function fishFile(p: Platform): string {
  return path.join(p.home, '.config', 'fish', 'conf.d', 'corporate-network-doctor.fish');
}

const shQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
const psQuote = (value: string) => `'${value.replace(/'/g, "''")}'`;

export function parseEnvFile(text: string | undefined): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const line of (text ?? '').split(/\r?\n/)) {
    const m = /^export ([A-Za-z_][A-Za-z0-9_]*)='((?:[^']|'\\'')*)'$/.exec(line);
    if (m) {
      vars[m[1]] = m[2].replace(/'\\''/g, "'");
    }
  }
  return vars;
}

function renderEnvFile(vars: Record<string, string>): string {
  return [
    '# Environment variables set by the Corporate Network Doctor extension for VS Code.',
    '# Change or undo them from VS Code (Network Doctor: Open Network Doctor); edits here are overwritten.',
    ...Object.keys(vars)
      .sort()
      .map((name) => `export ${name}=${shQuote(vars[name])}`),
    '',
  ].join('\n');
}

function renderFishFile(vars: Record<string, string>): string {
  return [
    '# Environment variables set by the Corporate Network Doctor extension for VS Code.',
    ...Object.keys(vars)
      .sort()
      .map((name) => `set -gx ${name} ${shQuote(vars[name]).replace(/'\\''/g, "\\'")}`),
    '',
  ].join('\n');
}

/** The shell start-up files that should source env.sh. */
export function startupFiles(p: Platform): string[] {
  const at = (name: string) => path.join(p.home, name);
  const exists = (name: string) => readText(at(name)) !== undefined;
  const shell = path.basename(p.env.SHELL ?? '');
  const files = ['.bashrc', '.bash_profile', '.profile', '.zshenv'].filter(exists);
  if ((shell === 'zsh' || exists('.zshrc')) && !files.includes('.zshenv')) {
    files.push('.zshenv');
  }
  if (shell === 'bash' && !files.some((f) => f.startsWith('.bash') || f === '.profile')) {
    files.push(p.os === 'darwin' ? '.bash_profile' : '.bashrc');
  }
  if (!files.length) {
    files.push('.profile');
  }
  return files.map(at);
}

function hookBlock(p: Platform): string {
  const file = envFile(p);
  const rel = path.relative(p.home, file);
  const ref = !rel.startsWith('..') && !path.isAbsolute(rel) ? `"$HOME/${rel.split(path.sep).join('/')}"` : shQuote(file);
  return `${BEGIN}\n[ -f ${ref} ] && . ${ref}\n${END}`;
}

export function withoutHook(text: string): string {
  const lines = text.split('\n');
  const start = lines.indexOf(BEGIN);
  const end = lines.indexOf(END, start);
  if (start === -1 || end === -1) {
    return text;
  }
  const before = lines.slice(0, start);
  // Also drop the blank line we added in front of the block.
  if (before.length && before[before.length - 1] === '') {
    before.pop();
  }
  return [...before, ...lines.slice(end + 1)].join('\n');
}

function withHook(text: string | undefined, block: string): string {
  if (text?.includes(BEGIN)) {
    return text;
  }
  const base = text ?? '';
  return `${base}${base && !base.endsWith('\n') ? '\n' : ''}${base ? '\n' : ''}${block}\n`;
}

/** Writes the managed set into env.sh, the fish file and the start-up hooks (Unix only). */
function stageUnixVars(p: Platform, stage: Stage, vars: Record<string, string>): void {
  const empty = Object.keys(vars).length === 0;
  stage.write(envFile(p), empty ? undefined : renderEnvFile(vars), 0o600);
  const fishDir = path.dirname(path.dirname(fishFile(p)));
  if (fs.existsSync(fishDir) || stage.read(fishFile(p)) !== undefined) {
    stage.write(fishFile(p), empty ? undefined : renderFishFile(vars));
  }
  const block = hookBlock(p);
  for (const file of startupFiles(p)) {
    const current = stage.read(file);
    if (empty) {
      if (current?.includes(BEGIN)) {
        // A start-up file that held only our block was created by us: remove it again.
        const rest = withoutHook(current);
        stage.write(file, rest.trim() ? rest : undefined);
      }
    } else {
      stage.write(file, withHook(current, block));
    }
  }
}

/** Windows user environment, read once per refresh. */
export class WindowsUserEnv {
  private cache?: Promise<Record<string, string>>;

  constructor(private readonly p: Platform) {}

  readAll(): Promise<Record<string, string>> {
    this.cache ??= this.p
      .exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "[Environment]::GetEnvironmentVariables('User') | ConvertTo-Json -Compress"], { timeoutMs: 30_000 })
      .then((r) => {
        try {
          return (JSON.parse(r.stdout || '{}') ?? {}) as Record<string, string>;
        } catch {
          return {};
        }
      });
    return this.cache;
  }

  invalidate(): void {
    this.cache = undefined;
  }
}

const windowsEnvs = new WeakMap<Platform, WindowsUserEnv>();

export function windowsUserEnv(p: Platform): WindowsUserEnv {
  let env = windowsEnvs.get(p);
  if (!env) {
    env = new WindowsUserEnv(p);
    windowsEnvs.set(p, env);
  }
  return env;
}

export class EnvSetting implements Setting {
  readonly id: string;
  readonly label: string;

  constructor(
    private readonly p: Platform,
    readonly name: string,
  ) {
    this.id = `env|${name}`;
    this.label = p.os === 'win32' ? `user environment variable ${name}` : `${name} in ${tildify(envFile(p), p.home)}`;
  }

  async read(stage?: Stage): Promise<string | undefined> {
    if (this.p.os === 'win32') {
      const all = await windowsUserEnv(this.p).readAll();
      const key = Object.keys(all).find((k) => k.toUpperCase() === this.name.toUpperCase());
      return key ? all[key] : undefined;
    }
    return parseEnvFile(stage ? stage.read(envFile(this.p)) : readText(envFile(this.p)))[this.name];
  }

  async stage(value: string | undefined, stage: Stage): Promise<void> {
    if (this.p.os === 'win32') {
      const script = `[Environment]::SetEnvironmentVariable(${psQuote(this.name)}, ${value === undefined ? '$null' : psQuote(value)}, 'User')`;
      stage.commands.push({
        display: value === undefined ? `Remove the user environment variable ${this.name}` : `Set the user environment variable ${this.name}=${value}`,
        run: async () => {
          const r = await this.p.exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: 60_000 });
          windowsUserEnv(this.p).invalidate();
          if (r.code !== 0) {
            throw new CommandError(`Could not set ${this.name}: ${r.stderr.trim() || `exit code ${r.code}`}`);
          }
        },
      });
      return;
    }
    const vars = parseEnvFile(stage.read(envFile(this.p)));
    if (value === undefined) {
      delete vars[this.name];
    } else {
      vars[this.name] = value;
    }
    stageUnixVars(this.p, stage, vars);
  }
}

/** The variables this extension manages right now, for VS Code terminals and tool tests. */
export async function managedVars(p: Platform, names: string[]): Promise<Record<string, string>> {
  if (p.os !== 'win32') {
    return parseEnvFile(readText(envFile(p)));
  }
  const vars: Record<string, string> = {};
  for (const name of names) {
    const value = await new EnvSetting(p, name).read();
    if (value !== undefined) {
      vars[name] = value;
    }
  }
  return vars;
}
