import { X509Certificate } from 'node:crypto';
import * as https from 'node:https';
import { isIP } from 'node:net';
import * as tls from 'node:tls';
import { describeCert, CertInfo, isSelfSigned, issued, verifyChain } from './certs';
import { publicRoots } from './systemStore';

/** Products that inspect TLS, recognised from the names in the certificates they issue. */
const VENDORS: Array<[RegExp, string]> = [
  [/zscaler/i, 'Zscaler'],
  [/netskope|goskope/i, 'Netskope'],
  [/umbrella|opendns|cisco/i, 'Cisco Umbrella'],
  [/palo ?alto|pan-?os|prisma|globalprotect/i, 'Palo Alto Networks'],
  [/fortinet|fortigate/i, 'Fortinet'],
  [/forcepoint|websense/i, 'Forcepoint'],
  [/blue ?coat|symantec web|broadcom/i, 'Symantec / Blue Coat'],
  [/mcafee|skyhigh/i, 'Skyhigh (McAfee)'],
  [/sophos/i, 'Sophos'],
  [/check ?point/i, 'Check Point'],
  [/cloudflare.*(gateway|teams|zero trust)|gateway ca/i, 'Cloudflare Gateway'],
  [/iboss/i, 'iboss'],
  [/menlo/i, 'Menlo Security'],
  [/barracuda/i, 'Barracuda'],
  [/kaspersky|avast|avg |eset|bitdefender|norton/i, 'antivirus HTTPS scanning'],
];

export function recogniseVendor(names: string[]): string | undefined {
  for (const name of names) {
    const match = VENDORS.find(([re]) => re.test(name));
    if (match) {
      return match[1];
    }
  }
  return undefined;
}

export interface HostCheck {
  host: string;
  port: number;
  /** The connection itself failed (DNS, proxy, timeout), so nothing is known about certificates. */
  error?: string;
  /** Certificates the server presented, leaf first. */
  chain: CertInfo[];
  /** Same certificates, as PEM. */
  chainPems: string[];
  /** Trusted by the public (Mozilla) roots that tools ship with. */
  publiclyTrusted: boolean;
  /** Why not, in OpenSSL's words. */
  problem?: string;
  /** Name of the certificate at the top of the chain's issuer: who signed it. */
  signedBy?: string;
  vendor?: string;
  /** The chain was issued by something other than a public CA: TLS inspection. */
  inspected: boolean;
  /** The host name does not match the leaf certificate. */
  nameMismatch?: string;
}

export function parseHost(entry: string): { host: string; port: number } {
  const trimmed = entry.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const m = /^(.*?)(?::(\d+))?$/.exec(trimmed);
  return { host: m?.[1] ?? trimmed, port: m?.[2] ? Number(m[2]) : 443 };
}

function peerChain(socket: tls.TLSSocket): X509Certificate[] {
  const chain: X509Certificate[] = [];
  let cert: tls.DetailedPeerCertificate | undefined = socket.getPeerCertificate(true);
  const seen = new Set<string>();
  while (cert?.raw && !seen.has(cert.fingerprint256)) {
    seen.add(cert.fingerprint256);
    try {
      chain.push(new X509Certificate(cert.raw));
    } catch {
      break;
    }
    cert = cert.issuerCertificate;
  }
  return chain;
}

/** Judges a presented chain: is it publicly trusted, and if not, who issued it? */
export function analyseChain(host: string, port: number, presented: X509Certificate[], now = Date.now()): HostCheck {
  const verdict = verifyChain(presented, publicRoots(), now);
  const top = verdict.anchor ?? verdict.top ?? presented[presented.length - 1];
  const signedBy = top ? (isSelfSigned(top) ? describeCert(top).commonName : describeCert(top).issuerCommonName) : undefined;
  const names = presented.flatMap((c) => [c.issuer, c.subject]);
  const leaf = presented[0];
  const nameMismatch = leaf && !(isIP(host) ? leaf.checkIP(host) : leaf.checkHost(host)) ? `the certificate is for ${describeCert(leaf).commonName}, not ${host}` : undefined;
  return {
    host,
    port,
    chain: presented.map((c) => describeCert(c, now)),
    chainPems: presented.map((c) => c.toString()),
    publiclyTrusted: verdict.ok,
    problem: verdict.problem,
    signedBy,
    vendor: verdict.ok ? undefined : recogniseVendor(names),
    inspected: !verdict.ok && presented.length > 0,
    nameMismatch,
  };
}

/**
 * TLS handshake with an HTTPS server without trusting anything, then an offline check of what
 * it presented. In VS Code the request goes through VS Code's proxy settings, like real traffic.
 */
export function checkHost(entry: string, timeoutMs = 10_000): Promise<HostCheck> {
  const { host, port } = parseHost(entry);
  const failed = (error: string): HostCheck => ({ host, port, error, chain: [], chainPems: [], publiclyTrusted: false, inspected: false });
  return new Promise((resolve) => {
    const req = https.request({ host, port, method: 'HEAD', path: '/', servername: host, rejectUnauthorized: false }, (res) => {
      const socket = res.socket as tls.TLSSocket;
      resolve(typeof socket.getPeerCertificate === 'function' ? analyseChain(host, port, peerChain(socket)) : failed('no TLS connection'));
      res.resume();
      req.destroy();
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`timed out after ${timeoutMs / 1000} s`)));
    req.on('error', (err: NodeJS.ErrnoException) => resolve(failed(err.code ? `${err.code}: ${err.message}` : err.message)));
    req.end();
  });
}

/**
 * Finds the corporate root for an inspected chain among the given trusted certificates (the OS
 * store), following intermediates up to a self-signed root. Returns the path, root last.
 */
export function findIssuerPath(chainPems: string[], trusted: X509Certificate[]): X509Certificate[] {
  const presented = chainPems.map((pem) => new X509Certificate(pem));
  const verdict = verifyChain(presented, trusted);
  if (!verdict.ok || !verdict.anchor) {
    return [];
  }
  const path = [verdict.anchor];
  while (!isSelfSigned(path[path.length - 1]) && path.length < 8) {
    const parent = trusted.find((c) => issued(c, path[path.length - 1]) && !path.some((p) => p.fingerprint256 === c.fingerprint256));
    if (!parent) {
      break;
    }
    path.push(parent);
  }
  return path;
}
