import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { Journal, planApply } from '../src/engine';
import { findOnPath, quoteForCmd } from '../src/platform';
import { normaliseProxy, parseGsettings, parseScutil, parseWindowsInternetSettings, proxyDesired, redactProxy } from '../src/proxy';
import { readSystemStore } from '../src/systemStore';
import { classify } from '../src/testing';
import { javaToolOptions } from '../src/tools/java';
import { schannelOnly } from '../src/tools/system';
import { fakePlatform, fixture, tempHome } from './helpers';

test('Windows: programs are found with PATHEXT, and extensionless scripts are skipped', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cnd-path-'));
  try {
    writeFileSync(path.join(dir, 'npm'), '#!/bin/sh');
    writeFileSync(path.join(dir, 'npm.cmd'), '@echo off');
    const env = { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
    assert.equal(findOnPath('npm', env, 'win32'), path.join(dir, 'npm.cmd'));
    assert.equal(findOnPath('npm', env, 'linux'), path.join(dir, 'npm'));
    assert.equal(findOnPath('missing', env, 'win32'), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows: arguments for .cmd shims are quoted for cmd.exe', () => {
  assert.equal(quoteForCmd('ping'), 'ping');
  assert.equal(quoteForCmd('C:\\Users\\Jane Doe\\bundle.pem'), '"C:\\Users\\Jane Doe\\bundle.pem"');
  assert.equal(quoteForCmd('a&b'), '"a&b"');
  assert.equal(quoteForCmd('say "hi"'), '"say ""hi"""');
  assert.equal(quoteForCmd(''), '""');
});

test('test output is classified the way people read it', () => {
  const r = (stderr: string, code = 1) => classify({ code, stdout: '', stderr, notFound: false, timedOut: false }, 'cmd');
  const certificate = [
    'npm error code SELF_SIGNED_CERT_IN_CHAIN',
    'npm ERR! code UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    "pip: Could not fetch URL https://pypi.org/simple/six/: There was a problem confirming the ssl certificate: HTTPSConnectionPool(host='pypi.org', port=443): Max retries exceeded (Caused by SSLError(SSLCertVerificationError(1, '[SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed: unable to get local issuer certificate (_ssl.c:1006)')))",
    "fatal: unable to access 'https://github.com/x/y.git/': SSL certificate problem: self-signed certificate in certificate chain",
    "fatal: unable to access 'https://github.com/x/y.git/': server certificate verification failed. CAfile: none CRLfile: none",
    "fatal: unable to access 'https://github.com/x/y.git/': SSL certificate verification failed: certificate signer not trusted. (CAfile: /etc/ssl/certs/ca-certificates.crt CRLfile: none)",
    "pip: SSLError(SSLCertVerificationError('“pypi.org” certificate is not trusted'))",
    'Error: Get "https://adb-1.azuredatabricks.net/api/2.0/preview/scim/v2/Me": tls: failed to verify certificate: x509: certificate signed by unknown authority',
    'javax.net.ssl.SSLHandshakeException: PKIX path building failed: sun.security.provider.certpath.SunCertPathBuilderException: unable to find valid certification path to requested target',
    'curl: (60) SSL certificate problem: unable to get local issuer certificate',
    'curl: (60) schannel: SEC_E_UNTRUSTED_ROOT (0x80090325) - The certificate chain was issued by an authority that is not trusted.',
    'error: Request failed after 3 retries\n  Caused by: invalid peer certificate: UnknownIssuer',
    "ERROR: The certificate of ‘pypi.org’ is not trusted.\nERROR: The certificate of ‘pypi.org’ doesn't have a known issuer.",
    "ERROR: cannot verify pypi.org's certificate, issued by 'CN=Zscaler Intermediate Root CA': Unable to locally verify the issuer's authority.",
    "SSL validation failed for https://s3.amazonaws.com [SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed",
  ];
  for (const text of certificate) {
    assert.equal(r(text).outcome, 'certificate', text);
  }
  assert.equal(r('npm error code ENOTFOUND\nnpm error network request to https://registry.npmjs.org/ failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org').outcome, 'network');
  assert.equal(r('curl: (56) CONNECT tunnel failed, response 407').outcome, 'network');
  assert.equal(r('ERROR: No matching distribution found for six').outcome, 'error');
  assert.equal(r('', 0).outcome, 'trusted');
  assert.equal(classify({ code: null, stdout: '', stderr: '', notFound: true, timedOut: false }, 'x').outcome, 'not-installed');
  assert.equal(classify({ code: null, stdout: '', stderr: '', notFound: false, timedOut: true }, 'x').outcome, 'network');
  assert.equal(
    classify({ code: 254, stdout: '', stderr: 'An error occurred (403) when calling the HeadBucket operation: Forbidden', notFound: false, timedOut: false }, 'aws', (o) => /\(403\)/.test(o)).outcome,
    'trusted',
    'an answer from the server proves TLS worked',
  );
});

test("Windows' own curl (Schannel only) is told apart from curl builds that read CURL_CA_BUNDLE", () => {
  assert.equal(schannelOnly('curl 8.9.1 (Windows) libcurl/8.9.1 Schannel zlib/1.3 WinIDN'), true);
  assert.equal(schannelOnly('curl 8.11.0 (x86_64-w64-mingw32) libcurl/8.11.0 OpenSSL/3.2.3 (Schannel) zlib/1.3.1 brotli/1.1.0'), false, "Git for Windows' curl defaults to OpenSSL");
  assert.equal(schannelOnly('curl 8.5.0 (x86_64-pc-linux-gnu) libcurl/8.5.0 OpenSSL/3.0.13'), false);
});

test('Windows proxy settings, including per-scheme servers and PAC', () => {
  const output = [
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    '    ProxyEnable    REG_DWORD    0x1',
    '    ProxyServer    REG_SZ    http=proxy.corp:80;https=secure.corp:8443',
    '    ProxyOverride    REG_SZ    *.corp.example.com;<local>',
    '    AutoConfigURL    REG_SZ    http://wpad.corp/proxy.pac',
  ].join('\r\n');
  assert.deepEqual(parseWindowsInternetSettings(output), {
    source: 'Windows proxy settings',
    https: 'http://secure.corp:8443',
    http: 'http://proxy.corp:80',
    noProxy: '*.corp.example.com,localhost',
    pac: 'http://wpad.corp/proxy.pac',
  });
  assert.equal(parseWindowsInternetSettings('    ProxyEnable    REG_DWORD    0x0\n    ProxyServer    REG_SZ    old:8080'), undefined, 'a disabled proxy is not a proxy');
  assert.equal(parseWindowsInternetSettings('    ProxyEnable    REG_DWORD    0x1\n    ProxyServer    REG_SZ    one.corp:3128')?.https, 'http://one.corp:3128');
});

test('macOS and GNOME proxy settings', () => {
  const scutil = `<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
  }
  HTTPEnable : 1
  HTTPPort : 8080
  HTTPProxy : proxy.corp
  HTTPSEnable : 1
  HTTPSPort : 8080
  HTTPSProxy : proxy.corp
}`;
  assert.deepEqual(parseScutil(scutil), { source: 'macOS network settings', https: 'http://proxy.corp:8080', http: 'http://proxy.corp:8080', noProxy: '*.local,169.254/16', pac: undefined });
  assert.equal(parseScutil('<dictionary> {\n  HTTPEnable : 0\n}'), undefined);
  const gnome = [
    "org.gnome.system.proxy autoconfig-url ''",
    "org.gnome.system.proxy ignore-hosts ['localhost', '127.0.0.0/8', '::1']",
    "org.gnome.system.proxy mode 'manual'",
    "org.gnome.system.proxy.https host 'proxy.corp'",
    'org.gnome.system.proxy.https port 3128',
    "org.gnome.system.proxy.http host 'proxy.corp'",
    'org.gnome.system.proxy.http port 3128',
  ].join('\n');
  assert.deepEqual(parseGsettings(gnome), { source: 'GNOME proxy settings', https: 'http://proxy.corp:3128', http: 'http://proxy.corp:3128', noProxy: 'localhost,127.0.0.0/8,::1' });
  assert.equal(parseGsettings("org.gnome.system.proxy mode 'none'"), undefined);
  assert.deepEqual(parseGsettings("org.gnome.system.proxy mode 'auto'\norg.gnome.system.proxy autoconfig-url 'http://wpad/p.pac'"), { source: 'GNOME proxy settings', pac: 'http://wpad/p.pac' });
});

test('proxy URLs: passwords are hidden, and equivalent spellings compare equal', () => {
  assert.equal(redactProxy('http://jane:s3cret@proxy.corp:8080'), 'http://***@proxy.corp:8080');
  assert.equal(normaliseProxy('Proxy.Corp:8080/'), 'http://proxy.corp:8080');
  assert.equal(normaliseProxy(''), undefined);
});

test('one proxy everywhere: both spellings of the variables, and tool settings that disagree', async () => {
  const h = tempHome({ os: 'linux' });
  try {
    writeFileSync(path.join(h.home, '.npmrc'), 'https-proxy=http://old.corp:3128\n');
    mkdirSync(path.join(h.home, '.config', 'pip'), { recursive: true });
    writeFileSync(path.join(h.home, '.config', 'pip', 'pip.conf'), '[global]\nproxy = http://proxy.corp:8080\n');
    const desired = await proxyDesired(h.p, 'http://proxy.corp:8080', 'localhost,.corp');
    const label = (d: (typeof desired)[number]) => d.setting.label.replace(/\\/g, '/');
    const ids = desired.map((d) => `${d.setting.id.split('|')[0]}:${label(d).split(': ').pop()?.trim() ?? ''}=${d.value ?? ''}`);
    assert.ok(ids.includes('env:HTTPS_PROXY in ~/.corporate-network-doctor/env.sh=http://proxy.corp:8080'), ids.join('\n'));
    assert.ok(desired.some((d) => d.setting.id === 'env|no_proxy' && d.value === 'localhost,.corp'));
    assert.ok(desired.some((d) => label(d) === '~/.npmrc: https-proxy' && d.value === 'http://proxy.corp:8080'), 'npm disagreed, so it is aligned');
    assert.ok(!desired.some((d) => label(d).includes('pip.conf')), 'pip already agrees');
    const win = await proxyDesired(fakePlatform('win32', h.home, () => undefined), 'http://proxy.corp:8080', undefined);
    assert.deepEqual(win.filter((d) => d.setting.id.startsWith('env|')).map((d) => d.setting.id), ['env|HTTPS_PROXY', 'env|HTTP_PROXY', 'env|NO_PROXY'], 'Windows variables ignore case');
    const planned = await planApply('proxy', desired, new Journal(path.join(h.p.dataDir, 'j.json')));
    assert.ok(planned.length >= 5);
  } finally {
    h.cleanup();
  }
});

test('JAVA_TOOL_OPTIONS keeps other options and replaces our trust store flags', () => {
  const store = '/home/me/.corporate-network-doctor/java-truststore.p12';
  const ours = `-Djavax.net.ssl.trustStore=${store} -Djavax.net.ssl.trustStoreType=PKCS12 -Djavax.net.ssl.trustStorePassword=changeit`;
  assert.equal(javaToolOptions(undefined, store), ours);
  assert.equal(javaToolOptions(`-Xmx2g ${ours}`, store), `-Xmx2g ${ours}`, 'applying twice changes nothing');
  assert.equal(javaToolOptions('-Djavax.net.ssl.trustStore=/old.jks -Xmx2g', store), `-Xmx2g ${ours}`);
  assert.match(javaToolOptions(undefined, 'C:\\Users\\Jane Doe\\t.p12'), /trustStore="C:\\Users\\Jane Doe\\t\.p12"/);
});

test('the Windows store is read through PowerShell when Node cannot, and the macOS keychain through security', async () => {
  const pem = readFileSync(fixture('corp-root.pem'), 'utf8');
  const home = mkdtempSync(path.join(os.tmpdir(), 'cnd-store-'));
  try {
    const win = fakePlatform('win32', home, (command, args) => (command === 'powershell.exe' && args.join(' ').includes('Cert:\\LocalMachine\\Root') ? { stdout: pem + pem } : undefined));
    const store = await readSystemStore(win);
    // Node 22.15+ reads the store itself; only older versions (VS Code before 1.101) need PowerShell.
    if (win.calls.length) {
      assert.equal(store.certs.length, 1, 'duplicates removed');
      assert.equal(store.source, 'the Windows certificate store');
    }
    const mac = fakePlatform('darwin', home, (command, args) => (command === '/usr/bin/security' && args[0] === 'find-certificate' ? { stdout: pem } : undefined));
    const macStore = await readSystemStore(mac);
    if (mac.calls.length) {
      assert.equal(macStore.certs.length, 1);
      assert.ok(mac.calls[0].args.some((a) => a.endsWith('login.keychain-db')));
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
