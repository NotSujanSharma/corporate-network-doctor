import * as https from 'node:https';
import * as vscode from 'vscode';
import { setUpCorporateCertificate } from './certificateSetup';
import { describeCert } from './certs';
import { Doctor, NotReadyError, PROXY_ID, ToolRow } from './doctor';
import { PlannedEdit } from './engine';
import { HostCheck } from './inspect';
import { Log, redact } from './log';
import { createPlatform, tildify } from './platform';
import { distinctProxies, normaliseProxy, ProxySource, redactProxy } from './proxy';
import { SettingsAccess } from './settings';
import { certificateProblem, TestResult } from './testing';
import { TOOLS } from './tools';

export const PREVIEW_SCHEME = 'network-doctor-preview';

/** VS Code user settings, for the VS Code row and the proxy section. */
export const vscodeSettings: SettingsAccess = {
  globalValue: (key) => vscode.workspace.getConfiguration().inspect(key)?.globalValue,
  effectiveValue: (key) => vscode.workspace.getConfiguration().get(key),
  update: (key, value) => Promise.resolve(vscode.workspace.getConfiguration().update(key, value, vscode.ConfigurationTarget.Global)),
};

/** An HTTPS request with no options, as an extension using VS Code's networking makes it. */
export function inProcessProbe(url: string): Promise<TestResult> {
  return new Promise((resolve) => {
    const req = https.get(url, { timeout: 20_000 }, (res) => {
      res.resume();
      resolve({ outcome: 'trusted', summary: `Connected, certificate trusted (HTTP ${res.statusCode})`, command: `HTTPS request to ${url} from the extension host` });
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', (err: NodeJS.ErrnoException) => {
      const text = `${err.code ?? ''} ${err.message}`;
      resolve({ outcome: certificateProblem(text) ? 'certificate' : 'network', summary: text.trim(), command: `HTTPS request to ${url} from the extension host` });
    });
  });
}

export interface ViewState {
  inspecting: boolean;
  inspection?: HostCheck[];
  corporate: Array<ReturnType<typeof describeCert> & { inOsStore: boolean }>;
  bundle: { file: string; exists: boolean; count: number; missing: string[] };
  systemStore?: { source: string; count: number; error?: string };
  tools?: ToolRowView[];
  loadingTools: boolean;
  busy: Record<string, string>;
  proxies?: Array<{ source: string; https?: string; http?: string; noProxy?: string; pac?: string }>;
  proxyConsistent?: boolean;
  proxyApplied: boolean;
  dataDir: string;
}

export interface ToolRowView {
  id: string;
  label: string;
  description: string;
  installed: boolean;
  version?: string;
  /** Changes still needed, with the value now and the value it will get. */
  pending: Array<{ label: string; before?: string; after?: string }>;
  /** Steps that need administrator rights, with their commands. */
  manual: Array<{ title: string; commands: string[] }>;
  notes: string[];
  applied: boolean;
  test?: TestResult;
}

function rowView(row: ToolRow): ToolRowView {
  const show = (v: string | undefined) => (v === undefined ? undefined : (redactProxy(v) ?? v));
  return {
    id: row.id,
    label: row.label,
    description: row.description,
    installed: row.detection.installed,
    version: row.detection.version,
    pending: row.pending.filter((e) => !e.claimOnly).map((e) => ({ label: e.setting.label, before: show('current' in e ? e.current : e.before), after: show(e.after) })),
    manual: row.manual.map((m) => ({ title: m.title, commands: m.commands })),
    notes: row.notes,
    applied: row.applied,
    test: row.test && testView(row.test),
  };
}

/** The end of a test's output, without passwords, for the panel. */
function testView(result: TestResult): TestResult {
  return { ...result, output: result.output && redact(result.output.split(/\r?\n/).slice(-40).join('\n')) };
}

/** The UI flows: confirmations, previews, progress, and keeping the panel's state current. */
export class Controller implements vscode.Disposable {
  readonly doctor: Doctor;
  private state: ViewState;
  private readonly listeners = new Set<(state: ViewState) => void>();
  private readonly previews = new Map<string, string>();
  private readonly previewChanged = new vscode.EventEmitter<vscode.Uri>();
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly context: vscode.ExtensionContext,
    readonly log: Log,
  ) {
    const p = createPlatform();
    this.doctor = new Doctor(p, {
      vscode: vscodeSettings,
      inProcessProbe,
      timeoutMs: vscode.workspace.getConfiguration('networkDoctor').get<number>('commandTimeoutSeconds', 45) * 1000,
    });
    this.state = { inspecting: false, corporate: [], bundle: { file: '', exists: false, count: 0, missing: [] }, loadingTools: false, busy: {}, proxyApplied: false, dataDir: tildify(p.dataDir, p.home) };
    this.disposables.push(
      this.previewChanged,
      vscode.workspace.registerTextDocumentContentProvider(PREVIEW_SCHEME, {
        onDidChange: this.previewChanged.event,
        provideTextDocumentContent: (uri) => this.previews.get(uri.path) ?? '',
      }),
    );
  }

  dispose(): void {
    vscode.Disposable.from(...this.disposables).dispose();
  }

  onState(listener: (state: ViewState) => void): vscode.Disposable {
    this.listeners.add(listener);
    listener(this.state);
    return new vscode.Disposable(() => this.listeners.delete(listener));
  }

  private update(patch: Partial<ViewState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  private setBusy(id: string, what: string | undefined): void {
    const busy = { ...this.state.busy };
    if (what) {
      busy[id] = what;
    } else {
      delete busy[id];
    }
    this.update({ busy });
  }

  private async guard<T>(id: string, what: string, task: () => Promise<T>): Promise<T | undefined> {
    this.setBusy(id, what);
    try {
      return await task();
    } catch (err) {
      const message = (err as Error).message;
      this.log.info(`${what} failed: ${message}`);
      if (err instanceof NotReadyError) {
        const choice = await vscode.window.showWarningMessage(message, 'Set Up Certificate');
        if (choice) {
          await this.chooseCertificate();
        }
      } else {
        void vscode.window.showErrorMessage(`${what} failed: ${message}`, 'Show Log').then((c) => c && this.log.show(false));
      }
      return undefined;
    } finally {
      this.setBusy(id, undefined);
    }
  }

  /** Corporate certificate, bundle and OS store state. */
  async refreshCertificates(refreshStore = false): Promise<void> {
    const store = await this.doctor.systemStore(refreshStore);
    const inStore = new Set(store.certs.map((c) => c.fingerprint256));
    const bundle = this.doctor.bundle();
    this.update({
      corporate: this.doctor.corporate().map((c) => ({ ...describeCert(c), inOsStore: inStore.has(c.fingerprint256) })),
      bundle: { file: tildify(bundle.file, this.doctor.p.home), exists: bundle.exists, count: bundle.count, missing: bundle.missing.map((c) => describeCert(c).commonName) },
      systemStore: { source: store.source, count: store.certs.length, error: store.error },
    });
  }

  async refreshTools(): Promise<void> {
    this.update({ loadingTools: true });
    try {
      const rows = await this.doctor.statusAll();
      this.update({ tools: rows.map(rowView), proxyApplied: !!this.doctor.journal.get(PROXY_ID) });
    } finally {
      this.update({ loadingTools: false });
    }
  }

  async refreshProxies(): Promise<void> {
    const proxies: ProxySource[] = await this.doctor.proxies();
    this.update({
      proxies: proxies.map((s) => ({ ...s, https: redactProxy(s.https), http: redactProxy(s.http) })),
      proxyConsistent: distinctProxies(proxies).length <= 1,
      proxyApplied: !!this.doctor.journal.get(PROXY_ID),
    });
  }

  async refreshAll(): Promise<void> {
    await Promise.all([this.refreshCertificates(), this.refreshTools(), this.refreshProxies()]);
  }

  /** Keeps VS Code's integrated terminals in step with the variables we manage. */
  async syncTerminalEnvironment(): Promise<void> {
    const collection = this.context.environmentVariableCollection;
    const vars = await this.doctor.managedEnv();
    collection.clear();
    collection.description = 'Certificate and proxy settings from Corporate Network Doctor';
    for (const [name, value] of Object.entries(vars)) {
      collection.replace(name, value);
    }
  }

  async checkNetwork(): Promise<HostCheck[]> {
    const hosts = vscode.workspace.getConfiguration('networkDoctor').get<string[]>('hosts', []);
    this.update({ inspecting: true });
    try {
      const checks = await this.doctor.inspect(hosts);
      this.log.info('TLS inspection check:');
      for (const c of checks) {
        this.log.line(
          `  ${c.host}:${c.port}  ${c.error ? `cannot connect (${c.error})` : c.inspected ? `INSPECTED${c.vendor ? ` by ${c.vendor}` : ''}, signed by "${c.signedBy}" (${c.problem})` : `public certificate, signed by "${c.signedBy}"`}`,
        );
        if (c.chain.length) {
          this.log.line(`      chain: ${c.chain.map((x) => x.commonName).join(' ← ')}`);
        }
      }
      this.update({ inspection: checks });
      return checks;
    } finally {
      this.update({ inspecting: false });
    }
  }

  private async inspection(): Promise<HostCheck[]> {
    return this.state.inspection ?? (await this.checkNetwork());
  }

  async chooseCertificate(): Promise<void> {
    await setUpCorporateCertificate({
      doctor: this.doctor,
      log: (line) => this.log.info(line),
      inspection: () => this.inspection(),
      changed: () => void this.refreshCertificates().then(() => this.refreshTools()),
    });
  }

  async rebuildBundle(): Promise<void> {
    await this.guard('bundle', 'Rebuild bundle', async () => {
      if (!this.doctor.corporate().length) {
        throw new NotReadyError('Choose the corporate root certificate first.');
      }
      const result = await this.doctor.rebuildBundle();
      this.log.info(`Bundle rebuilt: ${result.file} (${result.count} certificates).`);
      void vscode.window.showInformationMessage(`Bundle rebuilt with ${result.count} certificates.`);
      await this.refreshCertificates();
    });
  }

  async openBundle(): Promise<void> {
    await vscode.window.showTextDocument(vscode.Uri.file(this.doctor.bundle().file), { preview: true });
  }

  private async showPreview(name: string, text: string): Promise<void> {
    const uri = vscode.Uri.from({ scheme: PREVIEW_SCHEME, path: `/${name}.diff` });
    this.previews.set(uri.path, text);
    this.previewChanged.fire(uri);
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.languages.setTextDocumentLanguage(doc, 'diff');
    await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: true, preserveFocus: true });
  }

  async preview(id: string): Promise<void> {
    await this.guard(id, 'Preview', async () => {
      const { text } = await this.doctor.previewApply(id);
      await this.showPreview(id, text);
    });
  }

  private summary(edits: PlannedEdit[]): string {
    const show = (v: string | undefined) => (v === undefined ? '(not set)' : redactProxy(v) ?? v);
    return edits
      .filter((e) => !e.claimOnly && !e.keptFor)
      .map((e) => `• ${e.setting.label}: ${show(e.before)} → ${show(e.after)}`)
      .join('\n');
  }

  async apply(id: string, confirm = true): Promise<boolean> {
    const result = await this.guard(id, 'Apply', async () => {
      const { text, row } = await this.doctor.previewApply(id);
      const writes = row.pending.filter((e) => !e.claimOnly);
      if (!writes.length && !row.manual.length) {
        if (row.pending.length) {
          await this.doctor.apply(id); // records that this tool relies on a shared setting
        }
        void vscode.window.showInformationMessage(`${row.label} is already set up.`);
        return false;
      }
      await this.showPreview(id, text);
      if (!writes.length) {
        await this.manualSteps(id, row);
        return false;
      }
      if (confirm) {
        const choice = await vscode.window.showInformationMessage(
          `Apply ${writes.length} change${writes.length === 1 ? '' : 's'} for ${row.label}?`,
          { modal: true, detail: `${this.summary(row.pending)}\n\nThe full change is in the preview next to this. You can undo it from Network Doctor.` },
          'Apply',
        );
        if (choice !== 'Apply') {
          return false;
        }
      }
      const done = await this.doctor.apply(id);
      this.log.info(`Applied for ${row.label}:\n${this.summary(done)}`);
      if (row.manual.length) {
        await this.manualSteps(id, row);
      }
      return true;
    });
    if (result) {
      await this.afterChange(id);
    }
    return !!result;
  }

  private async manualSteps(id: string, row: ToolRow): Promise<void> {
    const commands = row.manual.flatMap((m) => [`# ${m.title}`, ...m.commands]).join('\n');
    const choice = await vscode.window.showWarningMessage(
      `${row.label} needs steps that require administrator rights.`,
      { modal: true, detail: `${commands}\n\nNetwork Doctor does not run these itself. Copy them, check them, and run them in a terminal.` },
      'Copy Commands and Open Terminal',
    );
    if (choice) {
      await vscode.env.clipboard.writeText(row.manual.flatMap((m) => m.commands).join('\n'));
      const terminal = vscode.window.createTerminal({ name: 'Network Doctor' });
      terminal.show();
      this.log.info(`Manual steps for ${id} copied to the clipboard.`);
      void vscode.window.showInformationMessage('Commands copied. Paste them into the terminal to run them, then test again.');
    }
  }

  private async afterChange(id?: string): Promise<void> {
    await this.syncTerminalEnvironment();
    await Promise.all([this.refreshTools(), this.refreshProxies()]);
    if (id && id !== PROXY_ID && TOOLS.some((t) => t.id === id && t.test)) {
      await this.test(id);
    }
  }

  async applyAll(): Promise<void> {
    await this.guard('all', 'Apply all', async () => {
      const rows = (await this.doctor.statusAll()).filter((r) => r.detection.installed && r.pending.some((e) => !e.claimOnly));
      if (!rows.length) {
        void vscode.window.showInformationMessage('Every installed tool is already set up.');
        return;
      }
      const texts = await Promise.all(rows.map(async (r) => (await this.doctor.previewApply(r.id)).text));
      await this.showPreview('all-tools', texts.join('\n'));
      const choice = await vscode.window.showInformationMessage(
        `Apply changes for ${rows.length} tools?`,
        { modal: true, detail: `${rows.map((r) => `${r.label}:\n${this.summary(r.pending)}`).join('\n\n')}\n\nThe full change is in the preview next to this. Each tool can be undone on its own.` },
        'Apply All',
      );
      if (choice !== 'Apply All') {
        return;
      }
      for (const row of rows) {
        const done = await this.doctor.apply(row.id);
        this.log.info(`Applied for ${row.label}:\n${this.summary(done)}`);
      }
      await this.syncTerminalEnvironment();
      await this.refreshTools();
      await this.testAll();
      void vscode.window.showInformationMessage('Applied. New terminals get the settings now; restart VS Code so extensions pick up NODE_EXTRA_CA_CERTS.');
    });
  }

  async undo(id: string): Promise<void> {
    const label = id === PROXY_ID ? 'proxy settings' : (TOOLS.find((t) => t.id === id)?.label ?? id);
    const done = await this.guard(id, 'Undo', async () => {
      const text = await this.doctor.previewUndo(id);
      await this.showPreview(`undo-${id}`, text);
      const choice = await vscode.window.showWarningMessage(`Undo the changes made for ${label}?`, { modal: true, detail: 'The exact change is in the preview next to this.' }, 'Undo');
      if (choice !== 'Undo') {
        return false;
      }
      const planned = await this.doctor.undo(id);
      this.log.info(`Undid ${label}:\n${this.summary(planned) || '  (nothing left to restore)'}`);
      return true;
    });
    if (done) {
      await this.afterChange();
    }
  }

  async undoAll(): Promise<void> {
    const tools = this.doctor.appliedTools();
    if (!tools.length) {
      void vscode.window.showInformationMessage('Network Doctor has not changed anything.');
      return;
    }
    await this.guard('all', 'Undo all', async () => {
      const texts = await Promise.all(tools.map((id) => this.doctor.previewUndo(id)));
      await this.showPreview('undo-all', texts.join('\n'));
      const choice = await vscode.window.showWarningMessage(
        `Undo every change Network Doctor made (${tools.length} tool${tools.length === 1 ? '' : 's'})?`,
        { modal: true, detail: 'Each setting goes back to the value it had before. The exact change is in the preview next to this. The certificate bundle itself is kept.' },
        'Undo All',
      );
      if (choice !== 'Undo All') {
        return;
      }
      for (const id of tools) {
        await this.doctor.undo(id);
      }
      this.log.info(`Undid all changes (${tools.join(', ')}).`);
    });
    await this.afterChange();
  }

  async test(id: string): Promise<void> {
    await this.guard(id, 'Test', async () => {
      const result = await this.doctor.test(id);
      this.logTest(id, result);
      await this.refreshTools();
    });
  }

  private logTest(id: string, result: TestResult): void {
    this.log.info(`Test ${id}: ${result.outcome.toUpperCase()} — ${result.summary}${result.command ? `\n    $ ${result.command}` : ''}`);
    if (result.output && result.outcome !== 'trusted') {
      this.log.line(result.output.split(/\r?\n/).slice(-15).map((l) => `    | ${l}`).join('\n'));
    }
  }

  async testAll(): Promise<void> {
    await this.guard('testAll', 'Test all', async () => {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Network Doctor: testing tools', cancellable: false }, async (progress) => {
        let done = 0;
        await this.doctor.testAll((id, result) => {
          this.logTest(id, result);
          progress.report({ message: `${++done} of ${TOOLS.length}`, increment: 100 / TOOLS.length });
          const tools = this.state.tools?.map((t) => (t.id === id ? { ...t, test: testView(result) } : t));
          this.update({ tools });
        });
      });
      await this.refreshTools();
    });
  }

  async useProxyEverywhere(): Promise<void> {
    const sources = await this.doctor.proxies();
    const found = [...new Set(sources.flatMap((s) => [s.https, s.http]).filter((v): v is string => !!v))];
    const items: Array<vscode.QuickPickItem & { value?: string }> = [
      ...found.map((value) => ({ label: redactProxy(value) ?? value, description: sources.filter((s) => s.https === value || s.http === value).map((s) => s.source).join(', '), value })),
      { label: '$(edit) Enter a proxy…', value: undefined },
    ];
    const picked = found.length ? await vscode.window.showQuickPick(items, { title: 'Which proxy should every tool use?' }) : items[items.length - 1];
    if (!picked) {
      return;
    }
    const proxy =
      picked.value ??
      (await vscode.window.showInputBox({
        title: 'Proxy for every tool',
        prompt: 'For example http://proxy.example.com:8080. A PAC file cannot be used by command-line tools: ask IT for the proxy it points to.',
        validateInput: (v) => (normaliseProxy(v) && /^https?:\/\/[^\s/]+$/i.test(normaliseProxy(v)!) ? undefined : 'Enter http://host:port'),
      }));
    if (!proxy) {
      return;
    }
    const suggestedNoProxy = sources.map((s) => s.noProxy).find(Boolean) ?? 'localhost,127.0.0.1,::1';
    const noProxy = await vscode.window.showInputBox({ title: 'Hosts that skip the proxy (NO_PROXY)', value: suggestedNoProxy, prompt: 'Comma-separated, for example localhost,127.0.0.1,.corp.example.com' });
    if (noProxy === undefined) {
      return;
    }
    const value = normaliseProxy(proxy)!;
    const done = await this.guard(PROXY_ID, 'Proxy', async () => {
      const { planned, text } = await this.doctor.planProxy(value, noProxy.trim() || undefined);
      if (!planned.some((e) => !e.claimOnly)) {
        void vscode.window.showInformationMessage('Every tool already uses this proxy.');
        return false;
      }
      await this.showPreview('proxy', text);
      const choice = await vscode.window.showInformationMessage(`Use ${redactProxy(value)} for every tool?`, { modal: true, detail: `${this.summary(planned)}\n\nThe full change is in the preview next to this.` }, 'Apply');
      if (choice !== 'Apply') {
        return false;
      }
      const applied = await this.doctor.applyProxy(value, noProxy.trim() || undefined);
      this.log.info(`Proxy set for every tool:\n${this.summary(applied)}`);
      return true;
    });
    if (done) {
      await this.afterChange(PROXY_ID);
    }
  }
}
