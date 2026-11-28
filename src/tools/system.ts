import * as fs from 'node:fs';
import * as path from 'node:path';
import { X509Certificate } from 'node:crypto';
import { Desired, ManualStep } from '../engine';
import { EnvSetting } from '../env';
import { readText } from '../platform';
import { FileSetting, GitSetting } from '../settings';
import { detectProgram, runTest, target, Tool, ToolContext } from './types';

export const git: Tool = {
  id: 'git',
  label: 'Git',
  description: 'git clone, fetch and push over HTTPS (http.sslCAInfo)',
  detect: async (ctx) => {
    const d = await detectProgram(ctx, 'git');
    if (!d.installed) {
      return d;
    }
    const backend = await ctx.p.exec('git', ['config', '--get', 'http.sslBackend'], { timeoutMs: 15_000 });
    return { ...d, facts: { sslBackend: backend.stdout.trim().toLowerCase() } };
  },
  desired: async (ctx, d) => {
    const desired: Desired[] = [];
    const schannel = d.facts?.sslBackend === 'schannel';
    if (!(schannel && ctx.corporateInOsStore)) {
      desired.push({ setting: new GitSetting(ctx.p, 'http.sslCAInfo'), value: ctx.bundle, why: 'git uses this file instead of its built-in roots.' });
      if (schannel) {
        desired.push({
          setting: new GitSetting(ctx.p, 'http.schannelUseSSLCAInfo'),
          value: 'true',
          why: 'Git for Windows uses the Windows store (schannel), which does not have the corporate root; this makes it use the bundle.',
        });
      }
    }
    const verify = new GitSetting(ctx.p, 'http.sslVerify');
    if ((await verify.read())?.toLowerCase() === 'false') {
      desired.push({ setting: verify, value: undefined, why: 'http.sslVerify=false turns certificate checks off.' });
    }
    return desired;
  },
  notes: async (ctx, d) =>
    d.facts?.sslBackend === 'schannel' && ctx.corporateInOsStore ? ['Git for Windows uses the Windows certificate store (schannel), which already has the corporate root.'] : [],
  test: (ctx) => runTest(ctx, 'git', ['ls-remote', target(ctx, 'https://github.com/git/git.git'), 'HEAD'], { env: { ...ctx.testEnv, GIT_TERMINAL_PROMPT: '0' } }),
};

function curlrcPath(ctx: ToolContext): string {
  return ctx.p.os === 'win32' ? path.join(ctx.p.env.APPDATA || ctx.p.home, '_curlrc') : path.join(ctx.p.home, '.curlrc');
}

/** curl built only with Schannel (Windows' own curl.exe) ignores CURL_CA_BUNDLE and trusts only the Windows store. */
export function schannelOnly(version: string): boolean {
  return /schannel/i.test(version) && !/openssl|libressl|boringssl|wolfssl|gnutls|mbedtls|rustls/i.test(version);
}

export const curl: Tool = {
  id: 'curl',
  label: 'curl',
  description: 'curl (CURL_CA_BUNDLE, or the Windows store for Windows\' own curl)',
  detect: async (ctx) => {
    const d = await detectProgram(ctx, 'curl');
    return d.installed ? { ...d, facts: { schannel: schannelOnly(d.version ?? '') ? 'only' : '' } } : d;
  },
  desired: async (ctx, d) =>
    d.facts?.schannel ? [] : [{ setting: new EnvSetting(ctx.p, 'CURL_CA_BUNDLE'), value: ctx.bundle, why: 'curl uses this file instead of its built-in roots.' }],
  manual: (ctx, d) => (d.facts?.schannel && !ctx.corporateInOsStore ? osStoreSteps(ctx) : []),
  notes: async (ctx, d) => [
    ...(d.facts?.schannel
      ? [`This curl (${d.path}) uses the Windows certificate store and ignores CURL_CA_BUNDLE${ctx.corporateInOsStore ? ', and the store has the corporate root.' : ': add the corporate root to the store.'}`]
      : []),
    ...(/^\s*(-k|--?insecure)\b/m.test(readText(curlrcPath(ctx)) ?? '') ? [`${curlrcPath(ctx)} turns certificate checks off (insecure). Remove that line once curl works without it.`] : []),
  ],
  test: (ctx) => runTest(ctx, 'curl', ['--silent', '--show-error', '--head', '--max-time', '30', '--output', ctx.p.os === 'win32' ? 'NUL' : '/dev/null', target(ctx, 'https://pypi.org/simple/')]),
};

const wgetrc = (ctx: ToolContext, key: string) => new FileSetting(ctx.p, ctx.p.env.WGETRC || path.join(ctx.p.home, '.wgetrc'), 'ini', undefined, key);

export const wget: Tool = {
  id: 'wget',
  label: 'wget',
  description: 'wget (~/.wgetrc ca_certificate)',
  detect: (ctx) => detectProgram(ctx, 'wget'),
  desired: async (ctx) => {
    const desired: Desired[] = [{ setting: wgetrc(ctx, 'ca_certificate'), value: ctx.bundle, why: 'wget uses this file instead of its built-in roots.' }];
    const check = wgetrc(ctx, 'check_certificate');
    if (/^(off|0|no|false)$/i.test((await check.read()) ?? '')) {
      desired.push({ setting: check, value: undefined, why: 'check_certificate = off turns certificate checks off.' });
    }
    return desired;
  },
  test: (ctx) => runTest(ctx, 'wget', ['--no-verbose', '--spider', '--timeout=30', '--tries=1', target(ctx, 'https://pypi.org/simple/')]),
};

/** Corporate certificate files and their SHA-1 thumbprints, which the OS tools use to remove them again. */
function corporateCerts(ctx: ToolContext): Array<{ file: string; sha1: string }> {
  return ctx.corporateFiles.map((file) => ({ file, sha1: new X509Certificate(fs.readFileSync(file)).fingerprint.replace(/:/g, '') }));
}

/** Commands that add the corporate certificates to the operating system's store. They need administrator rights (or a confirmation dialog), so they are only shown. */
export function osStoreSteps(ctx: ToolContext): ManualStep[] {
  const certs = corporateCerts(ctx);
  if (!certs.length) {
    return [];
  }
  const q = (s: string) => `"${s}"`;
  switch (ctx.p.os) {
    case 'win32':
      return [
        {
          title: 'Add the corporate root to your Windows certificate store (Windows asks you to confirm)',
          commands: certs.map((c) => `certutil -user -addstore Root ${q(c.file)}`),
          undo: certs.map((c) => `certutil -user -delstore Root ${c.sha1}`),
        },
      ];
    case 'darwin':
      return [
        {
          title: 'Add the corporate root to the macOS System keychain as trusted',
          commands: certs.map((c) => `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ${q(c.file)}`),
          undo: certs.map((c) => `sudo security delete-certificate -Z ${c.sha1} /Library/Keychains/System.keychain`),
        },
      ];
    default: {
      const redHat = fs.existsSync('/etc/pki/ca-trust/source/anchors') && !fs.existsSync('/usr/local/share/ca-certificates');
      const dir = redHat ? '/etc/pki/ca-trust/source/anchors' : '/usr/local/share/ca-certificates';
      const update = redHat ? 'sudo update-ca-trust' : 'sudo update-ca-certificates';
      const target = (file: string) => `${dir}/corporate-network-doctor-${path.basename(file)}`;
      return [
        {
          title: `Add the corporate root to the system certificate store (${dir})`,
          commands: [...certs.map((c) => `sudo cp ${q(c.file)} ${q(target(c.file))}`), update],
          undo: [...certs.map((c) => `sudo rm ${q(target(c.file))}`), redHat ? update : `${update} --fresh`],
        },
      ];
    }
  }
}

export const systemStore: Tool = {
  id: 'system-store',
  label: 'Operating system certificate store',
  description: 'Browsers, Docker Desktop, Go tools on macOS and Windows, schannel',
  detect: async (ctx) => ({ installed: true, version: ctx.p.os === 'win32' ? 'Windows' : ctx.p.os === 'darwin' ? 'macOS' : 'Linux' }),
  desired: async () => [],
  manual: (ctx) => (ctx.corporateInOsStore ? [] : osStoreSteps(ctx)),
  notes: async (ctx) =>
    ctx.corporateInOsStore
      ? ['The corporate root is already in the operating system store.']
      : ['The corporate root is not in the operating system store. Most tools here use the bundle instead; add it to the store for browsers, Docker Desktop and Go-based tools.'],
};

export const docker: Tool = {
  id: 'docker',
  label: 'Docker',
  description: 'docker pull and docker login (the Docker daemon)',
  detect: async (ctx) => {
    const d = await detectProgram(ctx, 'docker');
    if (!d.installed) {
      return d;
    }
    const info = await ctx.p.exec('docker', ['info', '--format', '{{.OperatingSystem}}'], { timeoutMs: 20_000 });
    return { ...d, facts: { daemon: info.code === 0 ? info.stdout.trim() : '', desktop: /docker desktop/i.test(info.stdout) ? 'yes' : '' } };
  },
  desired: async () => [],
  manual: (ctx, d) => {
    // Docker Desktop (macOS, Windows, and Linux) trusts the host's store; Docker Engine on Linux trusts the system bundle.
    const steps = ctx.corporateInOsStore ? [] : osStoreSteps(ctx);
    const restart = d.facts?.desktop || ctx.p.os !== 'linux' ? 'Restart Docker Desktop (Quit, then start it again)' : 'sudo systemctl restart docker';
    return [...steps, ...(steps.length ? [{ title: 'Restart Docker so it reads the new certificates', commands: [restart] }] : [])];
  },
  notes: async (ctx, d) => {
    const notes = ['Images you build also need the corporate root inside them for RUN steps that download (copy corporate-roots.pem into the image).'];
    if (!d.facts?.daemon) {
      notes.unshift('The Docker daemon is not running, so it could not be checked.');
    } else if (ctx.corporateInOsStore) {
      notes.unshift('Docker trusts the operating system store, which has the corporate root. Restart Docker if pulls still fail.');
    }
    return notes;
  },
  test: (ctx) => runTest(ctx, 'docker', ['search', '--limit', '1', 'hello-world']),
};
