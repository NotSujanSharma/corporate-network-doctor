import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getKey, setKey } from '../src/configFile';
import { unifiedDiff } from '../src/diff';

test('npmrc: set, replace and remove a key, keeping comments and other keys', () => {
  const text = '; my settings\nregistry=https://nexus.corp/npm/\nstrict-ssl=false\n';
  const withCa = setKey(text, 'npmrc', undefined, 'cafile', '/home/me/.corporate-network-doctor/ca-bundle.pem');
  assert.equal(withCa, '; my settings\nregistry=https://nexus.corp/npm/\nstrict-ssl=false\ncafile=/home/me/.corporate-network-doctor/ca-bundle.pem\n');
  assert.equal(getKey(withCa, 'npmrc', undefined, 'cafile'), '/home/me/.corporate-network-doctor/ca-bundle.pem');
  const noStrict = setKey(withCa, 'npmrc', undefined, 'strict-ssl', undefined);
  assert.equal(noStrict, '; my settings\nregistry=https://nexus.corp/npm/\ncafile=/home/me/.corporate-network-doctor/ca-bundle.pem\n');
  assert.equal(setKey(noStrict, 'npmrc', undefined, 'cafile', undefined), '; my settings\nregistry=https://nexus.corp/npm/\n');
  assert.equal(getKey('CAFILE="C:\\certs\\a b.pem"\n', 'npmrc', undefined, 'cafile'), 'C:\\certs\\a b.pem');
});

test('npmrc: duplicate keys collapse to one, the last value wins when reading', () => {
  const text = 'cafile=/a\nfoo=1\ncafile=/b\n';
  assert.equal(getKey(text, 'npmrc', undefined, 'cafile'), '/b');
  assert.equal(setKey(text, 'npmrc', undefined, 'cafile', '/c'), 'cafile=/c\nfoo=1\n');
});

test('a file that does not exist is created only when something is written to it', () => {
  assert.equal(setKey(undefined, 'npmrc', undefined, 'cafile', '/x'), 'cafile=/x\n');
  assert.equal(setKey(undefined, 'npmrc', undefined, 'cafile', undefined), undefined);
  assert.equal(setKey('cafile=/x\n', 'npmrc', undefined, 'cafile', undefined), '', 'an existing file is emptied, not deleted');
});

test('ini: sections are respected (pip.conf), and missing sections are added', () => {
  const pip = '[global]\ntimeout = 60\n\n[install]\ncert = /wrong/place\n';
  const out = setKey(pip, 'ini', 'global', 'cert', '/bundle.pem');
  assert.equal(out, '[global]\ntimeout = 60\ncert = /bundle.pem\n\n[install]\ncert = /wrong/place\n');
  assert.equal(getKey(out, 'ini', 'global', 'cert'), '/bundle.pem');
  assert.equal(getKey(out, 'ini', 'install', 'cert'), '/wrong/place');
  assert.equal(setKey('[install]\nuser = true\n', 'ini', 'global', 'cert', '/b'), '[install]\nuser = true\n\n[global]\ncert = /b\n');
  assert.equal(setKey(undefined, 'ini', 'global', 'cert', '/b'), '[global]\ncert = /b\n');
});

test('ini without sections (.wgetrc) and Windows line endings are kept', () => {
  const text = 'check_certificate = off\r\nretry_connrefused = on\r\n';
  assert.equal(setKey(text, 'ini', undefined, 'check_certificate', undefined), 'retry_connrefused = on\r\n');
  assert.equal(setKey(text, 'ini', undefined, 'ca_certificate', '/b'), 'check_certificate = off\r\nretry_connrefused = on\r\nca_certificate = /b\r\n');
});

test('yarnrc (Yarn 1) quotes values', () => {
  const out = setKey('# yarn lockfile v1\nregistry "https://r"\n', 'yarnrc', undefined, 'cafile', 'C:\\Users\\me\\bundle.pem');
  assert.equal(out, '# yarn lockfile v1\nregistry "https://r"\ncafile "C:\\\\Users\\\\me\\\\bundle.pem"\n');
  assert.equal(getKey(out, 'yarnrc', undefined, 'cafile'), 'C:\\Users\\me\\bundle.pem');
  assert.equal(getKey('strict-ssl false\n', 'yarnrc', undefined, 'strict-ssl'), 'false');
});

test('yaml: top-level keys only (.condarc, .yarnrc.yml), nested values untouched', () => {
  const condarc = 'channels:\n  - conda-forge\n  - defaults\nssl_verify: false\nproxy_servers:\n  https: http://proxy:8080\n';
  assert.equal(getKey(condarc, 'yaml', undefined, 'ssl_verify'), 'false');
  assert.equal(getKey(condarc, 'yaml', undefined, 'https'), undefined, 'nested keys are not top-level keys');
  const out = setKey(condarc, 'yaml', undefined, 'ssl_verify', 'C:\\Users\\me\\.corporate-network-doctor\\ca-bundle.pem');
  assert.equal(out, 'channels:\n  - conda-forge\n  - defaults\nssl_verify: "C:\\\\Users\\\\me\\\\.corporate-network-doctor\\\\ca-bundle.pem"\nproxy_servers:\n  https: http://proxy:8080\n');
  assert.equal(getKey(out, 'yaml', undefined, 'ssl_verify'), 'C:\\Users\\me\\.corporate-network-doctor\\ca-bundle.pem');
  assert.equal(setKey('a: 1\n', 'yaml', undefined, 'httpsCaFilePath', '/home/me/b.pem'), 'a: 1\nhttpsCaFilePath: /home/me/b.pem\n');
  assert.equal(setKey('a: 1\n', 'yaml', undefined, 'flag', 'true'), 'a: 1\nflag: "true"\n', 'strings that look like booleans are quoted');
});

test('unified diffs show only the change, with context', () => {
  const before = 'a\nb\nc\nd\ne\nf\ng\nh\n';
  const after = 'a\nb\nc\nd\nE\nf\ng\nh\ni\n';
  assert.equal(unifiedDiff('~/.npmrc', before, after), ['--- ~/.npmrc', '+++ ~/.npmrc', '@@ -2,7 +2,8 @@', ' b', ' c', ' d', '-e', '+E', ' f', ' g', ' h', '+i'].join('\n'));
  assert.equal(unifiedDiff('~/.npmrc', undefined, 'x\n'), ['--- /dev/null', '+++ ~/.npmrc', '@@ -0,0 +1,1 @@', '+x'].join('\n'));
  assert.equal(unifiedDiff('f', 'x\n', undefined), ['--- f', '+++ /dev/null', '@@ -1,1 +0,0 @@', '-x'].join('\n'));
});
