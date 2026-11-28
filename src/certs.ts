import { X509Certificate } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface CertInfo {
  subject: string;
  commonName: string;
  issuer: string;
  issuerCommonName: string;
  validTo: string;
  expired: boolean;
  isCA: boolean;
  selfSigned: boolean;
  fingerprint256: string;
}

const PEM_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

export function expandHome(file: string, homeDir: string): string {
  return path.resolve(file.trim().replace(/^~(?=$|[/\\])/, homeDir));
}

function firstValue(dn: string, key: string): string | undefined {
  return dn
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.startsWith(`${key}=`))
    ?.slice(key.length + 1);
}

function displayName(dn: string): string {
  return firstValue(dn, 'CN') ?? firstValue(dn, 'OU') ?? firstValue(dn, 'O') ?? dn.split('\n')[0];
}

export function isSelfSigned(cert: X509Certificate): boolean {
  return cert.subject === cert.issuer && cert.checkIssued(cert) && cert.verify(cert.publicKey);
}

export function describeCert(cert: X509Certificate, now = Date.now()): CertInfo {
  return {
    subject: cert.subject.split('\n').join(', '),
    commonName: displayName(cert.subject),
    issuer: cert.issuer.split('\n').join(', '),
    issuerCommonName: displayName(cert.issuer),
    validTo: new Date(cert.validTo).toISOString().slice(0, 10),
    expired: Date.parse(cert.validTo) < now,
    isCA: cert.ca,
    selfSigned: isSelfSigned(cert),
    fingerprint256: cert.fingerprint256,
  };
}

export class CertificateFileError extends Error {
  override name = 'CertificateFileError';
}

/** Splits PEM text into certificates, skipping blocks OpenSSL cannot parse. */
export function pemBlocks(text: string): X509Certificate[] {
  const certs: X509Certificate[] = [];
  for (const block of text.match(PEM_BLOCK) ?? []) {
    try {
      certs.push(new X509Certificate(block));
    } catch {
      // Skip anything unreadable, as OpenSSL does when loading a bundle.
    }
  }
  return certs;
}

/** Reads certificates from PEM text (one or many) or a single DER certificate, as exported by Windows or macOS. */
export function parseCertificates(data: Buffer): { pems: string[]; certs: CertInfo[] } {
  const text = data.toString('utf8');
  const blocks = text.match(PEM_BLOCK);
  let x509s: X509Certificate[];
  try {
    x509s = blocks ? blocks.map((block) => new X509Certificate(block)) : [new X509Certificate(data)];
  } catch {
    throw new CertificateFileError(
      'No certificate could be read from this file. Export it as "Base-64 encoded X.509 (.cer/.crt)" or "DER encoded binary X.509", or use a PEM file.',
    );
  }
  return { pems: x509s.map((c) => c.toString()), certs: x509s.map((c) => describeCert(c)) };
}

export function loadCertificateFile(file: string): { pems: string[]; certs: CertInfo[] } {
  let data: Buffer;
  try {
    data = fs.readFileSync(file);
  } catch (err) {
    throw new CertificateFileError(`Could not read the certificate file ${file}: ${(err as Error).message}`);
  }
  return parseCertificates(data);
}

/** Problems worth telling the user about before they trust a certificate. */
export function certificateWarnings(certs: CertInfo[]): string[] {
  const warnings: string[] = [];
  for (const c of certs.filter((c) => c.expired)) {
    warnings.push(`"${c.commonName}" expired on ${c.validTo}.`);
  }
  if (!certs.some((c) => c.isCA)) {
    warnings.push("None of these is a CA certificate. You probably need your company's root CA certificate instead.");
  } else if (!certs.some((c) => c.selfSigned)) {
    warnings.push('There is no root (self-signed) certificate here. If tools still fail, add the root CA certificate as well.');
  }
  return warnings;
}

/** Removes duplicates (same SHA-256 fingerprint), keeping the first. */
export function uniqueCerts(certs: X509Certificate[]): X509Certificate[] {
  const seen = new Set<string>();
  return certs.filter((c) => !seen.has(c.fingerprint256) && seen.add(c.fingerprint256));
}

export function issued(issuer: X509Certificate, cert: X509Certificate): boolean {
  try {
    // a.checkIssued(b) means "a was issued by b".
    return cert.checkIssued(issuer) && cert.verify(issuer.publicKey);
  } catch {
    return false;
  }
}

export interface ChainVerdict {
  ok: boolean;
  /** The trusted certificate the chain ends at. */
  anchor?: X509Certificate;
  /** Why the chain is not trusted, in the words OpenSSL uses. */
  problem?: string;
  /** The last certificate reached: its issuer is what is missing. */
  top?: X509Certificate;
}

/**
 * Checks, offline, that a presented chain (leaf first, any order after) leads to one of `roots`.
 * Signatures and dates are checked; host names are not (the caller does that).
 */
export function verifyChain(presented: X509Certificate[], roots: X509Certificate[], now = Date.now()): ChainVerdict {
  if (!presented.length) {
    return { ok: false, problem: 'no certificate was presented' };
  }
  const rootPrints = new Set(roots.map((r) => r.fingerprint256));
  const inDate = (c: X509Certificate) => Date.parse(c.validFrom) <= now && now <= Date.parse(c.validTo);
  let current = presented[0];
  const visited = new Set<string>();
  for (;;) {
    if (!inDate(current)) {
      return { ok: false, problem: `certificate has expired or is not yet valid: ${displayName(current.subject)}`, top: current };
    }
    if (rootPrints.has(current.fingerprint256)) {
      return { ok: true, anchor: current };
    }
    const anchor = roots.find((r) => inDate(r) && issued(r, current));
    if (anchor) {
      return { ok: true, anchor };
    }
    visited.add(current.fingerprint256);
    if (isSelfSigned(current)) {
      return { ok: false, problem: presented.length > 1 ? 'self-signed certificate in certificate chain' : 'self-signed certificate', top: current };
    }
    const next = presented.find((c) => !visited.has(c.fingerprint256) && issued(c, current));
    if (!next) {
      return { ok: false, problem: 'unable to get local issuer certificate', top: current };
    }
    current = next;
  }
}
