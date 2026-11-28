import * as path from 'node:path';
import { Desired } from '../engine';
import { EnvSetting } from '../env';
import { FileSetting } from '../settings';
import { detectProgram, runTest, scratch, target, Tool, ToolContext } from './types';

export function npmrcPath(ctx: ToolContext): string {
  return ctx.p.env.NPM_CONFIG_USERCONFIG || ctx.p.env.npm_config_userconfig || path.join(ctx.p.home, '.npmrc');
}

const npmrc = (ctx: ToolContext, key: string) => new FileSetting(ctx.p, npmrcPath(ctx), 'npmrc', undefined, key);

/** npm reads `cafile` instead of its built-in roots, so it gets the combined bundle; `strict-ssl=false` is removed. */
async function npmrcDesired(ctx: ToolContext): Promise<Desired[]> {
  const desired: Desired[] = [{ setting: npmrc(ctx, 'cafile'), value: ctx.bundle, why: 'npm uses this file instead of its built-in roots, so it points at the combined bundle.' }];
  const strict = npmrc(ctx, 'strict-ssl');
  if ((await strict.read())?.toLowerCase() === 'false') {
    desired.push({ setting: strict, value: undefined, why: 'strict-ssl=false turns certificate checks off; it is not needed once the corporate root is trusted.' });
  }
  return desired;
}

async function npmrcNotes(ctx: ToolContext): Promise<string[]> {
  return (await npmrc(ctx, 'ca').read()) !== undefined
    ? ['~/.npmrc also has a "ca" setting, which npm uses instead of cafile. Remove it if npm still fails.']
    : [];
}

export const npm: Tool = {
  id: 'npm',
  label: 'npm',
  description: 'npm install and npm publish (~/.npmrc cafile)',
  detect: (ctx) => detectProgram(ctx, 'npm'),
  desired: (ctx) => npmrcDesired(ctx),
  notes: (ctx) => npmrcNotes(ctx),
  test: (ctx) => runTest(ctx, 'npm', ['ping', '--no-update-notifier', ...(ctx.testServer ? ['--registry', target(ctx, 'https://registry.npmjs.org/')] : [])]),
};

export const pnpm: Tool = {
  id: 'pnpm',
  label: 'pnpm',
  description: 'pnpm reads the same ~/.npmrc',
  detect: (ctx) => detectProgram(ctx, 'pnpm'),
  desired: (ctx) => npmrcDesired(ctx),
  notes: (ctx) => npmrcNotes(ctx),
  test: (ctx) => runTest(ctx, 'pnpm', ['view', 'left-pad', 'version', ...(ctx.testServer ? ['--registry', target(ctx, 'https://registry.npmjs.org/')] : [])], { cwd: scratch(ctx, 'pnpm') }),
};

export const yarn: Tool = {
  id: 'yarn',
  label: 'Yarn',
  description: 'Yarn 1 (~/.yarnrc cafile) and Yarn 2+ (~/.yarnrc.yml httpsCaFilePath)',
  detect: async (ctx) => {
    const d = await detectProgram(ctx, 'yarn', ['--version'], (out) => out.trim().split(/\r?\n/).pop() ?? '');
    return d.installed ? { ...d, facts: { major: (d.version ?? '1').split('.')[0] } } : d;
  },
  desired: async (ctx, d) => {
    if (d.facts?.major === '1') {
      const desired: Desired[] = [{ setting: new FileSetting(ctx.p, path.join(ctx.p.home, '.yarnrc'), 'yarnrc', undefined, 'cafile'), value: ctx.bundle, why: 'Yarn 1 uses this file instead of its built-in roots.' }];
      const strict = new FileSetting(ctx.p, path.join(ctx.p.home, '.yarnrc'), 'yarnrc', undefined, 'strict-ssl');
      if ((await strict.read()) === 'false') {
        desired.push({ setting: strict, value: undefined, why: 'strict-ssl false turns certificate checks off.' });
      }
      return desired;
    }
    const yml = path.join(ctx.p.home, '.yarnrc.yml');
    const desired: Desired[] = [{ setting: new FileSetting(ctx.p, yml, 'yaml', undefined, 'httpsCaFilePath'), value: ctx.bundle, why: 'Yarn 2+ uses this file instead of its built-in roots.' }];
    const strict = new FileSetting(ctx.p, yml, 'yaml', undefined, 'enableStrictSsl');
    if ((await strict.read()) === 'false') {
      desired.push({ setting: strict, value: undefined, why: 'enableStrictSsl: false turns certificate checks off.' });
    }
    return desired;
  },
  test: (ctx, d) =>
    d.facts?.major === '1'
      ? runTest(ctx, 'yarn', ['info', 'left-pad', 'version', '--silent'], { cwd: scratch(ctx, 'yarn') })
      : runTest(ctx, 'yarn', ['npm', 'info', 'left-pad', '--fields', 'version'], { cwd: scratch(ctx, 'yarn') }),
};

const NODE_PROBE = [
  "const u = process.argv[1];",
  "const r = require('https').get(u, { timeout: 20000 }, (res) => { console.log('HTTP ' + res.statusCode + ' from ' + u); process.exit(0); });",
  "r.on('timeout', () => r.destroy(new Error('timed out')));",
  "r.on('error', (e) => { console.error((e.code ? e.code + ': ' : '') + e.message); process.exit(1); });",
].join('\n');

export const node: Tool = {
  id: 'node',
  label: 'Node.js',
  description: 'Node scripts, and VS Code extensions after a restart (NODE_EXTRA_CA_CERTS)',
  detect: (ctx) => detectProgram(ctx, 'node'),
  desired: async (ctx) => [
    { setting: new EnvSetting(ctx.p, 'NODE_EXTRA_CA_CERTS'), value: ctx.bundle, why: 'Node adds these certificates to its built-in roots (every Node version since 7).' },
  ],
  notes: async (ctx) => {
    const notes: string[] = [];
    if (ctx.p.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
      notes.push('NODE_TLS_REJECT_UNAUTHORIZED=0 is set, which turns certificate checks off for Node. Remove it from where it is set once Node trusts the corporate root.');
    }
    return notes;
  },
  // NODE_USE_ENV_PROXY makes Node 24+ use HTTPS_PROXY, like other tools; older versions ignore it.
  test: (ctx) => runTest(ctx, 'node', ['-e', NODE_PROBE, target(ctx, 'https://registry.npmjs.org/')], { env: { ...ctx.testEnv, NODE_USE_ENV_PROXY: '1' } }),
};
