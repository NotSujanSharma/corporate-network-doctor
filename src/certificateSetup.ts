import { X509Certificate } from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { certificateWarnings, CertificateFileError, CertInfo, describeCert, isSelfSigned, loadCertificateFile, verifyChain } from './certs';
import { Doctor } from './doctor';
import { HostCheck } from './inspect';

export interface CertificateSetupDeps {
  doctor: Doctor;
  log: (line: string) => void;
  /** The latest inspection results, running a check if there are none. */
  inspection: () => Promise<HostCheck[]>;
  /** Called after the corporate certificate or the bundle changed. */
  changed: () => void;
}

function describe(cert: CertInfo): string {
  return [
    `• ${cert.commonName}`,
    `   Issued by: ${cert.issuer}`,
    `   Valid until: ${cert.validTo}${cert.expired ? ' (EXPIRED)' : ''}`,
    `   ${cert.isCA ? (cert.selfSigned ? 'Root CA certificate' : 'Intermediate CA certificate') : 'Not a CA certificate'}`,
    `   SHA-256: ${cert.fingerprint256}`,
  ].join('\n');
}

/** Which inspected hosts these certificates would make trusted, and which not. */
function coverage(certs: X509Certificate[], checks: HostCheck[]): { covered: string[]; uncovered: string[] } {
  const inspected = checks.filter((c) => c.inspected);
  const covered = inspected.filter((c) => verifyChain(c.chainPems.map((pem) => new X509Certificate(pem)), certs).ok).map((c) => c.host);
  return { covered, uncovered: inspected.map((c) => c.host).filter((h) => !covered.includes(h)) };
}

async function confirmAndSave(deps: CertificateSetupDeps, certs: X509Certificate[], source: string, checks: HostCheck[]): Promise<boolean> {
  const infos = certs.map((c) => describeCert(c));
  const warnings = certificateWarnings(infos);
  const { covered, uncovered } = coverage(certs, checks);
  if (covered.length) {
    warnings.unshift(`✓ Issued the inspected connections to ${covered.join(', ')}.`);
  }
  if (uncovered.length) {
    warnings.push(`Did not issue the certificates seen for ${uncovered.join(', ')}. Those will still fail.`);
  }
  const detail = [
    ...infos.map(describe),
    ...(warnings.length ? ['', ...warnings.map((w) => (w.startsWith('✓') ? w : `⚠ ${w}`))] : []),
    '',
    'A bundle of the public roots, the certificates on this computer and these is built in ~/.corporate-network-doctor. Nothing else changes until you apply it to a tool.',
  ].join('\n');
  const question = `Trust ${certs.length === 1 ? 'this certificate' : `these ${certs.length} certificates`} from ${source}?`;
  const risky = warnings.some((w) => !w.startsWith('✓'));
  const choice = risky
    ? await vscode.window.showWarningMessage(question, { modal: true, detail }, 'Trust')
    : await vscode.window.showInformationMessage(question, { modal: true, detail }, 'Trust');
  if (choice !== 'Trust') {
    return false;
  }
  const bundle = await deps.doctor.setCorporate(certs, source);
  deps.log(`Corporate certificate set from ${source}: ${infos.map((c) => `${c.commonName} (${c.fingerprint256})`).join(', ')}. Bundle: ${bundle.file} (${bundle.count} certificates).`);
  deps.changed();
  void vscode.window.showInformationMessage(`Corporate root saved and bundle built (${bundle.count} certificates). Now apply it to your tools.`);
  return true;
}

async function useFile(deps: CertificateSetupDeps): Promise<void> {
  const picked = await vscode.window.showOpenDialog({
    title: "Choose your company's root certificate",
    openLabel: 'Use This Certificate',
    canSelectMany: false,
    filters: { Certificates: ['crt', 'cer', 'pem', 'der'], 'All files': ['*'] },
  });
  const file = picked?.[0]?.fsPath;
  if (!file) {
    return;
  }
  let pems: string[];
  try {
    pems = loadCertificateFile(file).pems;
  } catch (err) {
    void vscode.window.showErrorMessage(err instanceof CertificateFileError ? err.message : String(err));
    return;
  }
  await confirmAndSave(deps, pems.map((pem) => new X509Certificate(pem)), path.basename(file), await deps.inspection());
}

async function findAutomatically(deps: CertificateSetupDeps): Promise<void> {
  const checks = await deps.inspection();
  const inspected = checks.filter((c) => c.inspected);
  if (!inspected.length) {
    const reached = checks.filter((c) => !c.error).length;
    const choice = await vscode.window.showInformationMessage(
      reached ? `No TLS inspection found: all ${reached} servers that answered have public certificates.` : 'None of the servers could be reached, so nothing could be checked.',
      { modal: true, detail: reached ? 'You may not need a corporate certificate on this network. If a tool still fails, choose the certificate file IT gave you.' : 'Check the proxy section, or choose the certificate file IT gave you.' },
      'Choose File…',
    );
    if (choice) {
      await useFile(deps);
    }
    return;
  }
  const suggestion = await deps.doctor.suggestCorporate(checks);
  if (suggestion.matched.length) {
    await confirmAndSave(deps, suggestion.matched, (await deps.doctor.systemStore()).source, checks);
    return;
  }
  const detail = suggestion.presentedOnly
    ? `The network presented "${suggestion.presentedOnly.commonName}" (SHA-256 ${suggestion.presentedOnly.fingerprint256}), but it is not installed on this computer. A certificate sent by the network is never trusted on its own: ask IT for this certificate and compare the fingerprint, then choose the file.`
    : `The inspected connections were signed by "${inspected[0].signedBy}", which is not installed on this computer. Ask IT for this certificate, then choose the file.`;
  const choice = await vscode.window.showWarningMessage('The corporate root is not installed on this computer.', { modal: true, detail }, 'Choose File…');
  if (choice) {
    await useFile(deps);
  }
}

async function pickInstalled(deps: CertificateSetupDeps): Promise<void> {
  const store = await deps.doctor.systemStore();
  const suggestion = await deps.doctor.suggestCorporate([]);
  const certs = [...suggestion.candidates].sort((a, b) => Number(isSelfSigned(b)) - Number(isSelfSigned(a)));
  if (!certs.length) {
    void vscode.window.showInformationMessage(`${store.source} has no certificates besides the public ones${store.error ? ` (${store.error})` : ''}. Choose the certificate file instead.`);
    return;
  }
  const items = certs.map((cert) => {
    const info = describeCert(cert);
    return { label: info.commonName, description: `${info.selfSigned ? 'root' : 'intermediate'}, valid until ${info.validTo}`, detail: `Issued by ${info.issuer}`, cert };
  });
  const picked = await vscode.window.showQuickPick(items, {
    title: `Certificates in ${store.source} that are not public roots`,
    placeHolder: "Pick your company's root certificate(s)",
    canPickMany: true,
  });
  if (picked?.length) {
    await confirmAndSave(deps, picked.map((p) => p.cert), store.source, await deps.inspection());
  }
}

/** The "Network Doctor: Set Up Corporate Root Certificate" command. */
export async function setUpCorporateCertificate(deps: CertificateSetupDeps): Promise<void> {
  const current = deps.doctor.corporate().map((c) => describeCert(c).commonName);
  type Item = vscode.QuickPickItem & { action: 'find' | 'file' | 'installed' };
  const items: Item[] = [
    { label: '$(search) Find it automatically', detail: 'Connects to npm, PyPI, GitHub… and looks for the certificate that signed them on this computer.', action: 'find' },
    { label: '$(file) Choose a certificate file…', detail: 'The .crt, .cer or .pem file from IT (PEM or DER; a bundle is fine).', action: 'file' },
    { label: '$(shield) Pick from certificates installed on this computer', detail: 'Windows certificate store, macOS keychain or the Linux system store.', action: 'installed' },
  ];
  const picked = await vscode.window.showQuickPick(items, {
    title: 'Network Doctor: Corporate Root Certificate',
    placeHolder: current.length ? `Now: ${current.join(', ')}` : 'Networks that inspect TLS need their root certificate trusted',
  });
  switch (picked?.action) {
    case 'find':
      return findAutomatically(deps);
    case 'file':
      return useFile(deps);
    case 'installed':
      return pickInstalled(deps);
  }
}
