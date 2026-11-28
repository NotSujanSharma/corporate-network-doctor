import * as fs from 'node:fs';
import * as path from 'node:path';
import { ConfigFormat, getKey, setKey } from './configFile';
import { Platform, readText, tildify } from './platform';

/** A program run after the staged files are written, shown in the preview as a command line. */
export interface StagedCommand {
  display: string;
  run: () => Promise<void>;
}

/** Changes collected before anything is written, so they can be previewed exactly. */
export class Stage {
  private readonly files = new Map<string, string | undefined>();
  private readonly modes = new Map<string, number>();
  readonly commands: StagedCommand[] = [];

  read(file: string): string | undefined {
    return this.files.has(file) ? this.files.get(file) : readText(file);
  }

  write(file: string, text: string | undefined, mode?: number): void {
    this.files.set(file, text);
    if (mode !== undefined) {
      this.modes.set(file, mode);
    }
  }

  /** Files whose content would change, with their content now and after. */
  fileChanges(): Array<{ file: string; before: string | undefined; after: string | undefined }> {
    return [...this.files.entries()].map(([file, after]) => ({ file, before: readText(file), after })).filter((c) => c.before !== c.after);
  }

  /** Writes the files (keeping a copy of each original in `backupDir`), then runs the commands. */
  async commit(backupDir: string): Promise<void> {
    for (const change of this.fileChanges()) {
      if (change.before !== undefined) {
        const copy = path.join(backupDir, change.file.replace(/^[A-Za-z]:/, '').replace(/[\\/]+/g, '_'));
        fs.mkdirSync(backupDir, { recursive: true });
        fs.writeFileSync(copy, change.before);
      }
      if (change.after === undefined) {
        fs.rmSync(change.file, { force: true });
      } else {
        fs.mkdirSync(path.dirname(change.file), { recursive: true });
        fs.writeFileSync(change.file, change.after, this.modes.has(change.file) ? { mode: this.modes.get(change.file) } : undefined);
      }
    }
    for (const command of this.commands) {
      await command.run();
    }
  }
}

/** One value in some tool's configuration: a key in a file, a git setting, an environment variable. */
export interface Setting {
  /** Stable id, saved in the journal so that undo can find the setting again. */
  id: string;
  /** Where it lives, for people: "~/.npmrc: cafile". */
  label: string;
  read(stage?: Stage): Promise<string | undefined>;
  stage(value: string | undefined, stage: Stage): Promise<void>;
}

export class FileSetting implements Setting {
  readonly id: string;
  readonly label: string;

  constructor(
    p: Platform,
    readonly file: string,
    readonly format: ConfigFormat,
    readonly section: string | undefined,
    readonly key: string,
  ) {
    this.id = `file|${format}|${file}|${section ?? ''}|${key}`;
    this.label = `${tildify(file, p.home)}: ${section ? `[${section}] ` : ''}${key}`;
  }

  async read(stage?: Stage): Promise<string | undefined> {
    return getKey(stage ? stage.read(this.file) : readText(this.file), this.format, this.section, this.key);
  }

  async stage(value: string | undefined, stage: Stage): Promise<void> {
    stage.write(this.file, setKey(stage.read(this.file), this.format, this.section, this.key, value));
  }
}

export class CommandError extends Error {
  override name = 'CommandError';
}

/** `git config --global`, which also knows about GIT_CONFIG_GLOBAL and XDG locations. */
export class GitSetting implements Setting {
  readonly id: string;
  readonly label: string;

  constructor(
    private readonly p: Platform,
    readonly key: string,
  ) {
    this.id = `git|${key}`;
    this.label = `git config --global ${key}`;
  }

  async read(): Promise<string | undefined> {
    const r = await this.p.exec('git', ['config', '--global', '--get', this.key], { timeoutMs: 15_000 });
    return r.code === 0 ? r.stdout.trim() : undefined;
  }

  async stage(value: string | undefined, stage: Stage): Promise<void> {
    const args = value === undefined ? ['config', '--global', '--unset-all', this.key] : ['config', '--global', this.key, value];
    stage.commands.push({
      display: `git ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`,
      run: async () => {
        const r = await this.p.exec('git', args, { timeoutMs: 15_000 });
        // --unset-all exits with 5 when the key is already gone.
        if (r.code !== 0 && !(value === undefined && r.code === 5)) {
          throw new CommandError(`git ${args.join(' ')} failed: ${r.stderr.trim() || `exit code ${r.code}`}`);
        }
      },
    });
  }
}

/** `gcloud config set`, for the active gcloud configuration. */
export class GcloudSetting implements Setting {
  readonly id: string;
  readonly label: string;

  constructor(
    private readonly p: Platform,
    readonly key: string,
  ) {
    this.id = `gcloud|${key}`;
    this.label = `gcloud config ${key}`;
  }

  async read(): Promise<string | undefined> {
    const r = await this.p.exec('gcloud', ['config', 'get-value', this.key, '--quiet'], { timeoutMs: 30_000 });
    const value = r.stdout.trim();
    return r.code === 0 && value && value !== '(unset)' ? value : undefined;
  }

  async stage(value: string | undefined, stage: Stage): Promise<void> {
    const args = value === undefined ? ['config', 'unset', this.key, '--quiet'] : ['config', 'set', this.key, value, '--quiet'];
    stage.commands.push({
      display: `gcloud ${args.join(' ')}`,
      run: async () => {
        const r = await this.p.exec('gcloud', args, { timeoutMs: 60_000 });
        if (r.code !== 0) {
          throw new CommandError(`gcloud ${args.join(' ')} failed: ${r.stderr.trim() || `exit code ${r.code}`}`);
        }
      },
    });
  }
}

/** VS Code user settings, reached through the extension API (injected, so tests can fake it). */
export interface SettingsAccess {
  /** The user-level (global) value, or undefined when it is not set there. */
  globalValue(key: string): unknown;
  /** The value in effect for this window. */
  effectiveValue(key: string): unknown;
  update(key: string, value: unknown): Promise<void>;
}

export class VscodeSetting implements Setting {
  readonly id: string;
  readonly label: string;

  constructor(
    private readonly access: SettingsAccess,
    readonly key: string,
  ) {
    this.id = `vscode|${key}`;
    this.label = `VS Code setting ${key}`;
  }

  async read(): Promise<string | undefined> {
    const value = this.access.globalValue(this.key);
    return value === undefined ? undefined : typeof value === 'string' ? value : JSON.stringify(value);
  }

  async stage(value: string | undefined, stage: Stage): Promise<void> {
    const parsed = value === undefined ? undefined : /^(true|false|-?\d+(\.\d+)?)$/.test(value) ? (JSON.parse(value) as unknown) : value;
    stage.commands.push({
      display: value === undefined ? `Remove "${this.key}" from your VS Code user settings` : `Set "${this.key}": ${JSON.stringify(parsed)} in your VS Code user settings`,
      run: () => this.access.update(this.key, parsed),
    });
  }
}
