/**
 * Minimal mock of the VS Code API for smoke-checking the built bundle (`scripts/smoke-extension.mjs`):
 * only what `src/extension.ts` uses. The mock state lives in `state`, which the smoke script reads.
 */
export const state = {
  commands: new Map(),
  status: null,
  panels: [],
  messages: [],
  config: { port: 0, host: '127.0.0.1', autoStart: true, notifyOnStart: true, probeSeconds: 1 },
};

export const StatusBarAlignment = { Left: 1, Right: 2 };
export const ViewColumn = { One: 1 };

export class MarkdownString {
  constructor(value) {
    this.value = value;
  }
}

export class Uri {
  static parse(value) {
    return { value };
  }
}

function disposable() {
  return { dispose() {} };
}

export const window = {
  createOutputChannel(name) {
    const channel = { name, lines: [], appendLine(line) { channel.lines.push(line); }, show() {}, dispose() {} };
    return channel;
  },
  createStatusBarItem(alignment, priority) {
    const item = {
      alignment, priority, text: '', tooltip: '', command: '', shown: false,
      show() { this.shown = true; },
      hide() {},
      dispose() {},
    };
    state.status = item;
    return item;
  },
  createWebviewPanel(viewType, title, column, options) {
    const panel = {
      viewType, title, column, options, revealed: 0, disposed: false, received: null,
      webview: {
        html: '',
        cspSource: 'https://mock.webview',
        onDidReceiveMessage(listener) {
          panel.onMessage = listener;
          return disposable();
        },
        async postMessage(message) {
          panel.received = message;
          return true;
        },
        asWebviewUri(uri) {
          return uri;
        },
      },
      onDidDispose(listener) {
        panel.onDispose = listener;
        return disposable();
      },
      reveal() {
        panel.revealed += 1;
      },
      dispose() {
        panel.disposed = true;
        if (panel.onDispose) panel.onDispose();
      },
    };
    state.panels.push(panel);
    return panel;
  },
  showInformationMessage(message, ...buttons) {
    state.messages.push({ kind: 'info', message, buttons });
    return Promise.resolve(undefined);
  },
  showWarningMessage(message, ...rest) {
    state.messages.push({ kind: 'warning', message, buttons: rest.filter((item) => typeof item === 'string') });
    return Promise.resolve(undefined);
  },
  showErrorMessage(message, ...buttons) {
    state.messages.push({ kind: 'error', message, buttons });
    return Promise.resolve(undefined);
  },
  showQuickPick(items) {
    return Promise.resolve(items[0]);
  },
  setStatusBarMessage(message) {
    state.messages.push({ kind: 'status', message });
    return disposable();
  },
};

export const workspace = {
  getConfiguration(section) {
    return {
      get(name, fallback) {
        const value = state.config[name];
        return value === undefined ? fallback : value;
      },
    };
  },
  onDidChangeConfiguration(listener) {
    state.onConfig = listener;
    return disposable();
  },
};

export const commands = {
  registerCommand(id, handler) {
    state.commands.set(id, handler);
    return disposable();
  },
};

export const env = {
  async openExternal(uri) {
    state.messages.push({ kind: 'open', message: uri.value });
  },
  clipboard: {
    async writeText(text) {
      state.messages.push({ kind: 'clipboard', message: text });
    },
  },
};
