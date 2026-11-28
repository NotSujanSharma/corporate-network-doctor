import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, Server } from 'node:https';
import { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { createPlatform, ExecOptions, ExecResult, Platform } from '../src/platform';

export const fixtures = path.join(__dirname, '..', '..', 'test', 'fixtures');
export const fixture = (name: string) => path.join(fixtures, name);

export function hasProgram(command: string, args = ['--version']): boolean {
  try {
    execFileSync(command, args, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export interface Pki {
  dir: string;
  root: X509Certificate;
  intermediate: X509Certificate;
  rootFile: string;
  /** What a TLS-inspecting proxy presents: leaf, then intermediate. */
  serverKey: Buffer;
  serverChain: string;
}

/** A root and intermediate named like Zscaler's, and a localhost certificate they issued. */
export function makePki(): Pki {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cnd-pki-'));
  const run = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  writeFileSync(path.join(dir, 'ca.ext'), 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\n');
  writeFileSync(path.join(dir, 'leaf.ext'), 'basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1\nauthorityKeyIdentifier=keyid\n');
  run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'root.key', '-out', 'root.pem', '-days', '3', '-subj', '/O=Zscaler Inc./CN=Zscaler Root CA (test)', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign');
  run('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'int.key', '-out', 'int.csr', '-subj', '/O=Zscaler Inc./CN=Zscaler Intermediate Root CA (test)');
  run('x509', '-req', '-in', 'int.csr', '-CA', 'root.pem', '-CAkey', 'root.key', '-CAcreateserial', '-out', 'int.pem', '-days', '3', '-extfile', 'ca.ext');
  run('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=localhost');
  run('x509', '-req', '-in', 'leaf.csr', '-CA', 'int.pem', '-CAkey', 'int.key', '-CAcreateserial', '-out', 'leaf.pem', '-days', '3', '-extfile', 'leaf.ext');
  const read = (f: string) => readFileSync(path.join(dir, f), 'utf8');
  return {
    dir,
    root: new X509Certificate(read('root.pem')),
    intermediate: new X509Certificate(read('int.pem')),
    rootFile: path.join(dir, 'root.pem'),
    serverKey: readFileSync(path.join(dir, 'leaf.key')),
    serverChain: read('leaf.pem') + read('int.pem'),
  };
}

/** An HTTPS server on localhost that answers everything, as an inspecting proxy would sit in front of npm or PyPI. */
export async function startServer(pki: Pki): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  const handler: Parameters<typeof createServer>[1] = (req, res) => {
    if (req.url?.startsWith('/-/ping')) {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    } else if (req.method === 'HEAD' || req.url === '/' || req.url?.startsWith('/maven2')) {
      res.writeHead(200, { 'content-type': 'text/html' }).end();
    } else {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not here');
    }
  };
  const options = { key: pki.serverKey, cert: pki.serverChain };
  const v4: Server = createServer(options, handler);
  await new Promise<void>((resolve) => v4.listen(0, '127.0.0.1', resolve));
  const port = (v4.address() as AddressInfo).port;
  // "localhost" is ::1 first on some systems, and not every tool falls back to 127.0.0.1 (wget).
  const v6: Server = createServer(options, handler);
  const hasV6 = await new Promise<boolean>((resolve) => {
    v6.once('error', () => resolve(false));
    v6.listen(port, '::1', () => resolve(true));
  });
  const close = (s: Server) => new Promise<void>((resolve) => s.close(() => resolve()));
  return {
    url: `https://localhost:${port}/`,
    port,
    close: async () => {
      await close(v4);
      if (hasV6) {
        await close(v6);
      }
    },
  };
}

/** Environment without anything that would point tools at the real home or real settings. */
export function cleanEnv(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^(npm_|NPM_CONFIG|PIP_|SSL_CERT|REQUESTS_CA|NODE_EXTRA|NODE_OPTIONS|CURL_CA|AWS_CA|JAVA_TOOL|XDG_|GIT_|HTTPS?_PROXY|NO_PROXY|WGETRC|CONDARC|UV_)/i.test(k)) {
      env[k] = v;
    }
  }
  return { ...env, HOME: home, USERPROFILE: home, SHELL: '/bin/bash', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', ...extra };
}

export interface TempHome {
  home: string;
  p: Platform;
  cleanup: () => void;
}

/**
 * A temporary home directory. By default it follows this system's conventions; `os: 'linux'`
 * exercises the shell start-up file handling anywhere, since that only writes files.
 */
export function tempHome(options: { os?: Platform['os']; env?: NodeJS.ProcessEnv } = {}): TempHome {
  const home = mkdtempSync(path.join(os.tmpdir(), 'cnd-home-'));
  const windowsDirs = process.platform === 'win32' ? { APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local') } : {};
  const p = createPlatform({ home, env: cleanEnv(home, { ...windowsDirs, ...options.env }), os: options.os });
  return { home, p, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

/**
 * On Windows, environment variables are the user's real ones (HKCU\Environment), so tests that
 * apply them only run on CI machines, never on a developer's own Windows account.
 */
export const touchesRealUserEnv = process.platform === 'win32' && !process.env.CI;

/** A platform for another operating system: programs are answered by `answer`, and every call is recorded. */
export function fakePlatform(
  os: Platform['os'],
  home: string,
  answer: (command: string, args: string[], options: ExecOptions) => Partial<ExecResult> | undefined,
): Platform & { calls: Array<{ command: string; args: string[] }> } {
  const calls: Array<{ command: string; args: string[] }> = [];
  return {
    os,
    home,
    env: { PATH: '' },
    dataDir: path.join(home, '.corporate-network-doctor'),
    calls,
    which: (command) => command,
    exec: async (command, args, options = {}) => {
      calls.push({ command, args });
      const result = answer(command, args, options);
      return { code: 0, stdout: '', stderr: '', notFound: !result, timedOut: false, ...result };
    },
  };
}
