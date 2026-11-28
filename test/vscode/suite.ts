// Checks that need a real VS Code: commands, the panel, the preview editor, VS Code settings,
// terminal environment, and the TLS check going through VS Code's own networking.
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Api } from '../../src/extension';
import type { ViewState } from '../../src/controller';
import { hasProgram, makePki, startServer } from '../helpers';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(what: string, check: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 30_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) {
      return value;
    }
    if (Date.now() > end) {
      throw new Error(`Timed out waiting for ${what}`);
    }
    await sleep(200);
  }
}

const results: Array<[string, string | undefined]> = [];

async function check(name: string, body: () => Promise<void>): Promise<void> {
  try {
    await body();
    results.push([name, undefined]);
    console.log(`  ✓ ${name}`);
  } catch (err) {
    results.push([name, (err as Error).stack ?? String(err)]);
    console.log(`  ✗ ${name}\n${(err as Error).stack}`);
  }
}

export async function run(): Promise<void> {
  assert.equal(os.homedir(), process.env.CND_TEST_HOME, 'running with a temporary HOME');
  const ext = vscode.extensions.getExtension<Api>('notsujansharma.corporate-network-doctor');
  assert.ok(ext, 'extension is loaded');
  const { controller } = await ext.activate();
  let state: ViewState | undefined;
  controller.onState((s) => (state = s));
  const config = vscode.workspace.getConfiguration();

  await check('every command in package.json is registered', async () => {
    const all = new Set(await vscode.commands.getCommands(true));
    for (const c of ext.packageJSON.contributes.commands as Array<{ command: string }>) {
      assert.ok(all.has(c.command), c.command);
    }
  });

  await check('the Network Doctor panel opens and finds the tools', async () => {
    await vscode.commands.executeCommand('networkDoctor.open');
    await until('the panel tab', () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).find((t) => t.label === 'Network Doctor'));
    const tools = await until('tool rows', () => !state?.loadingTools && state?.tools);
    assert.equal(tools.find((t) => t.id === 'vscode')?.installed, true, 'the VS Code row knows it runs in VS Code');
    assert.ok(tools.find((t) => t.id === 'node')?.installed, 'node is found on PATH');
  });

  await check('an HTTPS request from the extension host is trusted (VS Code networking)', async () => {
    const result = await controller.doctor.test('vscode');
    assert.equal(result.outcome, 'trusted', result.summary);
  });

  if (hasProgram('openssl', ['version'])) {
    await check('the TLS check sees an inspecting server through VS Code networking, and finds its root', async () => {
      const pki = makePki();
      const server = await startServer(pki);
      try {
        await config.update('networkDoctor.hosts', [`localhost:${server.port}`, 'registry.npmjs.org'], vscode.ConfigurationTarget.Global);
        await vscode.commands.executeCommand('networkDoctor.checkNetwork');
        const inspection = await until('inspection results', () => !state?.inspecting && state?.inspection);
        assert.equal(inspection[0].inspected, true);
        assert.equal(inspection[0].vendor, 'Zscaler');
        assert.equal(inspection[1].inspected, false, inspection[1].error ?? 'registry.npmjs.org has a public certificate');
        await controller.doctor.setCorporate([new X509Certificate(readFileSync(pki.rootFile))], 'test');
        await controller.refreshCertificates();
        assert.equal(state?.corporate[0]?.commonName, 'Zscaler Root CA (test)');
        assert.equal(state?.bundle.exists, true);
      } finally {
        await server.close();
        rmSync(pki.dir, { recursive: true, force: true });
        await config.update('networkDoctor.hosts', undefined, vscode.ConfigurationTarget.Global);
      }
    });
  }

  await check('Preview opens the exact change in a diff editor', async () => {
    await controller.preview('node');
    const editor = await until('preview editor', () => vscode.window.visibleTextEditors.find((e) => e.document.uri.scheme === 'network-doctor-preview'));
    assert.equal(editor.document.languageId, 'diff');
    assert.match(editor.document.getText(), /NODE_EXTRA_CA_CERTS/);
    assert.match(editor.document.getText(), /\+\+\+ ~\/\.bashrc|\+\+\+ ~\/\.profile/);
  });

  await check('Apply sets NODE_EXTRA_CA_CERTS for new VS Code terminals; Undo removes it', async () => {
    await controller.doctor.apply('node');
    await controller.syncTerminalEnvironment();
    const out = path.join(os.homedir(), 'terminal-env.txt');
    const terminal = vscode.window.createTerminal({ name: 'env check', shellPath: '/bin/sh', shellArgs: ['-c', `printf %s "$NODE_EXTRA_CA_CERTS" > "${out}"`] });
    await until('the terminal to write the file', () => existsSync(out) && readFileSync(out, 'utf8'));
    terminal.dispose();
    assert.equal(readFileSync(out, 'utf8'), controller.doctor.bundle().file);
    await controller.doctor.undo('node');
    await controller.syncTerminalEnvironment();
    rmSync(out);
    const after = vscode.window.createTerminal({ name: 'env check 2', shellPath: '/bin/sh', shellArgs: ['-c', `printf %s "\${NODE_EXTRA_CA_CERTS:-unset}" > "${out}"`] });
    await until('the second terminal', () => existsSync(out) && readFileSync(out, 'utf8'));
    after.dispose();
    assert.equal(readFileSync(out, 'utf8'), 'unset');
  });

  await check('VS Code row: http.proxyStrictSSL=false is turned back on, and Undo restores it', async () => {
    await config.update('http.proxyStrictSSL', false, vscode.ConfigurationTarget.Global);
    try {
      const row = await controller.doctor.status('vscode');
      assert.deepEqual(row.pending.map((e) => [e.setting.label, e.after]), [['VS Code setting http.proxyStrictSSL', undefined]]);
      await controller.doctor.apply('vscode');
      assert.equal(vscode.workspace.getConfiguration().inspect('http.proxyStrictSSL')?.globalValue, undefined);
      assert.equal(vscode.workspace.getConfiguration().get('http.proxyStrictSSL'), true);
      await controller.doctor.undo('vscode');
      assert.equal(vscode.workspace.getConfiguration().inspect('http.proxyStrictSSL')?.globalValue, false);
    } finally {
      await config.update('http.proxyStrictSSL', undefined, vscode.ConfigurationTarget.Global);
    }
  });

  await check('Test All runs every tool and reports each one', async () => {
    const tested = await controller.doctor.testAll();
    assert.equal(tested.size, (await controller.doctor.statusAll()).length);
    const npm = tested.get('npm');
    assert.ok(npm && npm.outcome !== 'certificate', `npm: ${npm?.summary}`);
  });

  const failed = results.filter(([, error]) => error);
  console.log(`\n${results.length - failed.length} of ${results.length} checks passed in VS Code ${vscode.version}`);
  if (failed.length) {
    throw new Error(`${failed.length} check(s) failed: ${failed.map(([n]) => n).join('; ')}`);
  }
}
