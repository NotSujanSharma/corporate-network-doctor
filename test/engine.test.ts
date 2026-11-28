import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { applyPlanned, applyUndo, Journal, planApply, planUndo, renderPreview } from '../src/engine';
import { BEGIN, envFile, EnvSetting, fishFile, parseEnvFile, startupFiles } from '../src/env';
import { FileSetting, GitSetting, Setting } from '../src/settings';
import { settingFromId } from '../src/tools';
import { fakePlatform, hasProgram, tempHome } from './helpers';

const journalOf = (p: { dataDir: string }) => new Journal(path.join(p.dataDir, 'journal.json'));

test('env.sh round-trips values with quotes and spaces', async () => {
  const h = tempHome({ os: 'linux' });
  try {
    const setting = new EnvSetting(h.p, 'JAVA_TOOL_OPTIONS');
    const journal = journalOf(h.p);
    const value = `-Dx="a b" -Dy=it's`;
    await applyPlanned(h.p, 'java', await planApply('java', [{ setting, value, why: '' }], journal), journal);
    assert.equal(await setting.read(), value);
    assert.equal(parseEnvFile(readFileSync(envFile(h.p), 'utf8')).JAVA_TOOL_OPTIONS, value);
    const sh = hasProgram('sh', ['-c', 'true']);
    if (sh) {
      const { execFileSync } = await import('node:child_process');
      assert.equal(execFileSync('sh', ['-c', `. "${envFile(h.p)}"; printf %s "$JAVA_TOOL_OPTIONS"`]).toString(), value, 'a real shell reads the same value');
    }
  } finally {
    h.cleanup();
  }
});

test('the first variable adds a source block to start-up files; the last one removes it again', async () => {
  const h = tempHome({ os: 'linux' });
  try {
    writeFileSync(path.join(h.home, '.bashrc'), '# my bashrc\nalias ll="ls -l"\n');
    writeFileSync(path.join(h.home, '.zshrc'), '# zsh user\n');
    mkdirSync(path.join(h.home, '.config', 'fish'), { recursive: true });
    assert.deepEqual(startupFiles(h.p).map((f) => path.basename(f)), ['.bashrc', '.zshenv']);
    const journal = journalOf(h.p);
    const node = new EnvSetting(h.p, 'NODE_EXTRA_CA_CERTS');
    const planned = await planApply('node', [{ setting: node, value: '/b.pem', why: 'test' }], journal);
    const preview = (await renderPreview(h.p, 'Node.js', planned)).replace(/\\/g, '/');
    assert.match(preview, /NODE_EXTRA_CA_CERTS in ~\/\.corporate-network-doctor\/env\.sh: \(not set\)  →  \/b\.pem/);
    assert.match(preview, /\+\+\+ ~\/\.bashrc\n@@ .* @@\n # my bashrc\n alias ll="ls -l"\n\+\n\+# >>> corporate-network-doctor >>>/);
    assert.match(preview, /--- \/dev\/null\n\+\+\+ ~\/\.zshenv/);
    await applyPlanned(h.p, 'node', planned, journal);

    const bashrc = readFileSync(path.join(h.home, '.bashrc'), 'utf8');
    assert.equal(bashrc, '# my bashrc\nalias ll="ls -l"\n\n# >>> corporate-network-doctor >>>\n[ -f "$HOME/.corporate-network-doctor/env.sh" ] && . "$HOME/.corporate-network-doctor/env.sh"\n# <<< corporate-network-doctor <<<\n');
    assert.ok(readFileSync(path.join(h.home, '.zshenv'), 'utf8').includes(BEGIN));
    assert.equal(readFileSync(fishFile(h.p), 'utf8').split('\n')[1], "set -gx NODE_EXTRA_CA_CERTS '/b.pem'");
    if (process.platform !== 'win32') {
      assert.equal((await import('node:fs')).statSync(envFile(h.p)).mode & 0o777, 0o600, 'proxy passwords may be in it');
    }

    // A second variable does not add a second block.
    const curl = new EnvSetting(h.p, 'CURL_CA_BUNDLE');
    await applyPlanned(h.p, 'curl', await planApply('curl', [{ setting: curl, value: '/b.pem', why: '' }], journal), journal);
    assert.equal(readFileSync(path.join(h.home, '.bashrc'), 'utf8').split(BEGIN).length, 2);

    await applyUndo(h.p, 'node', (await planUndo('node', journal, (id) => settingFromId(id, h.p))).planned, journal);
    assert.equal(await node.read(), undefined);
    assert.equal(await curl.read(), '/b.pem');
    assert.ok(readFileSync(path.join(h.home, '.bashrc'), 'utf8').includes(BEGIN));

    await applyUndo(h.p, 'curl', (await planUndo('curl', journal, (id) => settingFromId(id, h.p))).planned, journal);
    assert.equal(readFileSync(path.join(h.home, '.bashrc'), 'utf8'), '# my bashrc\nalias ll="ls -l"\n', 'the start-up file is exactly as it was');
    assert.equal(existsSync(path.join(h.home, '.zshenv')), false, 'a start-up file we created is removed');
    assert.equal(existsSync(envFile(h.p)), false);
    assert.equal(existsSync(fishFile(h.p)), false);
    assert.deepEqual(journal.tools(), []);
    assert.ok(readdirSync(path.join(h.p.dataDir, 'backups')).length > 0, 'originals were backed up');
  } finally {
    h.cleanup();
  }
});

test('two tools that need the same setting: undoing one keeps it, undoing both restores the original', async () => {
  const h = tempHome();
  try {
    const npmrc = path.join(h.home, '.npmrc');
    writeFileSync(npmrc, 'cafile=/old/zscaler.pem\n');
    const journal = journalOf(h.p);
    const cafile = () => new FileSetting(h.p, npmrc, 'npmrc', undefined, 'cafile');
    const desired = () => [{ setting: cafile(), value: '/bundle.pem', why: '' }];

    await applyPlanned(h.p, 'npm', await planApply('npm', desired(), journal), journal);
    const pnpmPlan = await planApply('pnpm', desired(), journal);
    assert.equal(pnpmPlan.length, 1);
    assert.equal(pnpmPlan[0].claimOnly, true, 'already set by npm: pnpm only records that it relies on it');
    assert.equal(pnpmPlan[0].before, '/old/zscaler.pem');
    assert.match(await renderPreview(h.p, 'pnpm', pnpmPlan), /Nothing to change/);
    await applyPlanned(h.p, 'pnpm', pnpmPlan, journal);

    const undoNpm = await planUndo('npm', journal, (id) => settingFromId(id, h.p));
    assert.deepEqual(undoNpm.planned[0].keptFor, ['pnpm']);
    assert.match(await renderPreview(h.p, 'npm undo', undoNpm.planned), /kept, because pnpm still uses it/);
    await applyUndo(h.p, 'npm', undoNpm.planned, journal);
    assert.equal(await cafile().read(), '/bundle.pem');

    await applyUndo(h.p, 'pnpm', (await planUndo('pnpm', journal, (id) => settingFromId(id, h.p))).planned, journal);
    assert.equal(readFileSync(npmrc, 'utf8'), 'cafile=/old/zscaler.pem\n', 'back to the value from before either tool');
  } finally {
    h.cleanup();
  }
});

test('undo warns when the value was changed by something else since, and still restores it', async () => {
  const h = tempHome();
  try {
    const file = path.join(h.home, '.wgetrc');
    const journal = journalOf(h.p);
    const setting = new FileSetting(h.p, file, 'ini', undefined, 'ca_certificate');
    await applyPlanned(h.p, 'wget', await planApply('wget', [{ setting, value: '/bundle.pem', why: '' }], journal), journal);
    writeFileSync(file, 'ca_certificate = /someone/else.pem\n');
    const { planned } = await planUndo('wget', journal, (id) => settingFromId(id, h.p));
    assert.equal(planned[0].changedSince, '/someone/else.pem');
    assert.match(await renderPreview(h.p, 'wget undo', planned), /Changed by something else since it was set/);
    await applyUndo(h.p, 'wget', planned, journal);
    assert.equal(existsSync(file), true);
    assert.equal(readFileSync(file, 'utf8'), '');
  } finally {
    h.cleanup();
  }
});

test('git settings go through git config --global, and undo restores the earlier value', { skip: !hasProgram('git') && 'needs git' }, async () => {
  const h = tempHome();
  try {
    const journal = journalOf(h.p);
    const info = new GitSetting(h.p, 'http.sslCAInfo');
    const verify = new GitSetting(h.p, 'http.sslVerify');
    await h.p.exec('git', ['config', '--global', 'http.sslVerify', 'false']);
    await h.p.exec('git', ['config', '--global', 'http.sslCAInfo', '/old.pem']);
    const planned = await planApply('git', [
      { setting: info, value: '/bundle.pem', why: '' },
      { setting: verify, value: undefined, why: '' },
    ], journal);
    const preview = await renderPreview(h.p, 'Git', planned);
    assert.match(preview, /\$ git config --global http\.sslCAInfo \/bundle\.pem\n\$ git config --global --unset-all http\.sslVerify/);
    await applyPlanned(h.p, 'git', planned, journal);
    assert.equal(await info.read(), '/bundle.pem');
    assert.equal(await verify.read(), undefined);
    assert.match(readFileSync(path.join(h.home, '.gitconfig'), 'utf8'), /sslCAInfo = \/bundle\.pem/i);
    await applyUndo(h.p, 'git', (await planUndo('git', journal, (id) => settingFromId(id, h.p))).planned, journal);
    assert.equal(await info.read(), '/old.pem');
    assert.equal(await verify.read(), 'false', 'undo puts back exactly what was there, even an insecure setting');
  } finally {
    h.cleanup();
  }
});

test('Windows: variables are user environment variables set through PowerShell, and undo restores the old value', async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'cnd-win-'));
  try {
    const userEnv: Record<string, string> = { Path: 'C:\\x', NODE_EXTRA_CA_CERTS: 'C:\\old.pem' };
    const p = fakePlatform('win32', home, (command, args) => {
      if (command !== 'powershell.exe') {
        return undefined;
      }
      const script = args[args.length - 1];
      const set = /SetEnvironmentVariable\('([^']+)', (?:'((?:[^']|'')*)'|\$null), 'User'\)/.exec(script);
      if (set) {
        if (set[2] === undefined) {
          delete userEnv[set[1]];
        } else {
          userEnv[set[1]] = set[2].replace(/''/g, "'");
        }
        return {};
      }
      return { stdout: JSON.stringify(userEnv) };
    });
    const journal = journalOf(p);
    const setting = new EnvSetting(p, 'NODE_EXTRA_CA_CERTS');
    assert.equal(setting.label, 'user environment variable NODE_EXTRA_CA_CERTS');
    const planned = await planApply('node', [{ setting, value: "C:\\Users\\O'Brien\\.corporate-network-doctor\\ca-bundle.pem", why: '' }], journal);
    assert.equal(planned[0].before, 'C:\\old.pem');
    assert.match(await renderPreview(p, 'Node.js', planned), /\$ Set the user environment variable NODE_EXTRA_CA_CERTS=C:\\Users\\O'Brien/);
    await applyPlanned(p, 'node', planned, journal);
    assert.equal(userEnv.NODE_EXTRA_CA_CERTS, "C:\\Users\\O'Brien\\.corporate-network-doctor\\ca-bundle.pem");
    assert.equal(existsSync(path.join(home, '.bashrc')), false, 'no shell files on Windows');
    await applyUndo(p, 'node', (await planUndo('node', journal, (id) => settingFromId(id, p))).planned, journal);
    assert.equal(userEnv.NODE_EXTRA_CA_CERTS, 'C:\\old.pem');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('settings saved in the journal can be found again after a restart', () => {
  const h = tempHome();
  try {
    const settings: Setting[] = [
      new FileSetting(h.p, path.join(h.home, 'pip.conf'), 'ini', 'global', 'cert'),
      new GitSetting(h.p, 'http.sslCAInfo'),
      new EnvSetting(h.p, 'SSL_CERT_FILE'),
    ];
    for (const s of settings) {
      assert.equal(settingFromId(s.id, h.p)?.label, s.label);
    }
    assert.equal(settingFromId('vscode|http.proxy', h.p), undefined, 'VS Code settings need VS Code');
  } finally {
    h.cleanup();
  }
});
