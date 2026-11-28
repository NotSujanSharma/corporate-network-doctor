import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { Controller, ViewState } from './controller';

type Message =
  | { type: 'ready' | 'checkNetwork' | 'chooseCertificate' | 'rebuildBundle' | 'openBundle' | 'testAll' | 'applyAll' | 'undoAll' | 'useProxy' | 'refresh' | 'showLog' }
  | { type: 'preview' | 'apply' | 'undo' | 'test'; id: string };

/** The Network Doctor page: one panel, its state pushed from the controller. */
export class DoctorPanel implements vscode.Disposable {
  private static current?: DoctorPanel;
  private readonly disposables: vscode.Disposable[] = [];

  static show(extensionUri: vscode.Uri, controller: Controller): DoctorPanel {
    if (DoctorPanel.current) {
      DoctorPanel.current.panel.reveal();
      return DoctorPanel.current;
    }
    const panel = vscode.window.createWebviewPanel('networkDoctor', 'Network Doctor', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'media')],
    });
    DoctorPanel.current = new DoctorPanel(panel, extensionUri, controller);
    return DoctorPanel.current;
  }

  private constructor(
    readonly panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    private readonly controller: Controller,
  ) {
    panel.iconPath = vscode.Uri.joinPath(extensionUri, 'media', 'icon.png');
    panel.webview.html = this.html(panel.webview, extensionUri);
    this.disposables.push(
      panel.onDidDispose(() => this.dispose()),
      panel.webview.onDidReceiveMessage((m: Message) => void this.handle(m)),
      controller.onState((state) => void this.post(state)),
    );
  }

  private post(state: ViewState): Thenable<boolean> {
    return this.panel.webview.postMessage({ type: 'state', state });
  }

  private async handle(m: Message): Promise<void> {
    const c = this.controller;
    switch (m.type) {
      case 'ready':
        await c.refreshAll();
        if (!c.doctor.corporate().length) {
          await c.checkNetwork();
        }
        return;
      case 'refresh':
        await c.refreshCertificates(true);
        await c.refreshAll();
        return;
      case 'checkNetwork':
        await c.checkNetwork();
        return;
      case 'chooseCertificate':
        return c.chooseCertificate();
      case 'rebuildBundle':
        return c.rebuildBundle();
      case 'openBundle':
        return c.openBundle();
      case 'testAll':
        return c.testAll();
      case 'applyAll':
        return c.applyAll();
      case 'undoAll':
        return c.undoAll();
      case 'useProxy':
        return c.useProxyEverywhere();
      case 'showLog':
        c.log.show(false);
        return;
      case 'preview':
        return c.preview(m.id);
      case 'apply':
        await c.apply(m.id);
        return;
      case 'undo':
        return c.undo(m.id);
      case 'test':
        return c.test(m.id);
    }
  }

  private html(webview: vscode.Webview, extensionUri: vscode.Uri): string {
    const nonce = randomBytes(16).toString('base64');
    const media = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', file));
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; font-src ${webview.cspSource}; script-src 'nonce-${nonce}'; img-src ${webview.cspSource};">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${media('codicons/codicon.css')}">
<link rel="stylesheet" href="${media('panel.css')}">
<title>Network Doctor</title>
</head>
<body>
<main id="app"><p class="loading"><span class="codicon codicon-loading codicon-modifier-spin"></span> Loading…</p></main>
<script nonce="${nonce}" src="${media('panel.js')}"></script>
</body>
</html>`;
  }

  dispose(): void {
    DoctorPanel.current = undefined;
    vscode.Disposable.from(...this.disposables).dispose();
  }
}
