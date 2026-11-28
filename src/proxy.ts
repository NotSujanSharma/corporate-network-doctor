import * as path from 'node:path';
import { Desired } from './engine';
import { EnvSetting, managedVars } from './env';
import { Platform } from './platform';
import { FileSetting, GitSetting, SettingsAccess, VscodeSetting } from './settings';
import { npmrcPath } from './tools/javascript';
import { pipConfigPath } from './tools/python';
import { ToolContext } from './tools/types';

export interface ProxySource {
  source: string;
  https?: string;
  http?: string;
  noProxy?: string;
  /** A proxy auto-configuration script: tools other than browsers and VS Code cannot use it. */
  pac?: string;
}

/** Hides user:password in proxy URLs, for anything shown or logged. */
export function redactProxy(url: string | undefined): string | undefined {
  return url?.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/i, '$1***@');
}

/** Compares proxies the way tools do: scheme optional (http), case and trailing slash ignored. */
export function normaliseProxy(url: string | undefined): string | undefined {
  if (!url?.trim()) {
    return undefined;
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(url.trim()) ? url.trim() : `http://${url.trim()}`;
  return withScheme.replace(/\/+$/, '').toLowerCase();
}

/** Parses `reg query "HKCU\...\Internet Settings"`. */
export function parseWindowsInternetSettings(output: string): ProxySource | undefined {
  const value = (name: string) => new RegExp(`^\\s*${name}\\s+REG_\\w+\\s+(.*)$`, 'im').exec(output)?.[1]?.trim();
  const enabled = /^0x0*1$/i.test(value('ProxyEnable') ?? '');
  const server = enabled ? value('ProxyServer') : undefined;
  const pac = value('AutoConfigURL');
  if (!server && !pac) {
    return undefined;
  }
  // "proxy:8080" or "http=proxy:80;https=proxy:443"
  const byScheme = Object.fromEntries((server ?? '').split(';').map((part) => (part.includes('=') ? part.split('=', 2) : ['', part])));
  const https = byScheme.https || byScheme[''] || undefined;
  const http = byScheme.http || byScheme[''] || undefined;
  return {
    source: 'Windows proxy settings',
    https: https && normaliseProxy(https),
    http: http && normaliseProxy(http),
    noProxy: value('ProxyOverride')?.replace(/<local>/g, 'localhost').split(';').filter(Boolean).join(','),
    pac,
  };
}

/** Parses `scutil --proxy`. */
export function parseScutil(output: string): ProxySource | undefined {
  const value = (name: string) => new RegExp(`^\\s*${name} : (.*)$`, 'm').exec(output)?.[1]?.trim();
  const https = value('HTTPSEnable') === '1' && value('HTTPSProxy') ? `http://${value('HTTPSProxy')}:${value('HTTPSPort') ?? '443'}` : undefined;
  const http = value('HTTPEnable') === '1' && value('HTTPProxy') ? `http://${value('HTTPProxy')}:${value('HTTPPort') ?? '80'}` : undefined;
  const pac = value('ProxyAutoConfigEnable') === '1' ? value('ProxyAutoConfigURLString') : undefined;
  if (!https && !http && !pac) {
    return undefined;
  }
  const exceptions = /ExceptionsList : <array> \{([\s\S]*?)\}/.exec(output)?.[1] ?? '';
  const noProxy = [...exceptions.matchAll(/^\s*\d+ : (.*)$/gm)].map((m) => m[1].trim()).join(',');
  return { source: 'macOS network settings', https: normaliseProxy(https), http: normaliseProxy(http), noProxy: noProxy || undefined, pac };
}

/** Parses GNOME's proxy settings, from `gsettings list-recursively org.gnome.system.proxy`. */
export function parseGsettings(output: string): ProxySource | undefined {
  const value = (key: string) => new RegExp(`^${key.replace(/\./g, '\\.')} (.*)$`, 'm').exec(output)?.[1]?.trim().replace(/^'(.*)'$/, '$1');
  const mode = value('org.gnome.system.proxy mode');
  if (mode === 'auto') {
    const pac = value('org.gnome.system.proxy autoconfig-url');
    return pac ? { source: 'GNOME proxy settings', pac } : undefined;
  }
  if (mode !== 'manual') {
    return undefined;
  }
  const hostPort = (scheme: string) => {
    const host = value(`org.gnome.system.proxy.${scheme} host`);
    const port = value(`org.gnome.system.proxy.${scheme} port`);
    return host ? `http://${host}:${port && port !== '0' ? port : '8080'}` : undefined;
  };
  const ignore = value('org.gnome.system.proxy ignore-hosts');
  const noProxy = ignore ? [...ignore.matchAll(/'([^']+)'/g)].map((m) => m[1]).join(',') : undefined;
  return { source: 'GNOME proxy settings', https: normaliseProxy(hostPort('https')), http: normaliseProxy(hostPort('http')), noProxy };
}

async function osProxy(p: Platform): Promise<ProxySource | undefined> {
  if (p.os === 'win32') {
    const r = await p.exec('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], { timeoutMs: 15_000 });
    return r.code === 0 ? parseWindowsInternetSettings(r.stdout) : undefined;
  }
  if (p.os === 'darwin') {
    const r = await p.exec('/usr/sbin/scutil', ['--proxy'], { timeoutMs: 15_000 });
    return r.code === 0 ? parseScutil(r.stdout) : undefined;
  }
  const r = await p.exec('gsettings', ['list-recursively', 'org.gnome.system.proxy'], { timeoutMs: 15_000 });
  return r.code === 0 ? parseGsettings(r.stdout) : undefined;
}

export const PROXY_VARS = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'];

function fromEnv(env: Record<string, string | undefined>, source: string): ProxySource | undefined {
  const get = (name: string) => env[name] ?? env[name.toLowerCase()];
  const https = get('HTTPS_PROXY');
  const http = get('HTTP_PROXY');
  return https || http ? { source, https: normaliseProxy(https), http: normaliseProxy(http), noProxy: get('NO_PROXY') } : undefined;
}

/** Every place a proxy can be configured that the tools here read. */
export async function detectProxies(ctx: Pick<ToolContext, 'p' | 'vscode'>): Promise<ProxySource[]> {
  const { p } = ctx;
  const sources: Array<ProxySource | undefined> = [];
  sources.push(await osProxy(p));
  sources.push(fromEnv(p.env, "VS Code's environment"));
  sources.push(fromEnv(await managedVars(p, [...PROXY_VARS, ...PROXY_VARS.map((v) => v.toLowerCase())]), 'Set by Network Doctor'));
  if (ctx.vscode) {
    const proxy = ctx.vscode.effectiveValue('http.proxy');
    if (typeof proxy === 'string' && proxy) {
      const noProxy = ctx.vscode.effectiveValue('http.noProxy');
      sources.push({ source: 'VS Code setting http.proxy', https: normaliseProxy(proxy), http: normaliseProxy(proxy), noProxy: Array.isArray(noProxy) ? noProxy.join(',') : undefined });
    }
  }
  const npmrc = npmrcPath({ p } as ToolContext);
  const npmHttps = await new FileSetting(p, npmrc, 'npmrc', undefined, 'https-proxy').read();
  const npmHttp = await new FileSetting(p, npmrc, 'npmrc', undefined, 'proxy').read();
  if (npmHttps || npmHttp) {
    sources.push({ source: '~/.npmrc', https: normaliseProxy(npmHttps ?? npmHttp), http: normaliseProxy(npmHttp), noProxy: await new FileSetting(p, npmrc, 'npmrc', undefined, 'noproxy').read() });
  }
  if (p.which('git')) {
    const gitProxy = await new GitSetting(p, 'http.proxy').read();
    if (gitProxy) {
      sources.push({ source: 'git config http.proxy', https: normaliseProxy(gitProxy), http: normaliseProxy(gitProxy) });
    }
  }
  const pipProxy = await new FileSetting(p, pipConfigPath({ p } as ToolContext), 'ini', 'global', 'proxy').read();
  if (pipProxy) {
    sources.push({ source: path.basename(pipConfigPath({ p } as ToolContext)), https: normaliseProxy(pipProxy), http: normaliseProxy(pipProxy) });
  }
  return sources.filter((s): s is ProxySource => !!s);
}

/** The distinct HTTPS proxies configured: more than one means tools disagree. */
export function distinctProxies(sources: ProxySource[]): string[] {
  return [...new Set(sources.map((s) => s.https ?? s.http).filter((v): v is string => !!v))];
}

/**
 * Settings that make every tool use the same proxy: the standard environment variables (which
 * npm, pip, git, curl, Python, the cloud CLIs and Go read), and tool-specific settings that
 * already name a different proxy, which would otherwise win.
 */
export async function proxyDesired(p: Platform, proxy: string | undefined, noProxy: string | undefined, vscode?: SettingsAccess): Promise<Desired[]> {
  const desired: Desired[] = [];
  const names = p.os === 'win32' ? PROXY_VARS : [...PROXY_VARS, ...PROXY_VARS.map((v) => v.toLowerCase())];
  for (const name of names) {
    const value = /NO_PROXY/i.test(name) ? noProxy || undefined : proxy;
    desired.push({ setting: new EnvSetting(p, name), value, why: /^[a-z]/.test(name) ? 'curl and some Unix tools read only the lower-case name.' : 'Read by most command-line tools.' });
  }
  const align = async (setting: FileSetting | GitSetting | VscodeSetting) => {
    const current = await setting.read();
    if (current && normaliseProxy(current) !== normaliseProxy(proxy)) {
      desired.push({ setting, value: proxy, why: `Was ${redactProxy(current)}, which would win over the environment variables.` });
    }
  };
  const npmrc = npmrcPath({ p } as ToolContext);
  await align(new FileSetting(p, npmrc, 'npmrc', undefined, 'https-proxy'));
  await align(new FileSetting(p, npmrc, 'npmrc', undefined, 'proxy'));
  if (p.which('git')) {
    await align(new GitSetting(p, 'http.proxy'));
  }
  await align(new FileSetting(p, pipConfigPath({ p } as ToolContext), 'ini', 'global', 'proxy'));
  if (vscode) {
    await align(new VscodeSetting(vscode, 'http.proxy'));
  }
  return desired;
}
