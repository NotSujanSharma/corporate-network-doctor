import * as vscode from 'vscode';
import { Controller } from './controller';
import { Log } from './log';
import { DoctorPanel } from './panel';

/** Returned from activate() so the tests in test/vscode can drive the extension. */
export interface Api {
  controller: Controller;
}

export function activate(context: vscode.ExtensionContext): Api {
  const log = new Log();
  const controller = new Controller(context, log);
  context.subscriptions.push(log, controller);
  // VS Code keeps the terminal variables across restarts; refresh them in case env.sh changed outside VS Code.
  void controller.syncTerminalEnvironment();

  const open = () => DoctorPanel.show(context.extensionUri, controller);
  const commands: Record<string, () => unknown> = {
    'networkDoctor.open': open,
    'networkDoctor.checkNetwork': async () => {
      open();
      await controller.checkNetwork();
    },
    'networkDoctor.chooseCertificate': () => controller.chooseCertificate(),
    'networkDoctor.rebuildBundle': () => controller.rebuildBundle(),
    'networkDoctor.testAll': async () => {
      open();
      await controller.testAll();
    },
    'networkDoctor.undoAll': () => controller.undoAll(),
    'networkDoctor.showLog': () => log.show(false),
  };
  for (const [id, handler] of Object.entries(commands)) {
    context.subscriptions.push(vscode.commands.registerCommand(id, handler));
  }
  return { controller };
}

export function deactivate(): void {
  // Nothing to clean up: changes stay until the user undoes them.
}
