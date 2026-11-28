import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pemBlocks } from '../src/certs';
import { Doctor } from '../src/doctor';
import { envFile, parseEnvFile } from '../src/env';
import { publicRoots, SystemStore } from '../src/systemStore';
import { fixture, hasProgram, makePki, Pki, startServer, tempHome, TempHome, touchesRealUserEnv } from './helpers';
import { loadCertificateFile } from '../src/certs';
import { X509Certificate } from 'node:crypto';

const corpRoot = () => new X509Certificate(loadCertificateFile(fixture('corp-root.pem')).pems[0]);

describe('Doctor without a network', () => {
  let h: TempHome;
  let doctor: Doctor;
  const store: SystemStore = { source: 'test store', certs: publicRoots().slice(0, 5) };

  before(() => {
    // Shell start-up file conventions, so nothing touches the real user environment on Windows.
    h = tempHome({ os: 'linux' });
    doctor = new Doctor(h.p, { readSystemStore: async () => store });
  });

  after(() => h.cleanup());

  test('nothing pointing at the bundle is planned before a corporate root is chosen', async () => {
    writeFileSync(path.join(h.home, '.npmrc'), 'strict-ssl=false\n');
    const npm = await doctor.status('npm');
    if (npm.detection.installed) {
      assert.deepEqual(npm.pending.map((e) => [e.setting.label.replace(/\\/g, '/'), e.after]), [['~/.npmrc: strict-ssl', undefined]], 'turning checks back on needs no bundle');
    }
    const node = await doctor.status('node');
    assert.deepEqual(node.pending, []);
    assert.deepEqual(await doctor.apply('node'), [], 'nothing to apply yet');
    writeFileSync(path.join(h.home, '.npmrc'), '');
  });

  test('choosing a corporate root writes it, one .crt per certificate, and a bundle with the public roots', async () => {
    const result = await doctor.setCorporate([corpRoot()], 'corp-root.pem');
    const bundle = pemBlocks(readFileSync(result.file, 'utf8'));
    assert.equal(bundle[0].fingerprint256, corpRoot().fingerprint256);
    assert.ok(bundle.length >= publicRoots().length + 1);
    assert.deepEqual(doctor.bundle().missing, []);
    assert.equal(readFileSync(path.join(h.p.dataDir, 'corporate-1.crt'), 'utf8'), corpRoot().toString());
    assert.equal(await doctor.corporateInOsStore(), false);
    store.certs = [...store.certs, corpRoot()];
    assert.equal(await doctor.corporateInOsStore(), true);
  });

  test('every installed tool gets a plan, and settings that turn checks off are removed in it', async () => {
    writeFileSync(path.join(h.home, '.npmrc'), 'registry=https://nexus.corp/npm/\nstrict-ssl=false\n');
    writeFileSync(path.join(h.home, '.wgetrc'), 'check_certificate = off\n');
    const rows = await doctor.statusAll();
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    if (byId.npm.detection.installed) {
      assert.deepEqual(byId.npm.pending.map((e) => [e.setting.label.replace(/\\/g, '/'), e.after]), [
        ['~/.npmrc: cafile', doctor.bundle().file],
        ['~/.npmrc: strict-ssl', undefined],
      ]);
      const { text } = await doctor.previewApply('npm');
      assert.match(text, /-strict-ssl=false\n\+cafile=.*ca-bundle\.pem/);
    }
    if (byId.wget.detection.installed) {
      assert.deepEqual(byId.wget.pending.map((e) => e.after), [doctor.bundle().file, undefined]);
    }
    if (byId.node.detection.installed) {
      assert.deepEqual(byId.node.pending.map((e) => e.setting.id), ['env|NODE_EXTRA_CA_CERTS']);
    }
    assert.deepEqual(byId.vscode.detection, { installed: false, version: undefined }, 'outside VS Code');
    assert.deepEqual(byId['system-store'].manual, [], 'the corporate root is in the (test) OS store');
  });

  test('apply and undo npm leave ~/.npmrc exactly as it was', { skip: !hasProgram('npm') && 'needs npm' }, async () => {
    const npmrc = path.join(h.home, '.npmrc');
    const original = readFileSync(npmrc, 'utf8');
    await doctor.apply('npm');
    assert.equal(readFileSync(npmrc, 'utf8'), `registry=https://nexus.corp/npm/\ncafile=${doctor.bundle().file}\n`);
    assert.deepEqual((await doctor.status('npm')).pending, []);
    assert.match(await doctor.previewUndo('npm'), /\+strict-ssl=false/);
    await doctor.undo('npm');
    assert.equal(readFileSync(npmrc, 'utf8'), original);
  });

  test('Python and uv share SSL_CERT_FILE: undoing one keeps it for the other', { skip: !(hasProgram('python3') && hasProgram('uv')) && 'needs python3 and uv' }, async () => {
    await doctor.apply('python');
    await doctor.apply('uv');
    assert.deepEqual(doctor.journal.get('uv')?.edits.map((e) => e.id), ['env|SSL_CERT_FILE']);
    await doctor.undo('python');
    const vars = parseEnvFile(readFileSync(envFile(h.p), 'utf8'));
    assert.equal(vars.SSL_CERT_FILE, doctor.bundle().file);
    assert.equal(vars.REQUESTS_CA_BUNDLE, undefined);
    await doctor.undo('uv');
    assert.equal(existsSync(envFile(h.p)), false);
  });
});

/**
 * The real thing: an HTTPS server signed by a fake "Zscaler" root, and the real tools installed
 * on this machine. Each must fail with a certificate error first, and connect after Apply.
 */
describe('real tools behind a TLS-inspecting server', { skip: (!hasProgram('openssl', ['version']) && 'needs openssl') || (touchesRealUserEnv && 'sets real user environment variables on Windows: runs on CI only') }, () => {
  let pki: Pki;
  let server: Awaited<ReturnType<typeof startServer>>;
  let h: TempHome;
  let doctor: Doctor;
  let storeCerts: X509Certificate[] = [];
  const candidates = ['node', 'npm', 'pnpm', 'python', 'pip', 'uv', 'git', 'curl', 'wget', 'java'];

  before(async () => {
    pki = makePki();
    server = await startServer(pki);
    storeCerts = [...publicRoots(), pki.root];
    h = tempHome();
    doctor = new Doctor(h.p, {
      readSystemStore: async () => ({ source: 'test store', certs: storeCerts }),
      testServer: server.url,
      timeoutMs: 120_000,
    });
  });

  after(async () => {
    await server?.close();
    rmSync(pki.dir, { recursive: true, force: true });
    h?.cleanup();
  });

  test('the corporate root is found automatically in the OS store from the inspected chain', async () => {
    const checks = await doctor.inspect([`localhost:${server.port}`]);
    assert.equal(checks[0].inspected, true);
    const suggestion = await doctor.suggestCorporate(checks);
    assert.deepEqual(suggestion.matched.map((c) => c.fingerprint256), [pki.root.fingerprint256]);
    await doctor.setCorporate(suggestion.matched, 'test store');
    // The real programs do not see the test store: on Windows, git and curl use the real Windows store.
    storeCerts = publicRoots();
    await doctor.systemStore(true);
  });

  for (const id of candidates) {
    test(`${id}: certificate error before, trusted after Apply, certificate error again after Undo`, async (t) => {
      const before = await doctor.test(id);
      if (before.outcome === 'not-installed' || before.outcome === 'skipped') {
        t.skip(`${id}: ${before.summary}`);
        return;
      }
      assert.equal(before.outcome, 'certificate', `${id} before: ${before.summary}\n${before.output ?? ''}`);
      const status = await doctor.status(id);
      if (!status.pending.length && status.manual.length) {
        t.skip(`${id} only trusts the operating system store, which needs administrator rights: ${status.notes.join(' ')}`);
        return;
      }
      await doctor.apply(id);
      try {
        const afterApply = await doctor.test(id);
        // The test server answers 404 to most paths, so "error" (not a certificate error) also means TLS worked.
        assert.ok(['trusted', 'error'].includes(afterApply.outcome), `${id} after apply: ${afterApply.outcome} ${afterApply.summary}\n${afterApply.output ?? ''}`);
      } finally {
        await doctor.undo(id);
      }
      const afterUndo = await doctor.test(id);
      assert.equal(afterUndo.outcome, 'certificate', `${id} after undo: ${afterUndo.summary}`);
    });
  }
});
