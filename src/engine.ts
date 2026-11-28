import * as fs from 'node:fs';
import * as path from 'node:path';
import { unifiedDiff } from './diff';
import { Platform, readText, tildify } from './platform';
import { Setting, Stage } from './settings';

/** One value a tool needs: the setting, and what it should hold (undefined = not set). */
export interface Desired {
  setting: Setting;
  value: string | undefined;
  /** Why, shown in the preview. */
  why: string;
}

/** Steps this extension does not run itself, because they need administrator rights. */
export interface ManualStep {
  title: string;
  commands: string[];
  /** Commands that reverse it. */
  undo?: string[];
}

export interface JournalEdit {
  id: string;
  label: string;
  before?: string;
  after?: string;
}

export interface JournalEntry {
  appliedAt: string;
  edits: JournalEdit[];
}

interface JournalData {
  version: 1;
  tools: Record<string, JournalEntry>;
}

/** What has been changed, per tool, with the value before each change: what undo restores. */
export class Journal {
  private data: JournalData;

  constructor(readonly file: string) {
    this.data = Journal.load(file);
  }

  private static load(file: string): JournalData {
    try {
      const parsed = JSON.parse(readText(file) ?? '') as JournalData;
      if (parsed.version === 1 && parsed.tools) {
        return parsed;
      }
    } catch {
      // Missing or unreadable: start empty.
    }
    return { version: 1, tools: {} };
  }

  reload(): void {
    this.data = Journal.load(this.file);
  }

  get(tool: string): JournalEntry | undefined {
    return this.data.tools[tool];
  }

  tools(): string[] {
    return Object.keys(this.data.tools);
  }

  /** Other tools whose applied changes include this setting. */
  usersOf(settingId: string, except: string): string[] {
    return Object.entries(this.data.tools)
      .filter(([tool, entry]) => tool !== except && entry.edits.some((e) => e.id === settingId))
      .map(([tool]) => tool);
  }

  /** The value a setting had before any tool changed it. */
  originalValue(settingId: string): { found: boolean; value?: string } {
    for (const entry of Object.values(this.data.tools)) {
      const edit = entry.edits.find((e) => e.id === settingId);
      if (edit) {
        return { found: true, value: edit.before };
      }
    }
    return { found: false };
  }

  set(tool: string, entry: JournalEntry | undefined): void {
    if (entry && entry.edits.length) {
      this.data.tools[tool] = entry;
    } else {
      delete this.data.tools[tool];
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2) + '\n');
  }
}

export interface PlannedEdit {
  setting: Setting;
  before: string | undefined;
  after: string | undefined;
  /** The value now, when it differs from `before` (another tool changed it first). */
  current?: string;
  why: string;
  /** No write needed: the value is already right, but another tool set it, so this tool now depends on it too. */
  claimOnly?: boolean;
  /** Undo only: the value was changed by someone else after we set it. */
  changedSince?: string;
  /** Undo only: another tool still needs this value, so it is kept. */
  keptFor?: string[];
}

/** Compares what is configured with what is wanted. */
export async function planApply(tool: string, desired: Desired[], journal: Journal): Promise<PlannedEdit[]> {
  const planned: PlannedEdit[] = [];
  const stage = new Stage();
  for (const d of desired) {
    const current = await d.setting.read(stage);
    const original = journal.originalValue(d.setting.id);
    const ours = journal.get(tool)?.edits.some((e) => e.id === d.setting.id);
    if (current === d.value) {
      if (original.found && !ours) {
        planned.push({ setting: d.setting, before: original.value, after: d.value, why: d.why, claimOnly: true });
      }
      continue;
    }
    // When another tool changed this setting first, undo must still lead back to the original value.
    const before = original.found && !ours ? original.value : current;
    planned.push({ setting: d.setting, before, after: d.value, why: d.why, ...(before !== current ? { current } : {}) });
    // Later settings may read the same file (env.sh), so they must see this change.
    await d.setting.stage(d.value, stage);
  }
  return planned;
}

/** What undoing a tool's changes would do. */
export async function planUndo(tool: string, journal: Journal, resolve: (id: string) => Setting | undefined): Promise<{ planned: PlannedEdit[]; unknown: string[] }> {
  const entry = journal.get(tool);
  const planned: PlannedEdit[] = [];
  const unknown: string[] = [];
  const stage = new Stage();
  for (const edit of [...(entry?.edits ?? [])].reverse()) {
    const setting = resolve(edit.id);
    if (!setting) {
      unknown.push(edit.label);
      continue;
    }
    const others = journal.usersOf(edit.id, tool);
    if (others.length) {
      planned.push({ setting, before: edit.after, after: edit.after, why: '', keptFor: others });
      continue;
    }
    const current = await setting.read(stage);
    if (current === edit.before) {
      continue;
    }
    planned.push({ setting, before: current, after: edit.before, why: '', changedSince: current !== edit.after ? (current ?? '(not set)') : undefined });
    await setting.stage(edit.before, stage);
  }
  return { planned, unknown };
}

function writes(planned: PlannedEdit[]): PlannedEdit[] {
  return planned.filter((e) => !e.claimOnly && !e.keptFor);
}

async function staged(planned: PlannedEdit[]): Promise<Stage> {
  const stage = new Stage();
  for (const edit of writes(planned)) {
    await edit.setting.stage(edit.after, stage);
  }
  return stage;
}

const show = (value: string | undefined) => (value === undefined ? '(not set)' : value);

/** The exact changes, as text: every setting, every file diff, every command. */
export async function renderPreview(p: Platform, title: string, planned: PlannedEdit[], manual: ManualStep[] = [], notes: string[] = []): Promise<string> {
  const out: string[] = [`# ${title}`, '#'];
  const changes = writes(planned);
  if (!changes.length && !manual.length) {
    out.push('# Nothing to change: everything is already set up.');
  }
  for (const edit of changes) {
    out.push(`# • ${edit.setting.label}: ${show('current' in edit ? edit.current : edit.before)}  →  ${show(edit.after)}`);
    if (edit.why) {
      out.push(`#     ${edit.why}`);
    }
    if (edit.changedSince !== undefined) {
      out.push(`#     ⚠ Changed by something else since it was set (now ${edit.changedSince}). Undo sets it back anyway.`);
    }
  }
  for (const edit of planned.filter((e) => e.keptFor)) {
    out.push(`# • ${edit.setting.label}: kept, because ${edit.keptFor!.join(', ')} still uses it`);
  }
  for (const note of notes) {
    out.push(`# ${note}`);
  }
  const stage = await staged(planned);
  for (const change of stage.fileChanges()) {
    out.push('', unifiedDiff(tildify(change.file, p.home), change.before, change.after));
  }
  if (stage.commands.length) {
    out.push('', '# Commands that will be run:');
    out.push(...stage.commands.map((c) => `$ ${c.display}`));
  }
  for (const step of manual) {
    out.push('', `# Not run by the extension (needs administrator rights): ${step.title}`, ...step.commands.map((c) => `$ ${c}`));
    if (step.undo?.length) {
      out.push('# To reverse it later:', ...step.undo.map((c) => `$ ${c}`));
    }
  }
  return out.join('\n') + '\n';
}

function backupDir(p: Platform): string {
  return path.join(p.dataDir, 'backups', new Date().toISOString().replace(/[:.]/g, '-'));
}

/** Writes the changes and records them, so they can be undone. */
export async function applyPlanned(p: Platform, tool: string, planned: PlannedEdit[], journal: Journal): Promise<void> {
  const stage = await staged(planned);
  const entry = journal.get(tool) ?? { appliedAt: '', edits: [] };
  try {
    await stage.commit(backupDir(p));
  } finally {
    // Record what was attempted even if a command failed halfway, so undo still knows the old values.
    for (const edit of planned) {
      const existing = entry.edits.find((e) => e.id === edit.setting.id);
      if (existing) {
        existing.after = edit.after;
      } else {
        entry.edits.push({ id: edit.setting.id, label: edit.setting.label, before: edit.before, after: edit.after });
      }
    }
    entry.appliedAt = new Date().toISOString();
    journal.set(tool, entry);
  }
}

/** Restores the values from before the tool's changes, and forgets them. */
export async function applyUndo(p: Platform, tool: string, planned: PlannedEdit[], journal: Journal): Promise<void> {
  const stage = await staged(planned);
  await stage.commit(backupDir(p));
  journal.set(tool, undefined);
}
