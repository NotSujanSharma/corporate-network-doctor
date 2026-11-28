import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { rmSync } from 'node:fs';
import * as tls from 'node:tls';
import { after, before, describe, test } from 'node:test';
import { bundleText } from '../src/bundle';
import { certificateWarnings, CertificateFileError, isSelfSigned, issued, loadCertificateFile, parseCertificates, pemBlocks, verifyChain } from '../src/certs';
import { analyseChain, checkHost, findIssuerPath, parseHost, recogniseVendor } from '../src/inspect';
import { publicRoots } from '../src/systemStore';
import { fixture, hasProgram, makePki, Pki, startServer } from './helpers';

const corpRoot = () => new X509Certificate(loadCertificateFile(fixture('corp-root.pem')).pems[0]);
const corpIntermediate = () => new X509Certificate(loadCertificateFile(fixture('corp-intermediate.pem')).pems[0]);
const leaf = () => new X509Certificate(loadCertificateFile(fixture('server-leaf.pem')).pems[0]);

test('reads PEM, DER (as exported by Windows) and PEM with a byte order mark and CRLF', () => {
  const pem = loadCertificateFile(fixture('corp-root.pem'));
  assert.equal(pem.certs[0].commonName, 'Example Corp Root CA');
  assert.equal(pem.certs[0].selfSigned, true);
  assert.equal(loadCertificateFile(fixture('corp-root.der.crt')).certs[0].fingerprint256, pem.certs[0].fingerprint256);
  assert.equal(loadCertificateFile(fixture('corp-root-windows.crt')).certs[0].commonName, 'Example Corp Root CA');
  assert.deepEqual(loadCertificateFile(fixture('corp-bundle.pem')).certs.map((c) => c.commonName), ['Example Corp Root CA', 'Example Corp Inspection CA']);
});

test('files that are not certificates give a clear error', () => {
  assert.throws(() => parseCertificates(Buffer.from('hello')), CertificateFileError);
  assert.throws(() => loadCertificateFile(fixture('garbage.crt')), /Base-64/);
  assert.throws(() => loadCertificateFile(fixture('missing.crt')), /Could not read the certificate file/);
});

test('warns about a file without a root, or with no CA certificate at all', () => {
  assert.deepEqual(certificateWarnings(loadCertificateFile(fixture('corp-root.pem')).certs), []);
  assert.match(certificateWarnings(loadCertificateFile(fixture('corp-intermediate.pem')).certs)[0], /no root/);
  assert.match(certificateWarnings(loadCertificateFile(fixture('server-leaf.pem')).certs)[0], /None of these is a CA/);
});

test('issued() and isSelfSigned() follow the real signatures', () => {
  assert.ok(isSelfSigned(corpRoot()));
  assert.ok(!isSelfSigned(corpIntermediate()));
  assert.ok(issued(corpRoot(), corpIntermediate()));
  assert.ok(issued(corpIntermediate(), leaf()));
  assert.ok(!issued(corpIntermediate(), corpRoot()), 'direction matters');
  assert.ok(!issued(corpRoot(), leaf()));
});

describe('verifyChain', () => {
  test('a chain leads to a trusted root through a presented intermediate', () => {
    const verdict = verifyChain([leaf(), corpIntermediate()], [corpRoot()]);
    assert.equal(verdict.ok, true);
    assert.equal(verdict.anchor?.fingerprint256, corpRoot().fingerprint256);
  });

  test('without the root: unable to get local issuer certificate, with the top of the chain', () => {
    const verdict = verifyChain([leaf(), corpIntermediate()], publicRoots());
    assert.equal(verdict.ok, false);
    assert.equal(verdict.problem, 'unable to get local issuer certificate');
    assert.equal(verdict.top?.fingerprint256, corpIntermediate().fingerprint256);
  });

  test('a presented root that is not trusted: self-signed certificate in certificate chain', () => {
    assert.equal(verifyChain([leaf(), corpIntermediate(), corpRoot()], publicRoots()).problem, 'self-signed certificate in certificate chain');
    assert.equal(verifyChain([corpRoot()], publicRoots()).problem, 'self-signed certificate');
  });

  test('a missing intermediate is not filled in from nowhere', () => {
    assert.equal(verifyChain([leaf()], [corpRoot()]).ok, false);
    assert.equal(verifyChain([leaf()], [corpRoot(), corpIntermediate()]).ok, true, 'an intermediate in the trust list is fine');
  });

  test('expired certificates fail', () => {
    const in2080 = Date.parse('2080-01-01');
    assert.match(verifyChain([leaf(), corpIntermediate()], [corpRoot()], in2080).problem ?? '', /expired/);
  });
});

test('vendors are recognised from certificate names', () => {
  assert.equal(recogniseVendor(['O=Zscaler Inc., CN=Zscaler Intermediate Root CA (zscalertwo.net)']), 'Zscaler');
  assert.equal(recogniseVendor(['CN=ca.acme.goskope.com']), 'Netskope');
  assert.equal(recogniseVendor(['CN=Cisco Umbrella Secondary SubCA']), 'Cisco Umbrella');
  assert.equal(recogniseVendor(['O=Palo Alto Networks, CN=Forward Trust']), 'Palo Alto Networks');
  assert.equal(recogniseVendor(['CN=Example Corp Root CA']), undefined);
});

test('host entries accept a port and tolerate URLs', () => {
  assert.deepEqual(parseHost('pypi.org'), { host: 'pypi.org', port: 443 });
  assert.deepEqual(parseHost('https://nexus.corp:8443/repository/'), { host: 'nexus.corp', port: 8443 });
});

test('the public roots alone do not trust a corporate chain; with the corporate root found in a store they do', () => {
  const check = analyseChain('adb-1.2.azuredatabricks.net', 443, [leaf(), corpIntermediate()]);
  assert.equal(check.inspected, true);
  assert.equal(check.publiclyTrusted, false);
  assert.equal(check.signedBy, 'Example Corp Root CA');
  assert.equal(check.nameMismatch, undefined);
  const store = [...publicRoots(), corpRoot()];
  assert.deepEqual(findIssuerPath(check.chainPems, store).map((c) => c.fingerprint256), [corpRoot().fingerprint256]);
  // A store with the intermediate too: follow it up to the root, root last.
  assert.deepEqual(findIssuerPath(check.chainPems, [corpIntermediate(), corpRoot()]).map((c) => c.subject.split('\n').pop()), ['CN=Example Corp Inspection CA', 'CN=Example Corp Root CA']);
  assert.deepEqual(findIssuerPath(check.chainPems, publicRoots()), []);
  assert.match(analyseChain('example.com', 443, [leaf(), corpIntermediate()]).nameMismatch ?? '', /not example\.com/);
});

test('the bundle has the public roots, the OS store and the corporate roots, corporate first and labelled', () => {
  const extra = corpIntermediate();
  const { text, count } = bundleText({ source: 'test store', certs: [publicRoots()[0], extra] }, [corpRoot()], new Date('2026-11-28'));
  const certs = pemBlocks(text);
  assert.equal(count, certs.length);
  assert.equal(certs.length, tls.rootCertificates.length + 2, 'public roots + the extra store certificate + the corporate root, without duplicates');
  assert.equal(certs[0].fingerprint256, corpRoot().fingerprint256);
  assert.match(text, /# Corporate: Example Corp Root CA \(valid until 2076-11-14\)/);
  assert.match(text, /built by Corporate Network Doctor on 2026-11-28/);
});

describe('a TLS-inspecting server', { skip: !hasProgram('openssl', ['version']) && 'needs openssl' }, () => {
  let pki: Pki;
  let server: Awaited<ReturnType<typeof startServer>>;

  before(async () => {
    pki = makePki();
    server = await startServer(pki);
  });

  after(async () => {
    await server?.close();
    rmSync(pki.dir, { recursive: true, force: true });
  });

  test('is detected, with the vendor, who signed it, and the chain', async () => {
    const check = await checkHost(`localhost:${server.port}`);
    assert.equal(check.error, undefined);
    assert.equal(check.inspected, true);
    assert.equal(check.vendor, 'Zscaler');
    assert.equal(check.signedBy, 'Zscaler Root CA (test)');
    assert.deepEqual(check.chain.map((c) => c.commonName), ['localhost', 'Zscaler Intermediate Root CA (test)']);
    assert.equal(check.problem, 'unable to get local issuer certificate');
    assert.equal(findIssuerPath(check.chainPems, [...publicRoots(), pki.root])[0].fingerprint256, pki.root.fingerprint256);
  });

  test('a server that cannot be reached is reported as such, not as inspection', async () => {
    const check = await checkHost('localhost:1', 3000);
    assert.equal(check.inspected, false);
    assert.match(check.error ?? '', /ECONNREFUSED/);
  });
});
