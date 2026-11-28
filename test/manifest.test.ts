import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { TOOLS } from '../src/tools';

const root = path.join(__dirname, '..', '..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));

test('every contributed command is registered, and every registered command is contributed', () => {
  const source = readFileSync(path.join(root, 'src', 'extension.ts'), 'utf8');
  const registered = new Set([...source.matchAll(/'(networkDoctor\.[A-Za-z]+)':/g)].map((m) => m[1]));
  const contributed = new Set((pkg.contributes.commands as Array<{ command: string }>).map((c) => c.command));
  assert.deepEqual([...registered].sort(), [...contributed].sort());
});

test('no setting can turn certificate checks off or hold a secret', () => {
  for (const key of Object.keys(pkg.contributes.configuration.properties)) {
    assert.doesNotMatch(key, /insecure|verify|strict|reject|secret|password|token/i, key);
  }
});

test('no tool ever sets a value that turns certificate checks off', async () => {
  const source = TOOLS.map((t) => t.desired.toString()).join('\n');
  assert.doesNotMatch(source, /NODE_TLS_REJECT_UNAUTHORIZED|PYTHONHTTPSVERIFY|value: 'false'|value: '0'|--insecure|-k\b|sslVerify', value: 'false/);
});

test('tool ids are unique', () => {
  assert.equal(new Set(TOOLS.map((t) => t.id)).size, TOOLS.length);
});

test('has what the Marketplace needs, and cannot be published to npm by accident', () => {
  assert.equal(pkg.publisher, 'notsujansharma');
  assert.equal(pkg.name, 'corporate-network-doctor');
  assert.equal(pkg.license, 'MIT');
  assert.equal(pkg.private, true);
  assert.deepEqual(pkg.activationEvents, []);
  assert.equal(pkg.repository.url, 'https://github.com/NotSujanSharma/corporate-network-doctor.git');
  assert.ok(readFileSync(path.join(root, pkg.icon)).length > 0);
  assert.ok(readFileSync(path.join(root, 'LICENSE'), 'utf8').startsWith('MIT License'));
  for (const file of ['media/panel.js', 'media/panel.css', 'README.md', 'CHANGELOG.md']) {
    assert.ok(readFileSync(path.join(root, file)).length > 0, file);
  }
  const workflow = readFileSync(path.join(root, '.github', 'workflows', 'publish.yml'), 'utf8');
  assert.match(workflow, /vsce publish --oidc --packagePath corporate-network-doctor-\*\.vsix/);
  assert.match(workflow, /--title "Corporate Network Doctor \$version"/);
});
