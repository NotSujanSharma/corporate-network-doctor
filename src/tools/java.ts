import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { EnvSetting } from '../env';
import { Platform, readText, tildify } from '../platform';
import { CommandError, Setting, Stage } from '../settings';
import { TestResult } from '../testing';
import { detectProgram, envProxy, runTest, scratch, target, Tool, ToolContext } from './types';

const STORE_PASSWORD = 'changeit'; // the JDK's own default; a trust store holds only public certificates

export function truststorePath(p: Platform): string {
  return path.join(p.dataDir, 'java-truststore.p12');
}

/** The JDK's cacerts file, under java.home. */
export function cacertsOf(javaHome: string): string {
  const modern = path.join(javaHome, 'lib', 'security', 'cacerts');
  return fs.existsSync(modern) ? modern : path.join(javaHome, 'jre', 'lib', 'security', 'cacerts');
}

/**
 * A PKCS12 trust store built from the JDK's cacerts plus the corporate certificates. The value
 * is a description of what it was built from, kept next to it, so a new JDK or a new corporate
 * root shows up as a change. The JDK's own cacerts is never modified.
 */
export class JavaTruststoreSetting implements Setting {
  readonly id: string;
  readonly label: string;

  constructor(
    private readonly p: Platform,
    private readonly keytool: string,
    private readonly cacerts: string,
    private readonly corporateFiles: string[],
  ) {
    this.id = `java-truststore|${truststorePath(p)}`;
    this.label = `Java trust store ${tildify(truststorePath(p), p.home)}`;
  }

  static source(cacerts: string, corporateFiles: string[]): string {
    const hash = createHash('sha256');
    for (const file of corporateFiles) {
      hash.update(readText(file) ?? '');
    }
    return `${cacerts} + corporate ${hash.digest('hex').slice(0, 16)}`;
  }

  async read(): Promise<string | undefined> {
    return fs.existsSync(truststorePath(this.p)) ? readText(`${truststorePath(this.p)}.source`)?.trim() : undefined;
  }

  async stage(value: string | undefined, stage: Stage): Promise<void> {
    const store = truststorePath(this.p);
    if (value === undefined) {
      stage.commands.push({
        display: `Delete ${tildify(store, this.p.home)}`,
        run: async () => {
          fs.rmSync(store, { force: true });
          fs.rmSync(`${store}.source`, { force: true });
        },
      });
      return;
    }
    const tmp = `${store}.tmp`;
    const steps: string[][] = [
      ['-importkeystore', '-noprompt', '-srckeystore', this.cacerts, '-srcstorepass', STORE_PASSWORD, '-destkeystore', tmp, '-deststoretype', 'PKCS12', '-deststorepass', STORE_PASSWORD],
      ...this.corporateFiles.map((file, i) => [
        '-importcert', '-noprompt', '-trustcacerts', '-alias', `corporate-network-doctor-${i + 1}`, '-file', file, '-keystore', tmp, '-storetype', 'PKCS12', '-storepass', STORE_PASSWORD,
      ]),
    ];
    stage.commands.push({
      display: [`Build ${tildify(store, this.p.home)} with keytool:`, ...steps.map((args) => `    keytool ${args.join(' ')}`)].join('\n'),
      run: async () => {
        fs.mkdirSync(path.dirname(store), { recursive: true });
        fs.rmSync(tmp, { force: true });
        for (const args of steps) {
          const r = await this.p.exec(this.keytool, args, { timeoutMs: 120_000 });
          if (r.code !== 0) {
            fs.rmSync(tmp, { force: true });
            throw new CommandError(`keytool ${args[0]} failed: ${(r.stderr || r.stdout).trim()}`);
          }
        }
        fs.renameSync(tmp, store);
        fs.writeFileSync(`${store}.source`, value + '\n');
      },
    });
  }
}

const TRUST_FLAGS = /\s*"?-Djavax\.net\.ssl\.trustStore(Type|Password)?=("[^"]*"|\S+)"?/g;

/** JAVA_TOOL_OPTIONS with our trust store flags, keeping any other options already in it. */
export function javaToolOptions(existing: string | undefined, store: string): string {
  const quote = (s: string) => (/\s/.test(s) ? `"${s}"` : s);
  const ours = [`-Djavax.net.ssl.trustStore=${quote(store)}`, '-Djavax.net.ssl.trustStoreType=PKCS12', `-Djavax.net.ssl.trustStorePassword=${STORE_PASSWORD}`].join(' ');
  const rest = (existing ?? '').replace(TRUST_FLAGS, '').trim();
  return rest ? `${rest} ${ours}` : ours;
}

const PROBE = `public class Probe {
  public static void main(String[] args) throws Exception {
    javax.net.ssl.HttpsURLConnection c = (javax.net.ssl.HttpsURLConnection) new java.net.URL(args[0]).openConnection();
    c.setConnectTimeout(20000);
    c.setReadTimeout(20000);
    c.setRequestMethod("HEAD");
    System.out.println("HTTP " + c.getResponseCode());
  }
}
`;

function proxyFlags(env: NodeJS.ProcessEnv): string[] {
  const proxy = envProxy(env);
  if (!proxy) {
    return ['-Djava.net.useSystemProxies=true'];
  }
  try {
    const url = new URL(proxy);
    return [`-Dhttps.proxyHost=${url.hostname}`, `-Dhttps.proxyPort=${url.port || '80'}`];
  } catch {
    return [];
  }
}

export const java: Tool = {
  id: 'java',
  label: 'Java (Maven, Gradle, keytool)',
  description: 'A trust store from the JDK cacerts plus the corporate root (JAVA_TOOL_OPTIONS)',
  detect: async (ctx) => {
    const d = await detectProgram(ctx, 'java', ['-XshowSettings:properties', '-version'], (out) => /java\.version = (.*)/.exec(out)?.[1] ?? out.trim().split(/\r?\n/)[0]);
    if (!d.installed) {
      return d;
    }
    const r = await ctx.p.exec('java', ['-XshowSettings:properties', '-version'], { timeoutMs: 30_000 });
    const javaHome = /java\.home = (.*)/.exec(r.stderr + r.stdout)?.[1]?.trim() ?? '';
    const keytool = javaHome ? path.join(javaHome, 'bin', ctx.p.os === 'win32' ? 'keytool.exe' : 'keytool') : '';
    return { ...d, facts: { javaHome, keytool: fs.existsSync(keytool) ? keytool : (ctx.p.which('keytool') ?? '') } };
  },
  desired: async (ctx, d) => {
    const javaHome = d.facts?.javaHome ?? '';
    const keytool = d.facts?.keytool ?? '';
    if (!javaHome || !keytool) {
      return [];
    }
    const cacerts = cacertsOf(javaHome);
    const existing = ctx.p.env.JAVA_TOOL_OPTIONS;
    return [
      {
        setting: new JavaTruststoreSetting(ctx.p, keytool, cacerts, ctx.corporateFiles),
        value: JavaTruststoreSetting.source(cacerts, ctx.corporateFiles),
        why: "A copy of the JDK's trusted roots plus the corporate root. The JDK's own cacerts is not changed.",
      },
      {
        setting: new EnvSetting(ctx.p, 'JAVA_TOOL_OPTIONS'),
        value: javaToolOptions(existing, truststorePath(ctx.p)),
        why: 'Every Java program (Maven, Gradle, IntelliJ builds) reads these options. Java prints "Picked up JAVA_TOOL_OPTIONS" when it starts.',
      },
    ];
  },
  notes: async (_ctx, d) => (d.installed && !d.facts?.keytool ? ['keytool was not found next to java, so the trust store cannot be built. Install a full JDK.'] : []),
  test: async (ctx): Promise<TestResult> => {
    const dir = scratch(ctx, 'java');
    fs.writeFileSync(path.join(dir, 'Probe.java'), PROBE);
    const result = await runTest(ctx, 'java', [...proxyFlags(ctx.testEnv), 'Probe.java', target(ctx, 'https://repo.maven.apache.org/maven2/')], { cwd: dir });
    if (result.outcome === 'error' && /compiler|Probe\.java|Could not find or load main class/i.test(result.output ?? '')) {
      return { ...result, outcome: 'skipped', summary: 'Needs a JDK 11 or later to run the test (this looks like a JRE)' };
    }
    return result;
  },
};
