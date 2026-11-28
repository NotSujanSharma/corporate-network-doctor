// Runs test/vscode/suite.ts inside a real VS Code window: npm run test:vscode
// Uses the installed VS Code (or VSCODE_EXECUTABLE) with a throwaway profile and a temporary
// HOME, so nothing in your own settings, shell files or tool configs is touched.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const root = path.join(__dirname, '..', '..', '..');
const candidates = [
  process.env.VSCODE_EXECUTABLE,
  '/usr/share/code/code',
  '/Applications/Visual Studio Code.app/Contents/MacOS/Electron',
  path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Microsoft VS Code', 'Code.exe'),
].filter((c): c is string => !!c);
const executable = candidates.find((c) => existsSync(c));
if (!executable) {
  console.error(`VS Code not found; set VSCODE_EXECUTABLE. Looked in:\n${candidates.join('\n')}`);
  process.exit(1);
}

const home = mkdtempSync(path.join(os.tmpdir(), 'cnd-vscode-'));
mkdirSync(path.join(home, 'ws'));
try {
  const result = spawnSync(
    executable,
    [
      path.join(home, 'ws'),
      `--extensionDevelopmentPath=${root}`,
      `--extensionTestsPath=${path.join(__dirname, 'suite.js')}`,
      `--user-data-dir=${path.join(home, 'user-data')}`,
      `--extensions-dir=${path.join(home, 'extensions')}`,
      '--disable-extensions',
      '--disable-workspace-trust',
      '--skip-welcome',
      '--skip-release-notes',
      '--disable-gpu',
    ],
    {
      stdio: 'inherit',
      env: { ...process.env, HOME: home, USERPROFILE: home, SHELL: '/bin/bash', ELECTRON_RUN_AS_NODE: undefined, VSCODE_IPC_HOOK_CLI: undefined, CND_TEST_HOME: home },
    },
  );
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(home, { recursive: true, force: true });
}
