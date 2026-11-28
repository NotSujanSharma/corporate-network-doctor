import { X509Certificate } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { bundlePath, bundleStatus, corporateFiles, readCorporate, writeBundle, writeCorporate } from './bundle';
import { describeCert, CertInfo, isSelfSigned } from './certs';
import { applyPlanned, applyUndo, Desired, Journal, ManualStep, PlannedEdit, planApply, planUndo, renderPreview } from './engine';
import { managedVars } from './env';
import { checkHost, findIssuerPath, HostCheck } from './inspect';
import { Platform } from './platform';
import { detectProxies, proxyDesired, PROXY_VARS, ProxySource, redactProxy } from './proxy';
import { SettingsAccess } from './settings';
import { nonPublicRoots, readSystemStore, SystemStore } from './systemStore';
import { TestResult } from './testing';
import { findTool, settingFromId, TOOLS } from './tools';
import { Detection, Tool, ToolContext } from './tools/types';

export const PROXY_ID = 'proxy';

export interface ToolRow {
  id: string;
  label: string;
  description: string;
  detection: Detection;
  /** Changes still needed. */
  pending: PlannedEdit[];
  manual: ManualStep[];
  notes: string[];
  /** This extension has changes recorded for it, which can be undone. */
  applied: boolean;
  test?: TestResult;
}

export interface CorporateSuggestion {
  /** Certificates from the OS store that issued the inspected chains: almost certainly the corporate root. */
  matched: X509Certificate[];
  /** Other non-public CA certificates in the OS store. */
  candidates: X509Certificate[];
  /** A root the network presented that the OS store does not have. Never trusted automatically. */
  presentedOnly?: CertInfo;
}

export interface DoctorOptions {
  vscode?: SettingsAccess;
  inProcessProbe?: (url: string) => Promise<TestResult>;
  timeoutMs?: number;
  /** Replaces reading the operating system store (tests). */
  readSystemStore?: () => Promise<SystemStore>;
  /** Points tool tests at this HTTPS server (tests). */
  testServer?: string;
}

export class NotReadyError extends Error {
  override name = 'NotReadyError';
}

/** Everything the extension does, without VS Code: the UI calls this, and the tests do too. */
export class Doctor {
  readonly journal: Journal;
  private system?: Promise<SystemStore>;
  private readonly tests = new Map<string, TestResult>();

  constructor(
    readonly p: Platform,
    private readonly options: DoctorOptions = {},
  ) {
    this.journal = new Journal(path.join(p.dataDir, 'journal.json'));
  }

  systemStore(refresh = false): Promise<SystemStore> {
    if (refresh || !this.system) {
      this.system = this.options.readSystemStore?.() ?? readSystemStore(this.p);
    }
    return this.system;
  }

  corporate(): X509Certificate[] {
    return readCorporate(this.p);
  }

  async corporateInOsStore(): Promise<boolean> {
    const corporate = this.corporate();
    if (!corporate.length) {
      return false;
    }
    const store = new Set((await this.systemStore()).certs.map((c) => c.fingerprint256));
    return corporate.every((c) => store.has(c.fingerprint256));
  }

  inspect(hosts: string[]): Promise<HostCheck[]> {
    return Promise.all(hosts.map((h) => checkHost(h)));
  }

  /** Looks for the corporate root in the OS store, starting from what inspected connections presented. */
  async suggestCorporate(checks: HostCheck[]): Promise<CorporateSuggestion> {
    const store = await this.systemStore();
    const matched = new Map<string, X509Certificate>();
    let presentedOnly: CertInfo | undefined;
    for (const check of checks.filter((c) => c.inspected)) {
      const found = findIssuerPath(check.chainPems, store.certs);
      for (const cert of found) {
        matched.set(cert.fingerprint256, cert);
      }
      if (!found.length) {
        const top = check.chainPems.map((pem) => new X509Certificate(pem)).find((c) => isSelfSigned(c));
        presentedOnly ??= top && describeCert(top);
      }
    }
    const candidates = nonPublicRoots(store).filter((c) => !matched.has(c.fingerprint256));
    return { matched: [...matched.values()], candidates, presentedOnly };
  }

  /** Saves the corporate certificates and builds the bundle. */
  async setCorporate(certs: X509Certificate[], source: string): Promise<{ file: string; count: number }> {
    writeCorporate(this.p, certs, source);
    return this.rebuildBundle();
  }

  async rebuildBundle(): Promise<{ file: string; count: number }> {
    return writeBundle(this.p, await this.systemStore(true), this.corporate());
  }

  bundle() {
    return { file: bundlePath(this.p), ...bundleStatus(this.p) };
  }

  private envNames(): string[] {
    const names = new Set([...PROXY_VARS, ...PROXY_VARS.map((v) => v.toLowerCase())]);
    for (const tool of this.journal.tools()) {
      for (const edit of this.journal.get(tool)?.edits ?? []) {
        if (edit.id.startsWith('env|')) {
          names.add(edit.id.slice(4));
        }
      }
    }
    return [...names];
  }

  /** What new terminals get from this extension, also used for VS Code's terminals. */
  managedEnv(): Promise<Record<string, string>> {
    return managedVars(this.p, this.envNames());
  }

  async context(tmpDir = path.join(os.tmpdir(), 'corporate-network-doctor-tests')): Promise<ToolContext> {
    const managed = await this.managedEnv();
    const testEnv: NodeJS.ProcessEnv = { ...this.p.env };
    // VS Code's own environment can still hold values that were undone since it started.
    const bundle = bundlePath(this.p);
    for (const [name, value] of Object.entries(testEnv)) {
      if (value === bundle && !(name in managed)) {
        delete testEnv[name];
      }
    }
    Object.assign(testEnv, managed);
    return {
      p: this.p,
      bundle,
      corporateFiles: corporateFiles(this.p),
      corporatePrints: this.corporate().map((c) => c.fingerprint256),
      corporateInOsStore: await this.corporateInOsStore(),
      vscode: this.options.vscode,
      inProcessProbe: this.options.inProcessProbe,
      testEnv,
      timeoutMs: this.options.timeoutMs ?? 45_000,
      tmpDir,
      testServer: this.options.testServer,
    };
  }

  private tool(id: string): Tool {
    const tool = findTool(id);
    if (!tool) {
      throw new Error(`Unknown tool ${id}`);
    }
    return tool;
  }

  private async desired(tool: Tool, ctx: ToolContext, d: Detection): Promise<Desired[]> {
    // Removing settings that turn checks off is always fine; pointing tools at the bundle needs a corporate root.
    const all = await tool.desired(ctx, d);
    return this.corporate().length ? all : all.filter((x) => x.value === undefined || x.setting.id.startsWith('vscode|'));
  }

  async status(id: string, ctx?: ToolContext): Promise<ToolRow> {
    const tool = this.tool(id);
    ctx ??= await this.context();
    const detection = await tool.detect(ctx);
    const base = { id, label: tool.label, description: tool.description, detection, applied: !!this.journal.get(id), test: this.tests.get(id) };
    if (!detection.installed) {
      return { ...base, pending: [], manual: [], notes: [] };
    }
    const [pending, notes] = await Promise.all([
      planApply(id, await this.desired(tool, ctx, detection), this.journal),
      tool.notes?.(ctx, detection) ?? Promise.resolve([]),
    ]);
    return { ...base, pending, manual: this.corporate().length ? (tool.manual?.(ctx, detection) ?? []) : [], notes };
  }

  async statusAll(): Promise<ToolRow[]> {
    const ctx = await this.context();
    return Promise.all(TOOLS.map((t) => this.status(t.id, ctx)));
  }

  private requireCorporate(): void {
    if (!this.corporate().length || !fs.existsSync(bundlePath(this.p))) {
      throw new NotReadyError('Choose the corporate root certificate first, so there is a bundle to point tools at.');
    }
  }

  async previewApply(id: string): Promise<{ text: string; row: ToolRow }> {
    const row = await this.status(id);
    const notes = row.notes.length ? ['', ...row.notes.map((n) => `Note: ${n}`)] : [];
    return { text: await renderPreview(this.p, `${row.label}: changes to make`, row.pending, row.manual, notes), row };
  }

  /** Applies exactly what a fresh plan says, and returns what changed. */
  async apply(id: string): Promise<PlannedEdit[]> {
    const row = await this.status(id);
    if (row.pending.some((e) => e.after !== undefined && !e.setting.id.startsWith('vscode|'))) {
      this.requireCorporate();
    }
    if (row.pending.length) {
      await applyPlanned(this.p, id, row.pending, this.journal);
    }
    this.tests.delete(id);
    return row.pending.filter((e) => !e.claimOnly);
  }

  private resolve = (settingId: string) => settingFromId(settingId, this.p, this.options.vscode);

  async previewUndo(id: string): Promise<string> {
    const { planned, unknown } = await planUndo(id, this.journal, this.resolve);
    const label = id === PROXY_ID ? 'Proxy settings' : this.tool(id).label;
    return renderPreview(this.p, `${label}: undo`, planned, [], unknown.map((u) => `Cannot undo here (open VS Code to undo it): ${u}`));
  }

  async undo(id: string): Promise<PlannedEdit[]> {
    const { planned } = await planUndo(id, this.journal, this.resolve);
    await applyUndo(this.p, id, planned, this.journal);
    this.tests.delete(id);
    return planned;
  }

  /** Tools with changes recorded, the proxy settings last. */
  appliedTools(): string[] {
    return this.journal.tools().sort((a, b) => (a === PROXY_ID ? 1 : b === PROXY_ID ? -1 : 0));
  }

  async test(id: string, ctx?: ToolContext): Promise<TestResult> {
    const tool = this.tool(id);
    ctx ??= await this.context();
    const d = await tool.detect(ctx);
    let result: TestResult;
    if (!d.installed) {
      result = { outcome: 'not-installed', summary: 'Not installed' };
    } else if (!tool.test) {
      result = { outcome: 'skipped', summary: 'No test for this one' };
    } else {
      fs.mkdirSync(ctx.tmpDir, { recursive: true });
      try {
        result = await tool.test(ctx, d);
      } catch (err) {
        result = { outcome: 'error', summary: (err as Error).message };
      }
    }
    this.tests.set(id, result);
    return result;
  }

  async testAll(onResult?: (id: string, result: TestResult) => void): Promise<Map<string, TestResult>> {
    const ctx = await this.context(fs.mkdtempSync(path.join(os.tmpdir(), 'corporate-network-doctor-')));
    const results = new Map<string, TestResult>();
    try {
      // A few at a time: some tests start a JVM or a Python interpreter.
      const queue = TOOLS.map((t) => t.id);
      const worker = async () => {
        for (let id = queue.shift(); id; id = queue.shift()) {
          const result = await this.test(id, ctx);
          results.set(id, result);
          onResult?.(id, result);
        }
      };
      await Promise.all([worker(), worker(), worker(), worker()]);
    } finally {
      fs.rmSync(ctx.tmpDir, { recursive: true, force: true });
    }
    return results;
  }

  lastTest(id: string): TestResult | undefined {
    return this.tests.get(id);
  }

  proxies(): Promise<ProxySource[]> {
    return detectProxies({ p: this.p, vscode: this.options.vscode });
  }

  async planProxy(proxy: string, noProxy: string | undefined): Promise<{ planned: PlannedEdit[]; text: string }> {
    const planned = await planApply(PROXY_ID, await proxyDesired(this.p, proxy, noProxy, this.options.vscode), this.journal);
    const text = await renderPreview(this.p, `Use ${redactProxy(proxy)} as the proxy for every tool`, planned, [], [
      'Most tools read HTTPS_PROXY, HTTP_PROXY and NO_PROXY. Tool settings that name a different proxy are changed to match.',
      ...(/@/.test(proxy) ? ['The proxy URL includes a user name and password: they are stored in plain text, readable only by you.'] : []),
    ]);
    return { planned, text };
  }

  async applyProxy(proxy: string, noProxy: string | undefined): Promise<PlannedEdit[]> {
    const { planned } = await this.planProxy(proxy, noProxy);
    if (planned.length) {
      await applyPlanned(this.p, PROXY_ID, planned, this.journal);
    }
    return planned;
  }
}
