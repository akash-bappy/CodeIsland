// Workspace half: runs on the tunnel machine (or in its dev container).
'use strict';
const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRelay } = require('./relay');
const { runShell } = require('./shell');
const spikeHooks = require('./spike-hooks');

let relay = null;

function activate(context) {
  const channel = vscode.window.createOutputChannel('CodeIsland');
  context.subscriptions.push(channel);
  const file = path.join(os.homedir(), '.codeisland', 'tunnel.log');
  const log = (message) => {
    const line = `${new Date().toISOString()} [${process.pid}] ${message}`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${line}\n`);
      channel.appendLine(line);
    } catch { /* logging never breaks a hook */ }
  };

  // Hooks the prototype added would send everything twice.
  const removeSpike = () => {
    if (!fs.existsSync(path.join(os.homedir(), '.codeisland', 'spike'))) return;
    try {
      log(`removed the prototype's hooks from ${spikeHooks.uninstall()}`);
    } catch (error) {
      log(`prototype hooks not removed: ${error.message}`);
    }
  };

  const command = (name, action) => context.subscriptions.push(vscode.commands.registerCommand(name, action));

  command('codeisland.remote.version', () => context.extension.packageJSON.version);

  // Only the local half starts the relay: on a machine that is also an SSH
  // host, nothing here takes the socket unasked.
  command('codeisland.remote.start', async () => {
    removeSpike();
    if (!relay) {
      relay = createRelay({
        log,
        forward: (id, payload, waits) =>
          vscode.commands.executeCommand('codeisland.local.hook', { id, payload, waits }),
        cancel: (id) => vscode.commands.executeCommand('codeisland.local.cancel', { id }),
      });
      await relay.start();
    }
    return { socket: relay.socketPath };
  });

  command('codeisland.remote.stop', () => {
    relay?.dispose();
    relay = null;
  });

  command('codeisland.remote.exec', ({ command: text, timeout }) => runShell(text, timeout));
}

module.exports = { activate, deactivate: () => relay?.dispose() };
