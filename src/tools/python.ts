import * as fs from 'node:fs';
import * as path from 'node:path';
import { Desired } from '../engine';
import { EnvSetting } from '../env';
import { FileSetting } from '../settings';
import { TestResult } from '../testing';
import { Detection, detectProgram, runTest, scratch, target, Tool, ToolContext } from './types';

/** pip's user configuration file, where `pip config --user` writes. */
export function pipConfigPath(ctx: ToolContext): string {
  const { p } = ctx;
  if (p.env.PIP_CONFIG_FILE) {
    return p.env.PIP_CONFIG_FILE;
  }
  if (p.os === 'win32') {
    return path.join(p.env.APPDATA || path.join(p.home, 'AppData', 'Roaming'), 'pip', 'pip.ini');
  }
  if (p.os === 'darwin') {
    const appSupport = path.join(p.home, 'Library', 'Application Support', 'pip');
    if (fs.existsSync(appSupport)) {
      return path.join(appSupport, 'pip.conf');
    }
  }
  return path.join(p.env.XDG_CONFIG_HOME || path.join(p.home, '.config'), 'pip', 'pip.conf');
}

async function firstProgram(ctx: ToolContext, commands: string[]): Promise<Detection> {
  for (const command of commands) {
    const d = await detectProgram(ctx, command);
    // Windows' "python" can be a Microsoft Store stub that only prints how to install Python.
    if (d.installed && !/microsoft store|was not found/i.test(d.version ?? '')) {
      return { ...d, facts: { command } };
    }
  }
  return { installed: false };
}

export const pip: Tool = {
  id: 'pip',
  label: 'pip',
  description: 'pip install (pip.conf / pip.ini cert)',
  detect: (ctx) => firstProgram(ctx, ctx.p.os === 'win32' ? ['pip'] : ['pip3', 'pip']),
  desired: async (ctx) => [
    { setting: new FileSetting(ctx.p, pipConfigPath(ctx), 'ini', 'global', 'cert'), value: ctx.bundle, why: 'pip uses this file instead of its built-in (certifi) roots.' },
  ],
  notes: async (ctx) => {
    const trusted = await new FileSetting(ctx.p, pipConfigPath(ctx), 'ini', 'global', 'trusted-host').read();
    return trusted ? [`pip.conf has trusted-host = ${trusted}, which skips certificate checks for those hosts. Remove it once pip works without it.`] : [];
  },
  test: (ctx, d) =>
    runTest(ctx, d.facts?.command ?? 'pip', ['download', '--no-deps', '--no-cache-dir', '--disable-pip-version-check', '--index-url', target(ctx, 'https://pypi.org/simple/'), '--dest', scratch(ctx, 'pip'), 'six']),
};

export const uv: Tool = {
  id: 'uv',
  label: 'uv',
  description: 'uv pip, uv sync and uv tool (SSL_CERT_FILE)',
  detect: (ctx) => detectProgram(ctx, 'uv'),
  desired: async (ctx) => [{ setting: new EnvSetting(ctx.p, 'SSL_CERT_FILE'), value: ctx.bundle, why: 'uv reads this file instead of its built-in roots.' }],
  test: (ctx) => runTest(ctx, 'uv', ['pip', 'compile', '-', '--no-cache', '--quiet', '--no-header', '--python-version', '3.12', '--index-url', target(ctx, 'https://pypi.org/simple/')], { input: 'six\n' }),
};

export const poetry: Tool = {
  id: 'poetry',
  label: 'Poetry',
  description: 'Poetry uses Python requests (REQUESTS_CA_BUNDLE)',
  detect: (ctx) => detectProgram(ctx, 'poetry'),
  desired: async (ctx) => [{ setting: new EnvSetting(ctx.p, 'REQUESTS_CA_BUNDLE'), value: ctx.bundle, why: 'Poetry downloads with Python requests, which reads this variable.' }],
  test: (ctx) => runTest(ctx, 'poetry', ['self', 'show', '--outdated', '--no-ansi', '--no-interaction']),
};

export function condarcPath(ctx: ToolContext): string {
  return ctx.p.env.CONDARC || path.join(ctx.p.home, '.condarc');
}

const CONDA_PROBE = [
  'from conda.gateways.connection.session import CondaSession',
  "r = CondaSession().head('https://conda.anaconda.org/conda-forge/noarch/repodata.json', timeout=20)",
  "print('HTTP', r.status_code)",
].join('\n');

export const conda: Tool = {
  id: 'conda',
  label: 'conda',
  description: 'conda and mamba (~/.condarc ssl_verify)',
  detect: async (ctx) => {
    const d = await detectProgram(ctx, 'conda');
    if (!d.installed) {
      return d;
    }
    const base = await ctx.p.exec('conda', ['info', '--base'], { timeoutMs: 60_000 });
    return { ...d, facts: { base: base.stdout.trim() } };
  },
  desired: async (ctx) => [
    { setting: new FileSetting(ctx.p, condarcPath(ctx), 'yaml', undefined, 'ssl_verify'), value: ctx.bundle, why: 'conda uses this file instead of its built-in roots (this also replaces ssl_verify: false).' },
  ],
  notes: async (ctx) =>
    (await new FileSetting(ctx.p, condarcPath(ctx), 'yaml', undefined, 'ssl_verify').read())?.toLowerCase() === 'false'
      ? ['~/.condarc has ssl_verify: false (certificate checks off). Applying replaces it with the bundle.']
      : [],
  test: async (ctx, d): Promise<TestResult> => {
    // conda's own session, so the test reads .condarc exactly as conda does.
    const base = d.facts?.base;
    const python = base && (ctx.p.os === 'win32' ? path.join(base, 'python.exe') : path.join(base, 'bin', 'python'));
    if (!python || !fs.existsSync(python)) {
      return { outcome: 'skipped', summary: 'Could not find conda\'s Python to run the test' };
    }
    return runTest(ctx, python, ['-c', CONDA_PROBE]);
  },
};

const PYTHON_PROBE = [
  'import sys, urllib.request',
  'url = sys.argv[1]',
  'try:',
  '    import requests',
  'except ImportError:',
  '    requests = None',
  'if requests:',
  '    print("requests:", requests.head(url, timeout=20).status_code)',
  'print("urllib:", urllib.request.urlopen(urllib.request.Request(url, method="HEAD"), timeout=20).status)',
].join('\n');

export const python: Tool = {
  id: 'python',
  label: 'Python (requests, urllib)',
  description: 'Python scripts, requests and certifi, Azure CLI (REQUESTS_CA_BUNDLE, SSL_CERT_FILE)',
  detect: (ctx) => firstProgram(ctx, ctx.p.os === 'win32' ? ['python', 'py'] : ['python3', 'python']),
  desired: async (ctx): Promise<Desired[]> => [
    { setting: new EnvSetting(ctx.p, 'REQUESTS_CA_BUNDLE'), value: ctx.bundle, why: 'requests uses this file instead of certifi.' },
    { setting: new EnvSetting(ctx.p, 'SSL_CERT_FILE'), value: ctx.bundle, why: "Python's ssl module (urllib, httpx, aiohttp) and OpenSSL-based tools read this file." },
  ],
  notes: async (ctx) =>
    ctx.p.env.PYTHONHTTPSVERIFY === '0' ? ['PYTHONHTTPSVERIFY=0 is set, which turns certificate checks off for urllib. Remove it once Python trusts the corporate root.'] : [],
  test: (ctx, d) => runTest(ctx, d.facts?.command ?? 'python3', ['-c', PYTHON_PROBE, target(ctx, 'https://pypi.org/simple/six/')]),
};
