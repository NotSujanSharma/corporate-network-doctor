import { ExecResult } from './platform';

export type Outcome = 'trusted' | 'certificate' | 'network' | 'error' | 'not-installed' | 'skipped';

export interface TestResult {
  outcome: Outcome;
  /** One line for the table. */
  summary: string;
  /** The command that was run, for people to try themselves. */
  command?: string;
  /** What it printed (trimmed), for the log. */
  output?: string;
}

/** What tools print when they do not trust the server's certificate. */
const CERTIFICATE_ERRORS = [
  /unable to get local issuer certificate/i,
  /self[- ]signed certificate/i,
  /certificate verify failed/i,
  /CERTIFICATE_VERIFY_FAILED/,
  /UNABLE_TO_GET_ISSUER_CERT/,
  /UNABLE_TO_VERIFY_LEAF_SIGNATURE|unable to verify the first certificate/i,
  /SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT/,
  /x509: certificate signed by unknown authority/i,
  /certificate is not trusted|tls: failed to verify certificate/i,
  /SSL certificate problem/i,
  /certificate verification failed|certificate signer not trusted/i, // git built with GnuTLS (Debian, Ubuntu)
  /PKIX path building failed|unable to find valid certification path/i,
  /SEC_E_UNTRUSTED_ROOT|CERT_TRUST_|the certificate chain was issued by an authority that is not trusted/i,
  /schannel: .*(certificate|CRYPT_E)/i,
  /SSLError|SSLCertVerificationError/,
  /problem confirming the ssl certificate/i, // pip
  /invalid peer certificate/i, // rustls (uv)
  /cannot verify .*certificate|unable to locally verify the issuer/i, // wget (OpenSSL)
  /the certificate of .* is not trusted|doesn't have a known issuer/i, // wget (GnuTLS)
  /certificate has expired|CERT_HAS_EXPIRED/i,
];

/** What tools print when the network or proxy is the problem, not certificates. */
const NETWORK_ERRORS = [
  /ENOTFOUND|EAI_AGAIN|getaddrinfo|could not resolve host|name or service not known|no such host|temporary failure in name resolution/i,
  /ECONNREFUSED|connection refused/i,
  /ETIMEDOUT|timed out|timeout/i,
  /ECONNRESET|connection reset/i,
  /ENETUNREACH|network is unreachable|no route to host/i,
  /407|proxy authentication required/i,
  /proxyconnect|tunneling socket|CONNECT tunnel/i,
];

export function certificateProblem(text: string): string | undefined {
  for (const re of CERTIFICATE_ERRORS) {
    const m = re.exec(text);
    if (m) {
      const line = text.split(/\r?\n/).find((l) => re.test(l)) ?? m[0];
      return line.trim().slice(0, 300);
    }
  }
  return undefined;
}

function networkProblem(text: string): string | undefined {
  for (const re of NETWORK_ERRORS) {
    if (re.test(text)) {
      return (text.split(/\r?\n/).find((l) => re.test(l)) ?? '').trim().slice(0, 300);
    }
  }
  return undefined;
}

export function lastLines(text: string, count = 3): string {
  return text.trim().split(/\r?\n/).slice(-count).join(' ').slice(0, 300);
}

/**
 * Turns a test command's result into an outcome. `succeeded` lets a tool count an expected
 * failure as success (for example an authentication error proves TLS worked).
 */
export function classify(r: ExecResult, command: string, succeeded?: (output: string) => boolean): TestResult {
  const output = `${r.stdout}\n${r.stderr}`.trim();
  if (r.notFound) {
    return { outcome: 'not-installed', summary: 'Not installed', command };
  }
  const cert = certificateProblem(output);
  if (cert) {
    return { outcome: 'certificate', summary: cert, command, output };
  }
  if (r.timedOut) {
    return { outcome: 'network', summary: 'Timed out (proxy or network?)', command, output };
  }
  if (r.code === 0 || succeeded?.(output)) {
    return { outcome: 'trusted', summary: 'Connected, certificate trusted', command, output };
  }
  const net = networkProblem(output);
  if (net) {
    return { outcome: 'network', summary: net, command, output };
  }
  return { outcome: 'error', summary: lastLines(output) || `Exited with code ${r.code}`, command, output };
}
