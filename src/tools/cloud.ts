import * as path from 'node:path';
import { Desired } from '../engine';
import { EnvSetting } from '../env';
import { readText } from '../platform';
import { GcloudSetting } from '../settings';
import { TestResult } from '../testing';
import { osStoreSteps } from './system';
import { detectProgram, runTest, Tool } from './types';

export const azure: Tool = {
  id: 'az',
  label: 'Azure CLI',
  description: 'az (Python requests: REQUESTS_CA_BUNDLE)',
  detect: (ctx) => detectProgram(ctx, 'az', ['version', '--output', 'tsv'], (out) => out.trim().split(/\s+/)[0] ?? ''),
  desired: async (ctx) => [
    { setting: new EnvSetting(ctx.p, 'REQUESTS_CA_BUNDLE'), value: ctx.bundle, why: 'The Azure CLI documents REQUESTS_CA_BUNDLE for TLS-inspecting proxies.' },
  ],
  notes: async (ctx) =>
    ctx.p.env.AZURE_CLI_DISABLE_CONNECTION_VERIFICATION ? ['AZURE_CLI_DISABLE_CONNECTION_VERIFICATION is set, which turns certificate checks off for az. Remove it.'] : [],
  test: (ctx) => runTest(ctx, 'az', ['extension', 'list-available', '--output', 'none', '--only-show-errors']),
};

export const aws: Tool = {
  id: 'aws',
  label: 'AWS CLI',
  description: 'aws for every profile (AWS_CA_BUNDLE)',
  detect: (ctx) => detectProgram(ctx, 'aws'),
  desired: async (ctx) => [{ setting: new EnvSetting(ctx.p, 'AWS_CA_BUNDLE'), value: ctx.bundle, why: 'The AWS CLI and SDKs use this file instead of their built-in roots, for every profile.' }],
  // A public bucket, read without credentials: any answer from S3 (even AccessDenied) proves TLS worked.
  test: (ctx) =>
    runTest(ctx, 'aws', ['s3api', 'head-bucket', '--bucket', 'noaa-ghcn-pds', '--no-sign-request', '--region', 'us-east-1'], {
      succeeded: (out) => /\((403|404|AccessDenied|NoSuchBucket|Forbidden|Not Found)\)|An error occurred \((403|404)\)/i.test(out),
    }),
};

export const gcloud: Tool = {
  id: 'gcloud',
  label: 'Google Cloud CLI',
  description: 'gcloud, gsutil and bq (core/custom_ca_certs_file)',
  detect: (ctx) => detectProgram(ctx, 'gcloud', ['version'], (out) => /Google Cloud SDK (.*)/.exec(out)?.[1] ?? ''),
  desired: async (ctx) => [{ setting: new GcloudSetting(ctx.p, 'core/custom_ca_certs_file'), value: ctx.bundle, why: 'gcloud uses this file instead of its built-in roots.' }],
  test: (ctx) => runTest(ctx, 'gcloud', ['info', '--run-diagnostics', '--quiet']),
};

/** The host of the DEFAULT profile in ~/.databrickscfg, if any. */
function databricksHost(home: string, env: NodeJS.ProcessEnv): string | undefined {
  if (env.DATABRICKS_HOST) {
    return env.DATABRICKS_HOST;
  }
  const text = readText(env.DATABRICKS_CONFIG_FILE || path.join(home, '.databrickscfg')) ?? '';
  const section = /^\[DEFAULT\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(text)?.[1] ?? '';
  return /^\s*host\s*=\s*(\S+)/m.exec(section)?.[1];
}

export const databricks: Tool = {
  id: 'databricks',
  label: 'Databricks CLI',
  description: 'The Go-based Databricks CLI (SSL_CERT_FILE on Linux, the OS store elsewhere)',
  detect: (ctx) => detectProgram(ctx, 'databricks', ['--version']),
  desired: async (ctx): Promise<Desired[]> =>
    // Go reads SSL_CERT_FILE only on Linux; on macOS and Windows it asks the operating system.
    ctx.p.os === 'linux' ? [{ setting: new EnvSetting(ctx.p, 'SSL_CERT_FILE'), value: ctx.bundle, why: 'Go programs on Linux read this file instead of the system bundle.' }] : [],
  manual: (ctx) => (ctx.p.os !== 'linux' && !ctx.corporateInOsStore ? osStoreSteps(ctx) : []),
  notes: async (ctx) =>
    ctx.p.os !== 'linux' ? [ctx.corporateInOsStore ? 'The Databricks CLI uses the operating system store, which has the corporate root.' : 'The Databricks CLI uses the operating system store: add the corporate root there.'] : [],
  test: async (ctx): Promise<TestResult> => {
    const host = databricksHost(ctx.p.home, ctx.testEnv);
    if (!host) {
      return { outcome: 'skipped', summary: 'No workspace in ~/.databrickscfg [DEFAULT] or DATABRICKS_HOST to test against' };
    }
    // Any answer from the workspace, even "not authenticated", proves the TLS handshake worked.
    const result = await runTest(ctx, 'databricks', ['current-user', 'me', '--output', 'json'], {
      succeeded: (out) => /\b(401|403)\b|invalid access token|not authorized|unauthorized/i.test(out),
    });
    if (result.outcome === 'error' && /cannot configure default credentials/i.test(result.output ?? '')) {
      return { ...result, outcome: 'skipped', summary: 'Not signed in, so the CLI did not connect (run databricks auth login, then test again)' };
    }
    return result;
  },
};
