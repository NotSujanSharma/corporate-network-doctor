import * as vscode from 'vscode';

/** Hides passwords in URLs (proxy settings), for anything written to the log. */
export function redact(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s:]+:[^/@\s]+@/gi, '$1***:***@');
}

/** The "Network Doctor" output channel. Everything written here goes through redact(). */
export class Log implements vscode.Disposable {
  private readonly channel = vscode.window.createOutputChannel('Network Doctor');

  line(text = ''): void {
    this.channel.appendLine(redact(text));
  }

  info(text: string): void {
    this.line(`[${new Date().toLocaleTimeString()}] ${text}`);
  }

  show(preserveFocus = true): void {
    this.channel.show(preserveFocus);
  }

  dispose(): void {
    this.channel.dispose();
  }
}
