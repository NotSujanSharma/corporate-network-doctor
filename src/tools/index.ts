import { EnvSetting } from '../env';
import { Desired } from '../engine';
import { Platform } from '../platform';
import { FileSetting, GcloudSetting, GitSetting, Setting, SettingsAccess, VscodeSetting } from '../settings';
import { aws, azure, databricks, gcloud } from './cloud';
import { java, JavaTruststoreSetting } from './java';
import { node, npm, pnpm, yarn } from './javascript';
import { conda, pip, poetry, python, uv } from './python';
import { curl, docker, git, systemStore, wget } from './system';
import { Tool } from './types';
import { ConfigFormat } from '../configFile';

export const vscodeTool: Tool = {
  id: 'vscode',
  label: 'VS Code',
  description: 'Marketplace, sign-in, Copilot and extensions that use VS Code networking',
  detect: async (ctx) => ({ installed: !!ctx.vscode, version: ctx.vscode ? 'this window' : undefined }),
  desired: async (ctx) => {
    const desired: Desired[] = [];
    const access = ctx.vscode;
    if (!access) {
      return desired;
    }
    // Only settings that turn trust off are changed; VS Code's defaults are already right.
    if (access.effectiveValue('http.systemCertificates') === false) {
      desired.push({ setting: new VscodeSetting(access, 'http.systemCertificates'), value: 'true', why: 'Lets VS Code and extensions trust the certificates in the operating system store.' });
    }
    if (access.effectiveValue('http.proxyStrictSSL') === false) {
      desired.push({ setting: new VscodeSetting(access, 'http.proxyStrictSSL'), value: undefined, why: 'false turns certificate checks off for extensions. The default (true) keeps them on.' });
    }
    return desired;
  },
  notes: async (ctx) => [
    ctx.corporateInOsStore
      ? 'VS Code trusts the operating system store, which has the corporate root.'
      : 'VS Code itself trusts the operating system store, which does not have the corporate root. Add it there (see "Operating system certificate store").',
    'Extensions that bring their own HTTP client also need NODE_EXTRA_CA_CERTS (the Node.js row) and a restart of VS Code.',
  ],
  test: async (ctx) => (ctx.inProcessProbe ? ctx.inProcessProbe('https://marketplace.visualstudio.com/') : { outcome: 'skipped', summary: 'Only available inside VS Code' }),
};

export const TOOLS: Tool[] = [systemStore, vscodeTool, node, npm, pnpm, yarn, python, pip, uv, poetry, conda, git, java, docker, azure, aws, gcloud, databricks, curl, wget];

export function findTool(id: string): Tool | undefined {
  return TOOLS.find((t) => t.id === id);
}

/** Rebuilds a setting from the id saved in the journal, so it can be undone after a restart. */
export function settingFromId(id: string, p: Platform, vscode?: SettingsAccess): Setting | undefined {
  const [kind, ...rest] = id.split('|');
  switch (kind) {
    case 'file': {
      const [format, file, section, key] = rest;
      return new FileSetting(p, file, format as ConfigFormat, section || undefined, key);
    }
    case 'git':
      return new GitSetting(p, rest[0]);
    case 'gcloud':
      return new GcloudSetting(p, rest[0]);
    case 'env':
      return new EnvSetting(p, rest[0]);
    case 'vscode':
      return vscode ? new VscodeSetting(vscode, rest[0]) : undefined;
    case 'java-truststore':
      // Undo only deletes the trust store, which needs neither keytool nor cacerts.
      return new JavaTruststoreSetting(p, '', '', []);
    default:
      return undefined;
  }
}
