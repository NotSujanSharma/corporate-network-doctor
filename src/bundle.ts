import { X509Certificate } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describeCert, pemBlocks, uniqueCerts } from './certs';
import { Platform, readText } from './platform';
import { publicRoots, SystemStore } from './systemStore';

export function bundlePath(p: Platform): string {
  return path.join(p.dataDir, 'ca-bundle.pem');
}

export function corporatePath(p: Platform): string {
  return path.join(p.dataDir, 'corporate-roots.pem');
}

function labelled(cert: X509Certificate, role: string): string {
  const info = describeCert(cert);
  return `# ${role}: ${info.commonName} (valid until ${info.validTo})\n# SHA-256 ${info.fingerprint256}\n${cert.toString().trim()}\n`;
}

/** The corporate certificates chosen by the user, or none. */
export function readCorporate(p: Platform): X509Certificate[] {
  return pemBlocks(readText(corporatePath(p)) ?? '');
}

/** One .crt file per corporate certificate, for keytool and the OS store commands. */
export function corporateFiles(p: Platform): string[] {
  try {
    return fs
      .readdirSync(p.dataDir)
      .filter((f) => /^corporate-\d+\.crt$/.test(f))
      .sort((a, b) => Number(/\d+/.exec(a)?.[0]) - Number(/\d+/.exec(b)?.[0]))
      .map((f) => path.join(p.dataDir, f));
  } catch {
    return [];
  }
}

export function writeCorporate(p: Platform, certs: X509Certificate[], source: string): void {
  fs.mkdirSync(p.dataDir, { recursive: true });
  for (const old of corporateFiles(p)) {
    fs.rmSync(old, { force: true });
  }
  uniqueCerts(certs).forEach((cert, i) => writeAtomic(path.join(p.dataDir, `corporate-${i + 1}.crt`), cert.toString()));
  const header = `# Corporate root certificates chosen in Corporate Network Doctor, from ${source}.\n# Rebuild ca-bundle.pem after changing this file (Network Doctor: Rebuild Certificate Bundle).\n\n`;
  writeAtomic(corporatePath(p), header + uniqueCerts(certs).map((c) => labelled(c, 'Corporate')).join('\n'));
}

/**
 * The combined bundle every tool is pointed at: the public roots, the OS store, and the
 * corporate roots. Many tools replace their whole trust list with this file (npm cafile, pip
 * cert, git sslCAInfo), so it must never hold only the corporate certificate.
 */
export function bundleText(system: SystemStore, corporate: X509Certificate[], now = new Date()): { text: string; count: number } {
  const corporatePrints = new Set(corporate.map((c) => c.fingerprint256));
  const others = uniqueCerts([...publicRoots(), ...system.certs]).filter((c) => !corporatePrints.has(c.fingerprint256));
  const header = [
    `# Certificate bundle built by Corporate Network Doctor on ${now.toISOString().slice(0, 10)}.`,
    `# Public roots (Mozilla, as shipped with Node), certificates from ${system.source}, and ${corporate.length} corporate certificate(s).`,
    '# Do not edit: rebuild it from VS Code with "Network Doctor: Rebuild Certificate Bundle".',
    '',
  ].join('\n');
  const body = [...corporate.map((c) => labelled(c, 'Corporate')), ...others.map((c) => c.toString().trim() + '\n')].join('\n');
  return { text: `${header}\n${body}`, count: corporate.length + others.length };
}

export function writeAtomic(file: string, text: string, mode?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, mode === undefined ? undefined : { mode });
  fs.renameSync(tmp, file);
}

export function writeBundle(p: Platform, system: SystemStore, corporate: X509Certificate[]): { file: string; count: number } {
  const { text, count } = bundleText(system, corporate);
  const file = bundlePath(p);
  writeAtomic(file, text);
  return { file, count };
}

/** What the bundle on disk holds: how many certificates, and whether each corporate one is in it. */
export function bundleStatus(p: Platform): { exists: boolean; count: number; corporate: X509Certificate[]; missing: X509Certificate[] } {
  const text = readText(bundlePath(p));
  const corporate = readCorporate(p);
  if (text === undefined) {
    return { exists: false, count: 0, corporate, missing: corporate };
  }
  const inBundle = new Set(pemBlocks(text).map((c) => c.fingerprint256));
  return { exists: true, count: inBundle.size, corporate, missing: corporate.filter((c) => !inBundle.has(c.fingerprint256)) };
}
