import { X509Certificate } from 'node:crypto';
import * as path from 'node:path';
import * as tls from 'node:tls';
import { pemBlocks, uniqueCerts } from './certs';
import { Platform, readText } from './platform';

export interface SystemStore {
  /** Where the certificates came from, for messages. */
  source: string;
  certs: X509Certificate[];
  /** Set when the store could not be read. */
  error?: string;
}

/** Linux and BSD bundles that the distribution maintains (update-ca-certificates, update-ca-trust). */
export const LINUX_BUNDLES = [
  '/etc/ssl/certs/ca-certificates.crt',
  '/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem',
  '/etc/pki/tls/certs/ca-bundle.crt',
  '/etc/ssl/ca-bundle.pem',
  '/etc/ssl/cert.pem',
];

const WINDOWS_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  'foreach ($store in @("Cert:\\CurrentUser\\Root", "Cert:\\LocalMachine\\Root", "Cert:\\LocalMachine\\AuthRoot", "Cert:\\CurrentUser\\CA", "Cert:\\LocalMachine\\CA")) {',
  '  Get-ChildItem -Path $store | ForEach-Object { "-----BEGIN CERTIFICATE-----"; [Convert]::ToBase64String($_.RawData, "InsertLineBreaks"); "-----END CERTIFICATE-----" }',
  '}',
].join('\n');

function macKeychains(home: string): string[] {
  return [
    '/System/Library/Keychains/SystemRootCertificates.keychain',
    '/Library/Keychains/System.keychain',
    path.join(home, 'Library', 'Keychains', 'login.keychain-db'),
  ];
}

function nodeSystemCertificates(): string[] | undefined {
  // tls.getCACertificates exists from Node 22.15 / 23.5 (VS Code 1.101 and later).
  const fn = (tls as unknown as { getCACertificates?: (type: string) => string[] }).getCACertificates;
  try {
    return typeof fn === 'function' ? fn('system') : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads the certificates the operating system trusts: the Windows certificate store, the macOS
 * keychains, or the distribution's bundle on Linux. Linux reads the files directly so that
 * SSL_CERT_FILE (which may point at our own bundle) does not change the answer.
 */
export async function readSystemStore(p: Platform): Promise<SystemStore> {
  if (p.os === 'linux') {
    const file = LINUX_BUNDLES.find((f) => readText(f) !== undefined);
    if (!file) {
      return { source: 'the Linux system bundle', certs: [], error: `none of ${LINUX_BUNDLES.join(', ')} exists` };
    }
    return { source: file, certs: uniqueCerts(pemBlocks(readText(file) ?? '')) };
  }
  const fromNode = nodeSystemCertificates();
  if (fromNode?.length) {
    return { source: p.os === 'win32' ? 'the Windows certificate store' : 'the macOS keychain', certs: uniqueCerts(fromNode.flatMap((pem) => pemBlocks(pem))) };
  }
  if (p.os === 'win32') {
    const result = await p.exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_SCRIPT], { timeoutMs: 60_000 });
    const certs = uniqueCerts(pemBlocks(result.stdout));
    return { source: 'the Windows certificate store', certs, error: certs.length ? undefined : result.stderr.trim() || 'PowerShell returned no certificates' };
  }
  const result = await p.exec('/usr/bin/security', ['find-certificate', '-a', '-p', ...macKeychains(p.home)], { timeoutMs: 60_000 });
  const certs = uniqueCerts(pemBlocks(result.stdout));
  return { source: 'the macOS keychain', certs, error: certs.length ? undefined : result.stderr.trim() || 'security returned no certificates' };
}

let bundledRoots: X509Certificate[] | undefined;

/** The Mozilla roots built into Node, which most tools also ship. */
export function publicRoots(): X509Certificate[] {
  bundledRoots ??= tls.rootCertificates.map((pem) => new X509Certificate(pem));
  return bundledRoots;
}

/** Root certificates in the OS store that are not public roots: on a corporate machine, usually the company's. */
export function nonPublicRoots(store: SystemStore): X509Certificate[] {
  const pub = new Set(publicRoots().map((c) => c.fingerprint256));
  return store.certs.filter((c) => c.ca && !pub.has(c.fingerprint256));
}
