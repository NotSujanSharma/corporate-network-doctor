import * as fs from 'node:fs';
import * as path from 'node:path';
import { Desired, ManualStep } from '../engine';
import { ExecResult, Platform } from '../platform';
import { SettingsAccess } from '../settings';
import { classify, TestResult } from '../testing';

export interface ToolContext {
  p: Platform;
  /** The combined bundle (public + OS store + corporate roots). */
  bundle: string;
  /** Corporate certificates as separate .crt files, one per certificate. */
  corporateFiles: string[];
  /** SHA-256 fingerprints of the corporate certificates. */
  corporatePrints: string[];
  /** Every corporate certificate is in the operating system's store. */
  corporateInOsStore: boolean;
  /** VS Code settings; missing outside VS Code. */
  vscode?: SettingsAccess;
  /** HTTPS request from inside VS Code's extension host, as other extensions make them. */
  inProcessProbe?: (url: string) => Promise<TestResult>;
  /** Environment for tool tests: this process plus the variables this extension manages. */
  testEnv: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** A scratch directory for tests (pip download, Java probe). */
  tmpDir: string;
  /** Points tool tests at this HTTPS server instead of the public ones (used by this extension's own tests). */
  testServer?: string;
}

export interface Detection {
  installed: boolean;
  version?: string;
  /** Where the program is. */
  path?: string;
  /** Anything the tool's plan needs to know (Yarn major version, Java home...). */
  facts?: Record<string, string>;
}

export interface Tool {
  id: string;
  label: string;
  /** What it covers, one line. */
  description: string;
  detect(ctx: ToolContext): Promise<Detection>;
  /** Settings that must hold certain values for the tool to trust the corporate root. */
  desired(ctx: ToolContext, d: Detection): Promise<Desired[]>;
  /** Steps that need administrator rights, shown but not run. */
  manual?(ctx: ToolContext, d: Detection): ManualStep[];
  /** Things worth knowing, such as certificate checks turned off somewhere else. */
  notes?(ctx: ToolContext, d: Detection): Promise<string[]>;
  test?(ctx: ToolContext, d: Detection): Promise<TestResult>;
}

/** Runs `command --version` (or the given args) and returns the first line. */
export async function detectProgram(ctx: ToolContext, command: string, args = ['--version'], pick = (out: string) => out.trim().split(/\r?\n/)[0]): Promise<Detection> {
  const resolved = ctx.p.which(command);
  if (!resolved) {
    return { installed: false };
  }
  const r = await ctx.p.exec(command, args, { timeoutMs: 30_000 });
  if (r.notFound || (r.code !== 0 && !r.stdout.trim() && !r.stderr.trim())) {
    return { installed: false };
  }
  return { installed: true, version: pick(`${r.stdout}\n${r.stderr}`).slice(0, 120), path: resolved };
}

export async function runTest(ctx: ToolContext, command: string, args: string[], options: { succeeded?: (output: string) => boolean; input?: string; env?: NodeJS.ProcessEnv; cwd?: string } = {}): Promise<TestResult> {
  const r: ExecResult = await ctx.p.exec(command, args, { env: options.env ?? ctx.testEnv, timeoutMs: ctx.timeoutMs, input: options.input, cwd: options.cwd ?? ctx.tmpDir });
  const shown = [command, ...args.map((a) => (/[\s"']/.test(a) ? JSON.stringify(a) : a))].join(' ');
  return classify(r, shown.length > 200 ? `${shown.slice(0, 200)}…` : shown, options.succeeded);
}

export function scratch(ctx: ToolContext, name: string): string {
  const dir = path.join(ctx.tmpDir, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** The URL a tool test connects to: the public one, or the test server with the same path. */
export function target(ctx: ToolContext, url: string): string {
  return ctx.testServer ? new URL(new URL(url).pathname, ctx.testServer).toString() : url;
}

/** The URL of the proxy that tests should use, from the environment. */
export function envProxy(env: NodeJS.ProcessEnv): string | undefined {
  return env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || undefined;
}
