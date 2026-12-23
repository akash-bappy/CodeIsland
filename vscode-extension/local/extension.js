// UI half: runs on the Mac, beside CodeIsland.
'use strict';
const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createLink } = require('./link');
const { createForwarder } = require('./forward');
const { machineName, isOlder } = require('./machine');

let link = null;
let forwarder = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// CodeIsland listens in the user's own temporary folder, whatever TMPDIR says.
function controlSocket() {
  if (process.env.CODEISLAND_CONTROL_SOCKET) return process.env.CODEISLAND_CONTROL_SOCKET;
  let folder = os.tmpdir();
  try {
    folder = execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim();
  } catch { /* TMPDIR is that folder unless someone changed it */ }
  return path.join(folder, 'codeisland-hosts', 'control.sock');
}

async function remoteVersion(attempts) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await vscode.commands.executeCommand('codeisland.remote.version');
    } catch {
      if (attempt + 1 < attempts) await sleep(2000); // it may still be starting
    }
  }
  return null;
}

async function askToReload(message) {
  if (await vscode.window.showInformationMessage(message, 'Reload Window')) {
    await vscode.commands.executeCommand('workbench.action.reloadWindow');
  }
}

// VS Code puts a workspace extension on the remote. True once it answers
// with this version.
async function ensureRemoteHalf(context, log) {
  // The prototype's halves would compete for the same socket.
  const commands = await vscode.commands.getCommands(true);
  if (commands.includes('codeislandSpike.remote.ping')) {
    await vscode.commands.executeCommand('workbench.extensions.uninstallExtension',
      'codeisland-spike.codeisland-spike-remote');
    await askToReload('CodeIsland removed its old prototype here. Reload to continue.');
    return false;
  }
  const bundled = fs.readFileSync(path.join(context.extensionPath, 'remote-version'), 'utf8').trim();
  const found = await remoteVersion(2);
  if (found && !isOlder(found, bundled)) return true;
  log(`installing the remote half ${bundled} (found ${found || 'none'})`);
  await vscode.commands.executeCommand('workbench.extensions.installExtension',
    vscode.Uri.file(path.join(context.extensionPath, 'remote.vsix')));
  if (!found && await remoteVersion(5)) return true;
  await askToReload('Reload to finish CodeIsland setup on this machine.');
  return false;
}

function activate(context) {
  // SSH hosts and WSL have their own routes; a local window needs none.
  const remote = vscode.env.remoteName;
  const folders = vscode.workspace.workspaceFolders || [];
  const authority = folders[0]?.uri.authority;
  const relevant = remote && !['ssh-remote', 'wsl'].includes(remote) && authority;

  const file = path.join(os.homedir(), '.codeisland', 'tunnel.log');
  const log = (message) => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${new Date().toISOString()} [${process.pid}] ${message}\n`);
    } catch { /* logging never breaks a hook */ }
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('codeisland.local.hook', ({ id, payload }) => {
      if (!forwarder) throw new Error('CodeIsland is not connected');
      return forwarder.send(id, payload);
    }),
    vscode.commands.registerCommand('codeisland.local.cancel', ({ id }) => forwarder?.cancel(id)),
    { dispose: () => { link?.dispose(); forwarder?.dispose(); } },
  );
  if (!relevant) return;

  const neverKey = `never:${authority}`;

  async function attach(send, setup) {
    if (!await ensureRemoteHalf(context, log)) return;
    const started = await vscode.commands.executeCommand('codeisland.remote.start');
    send({
      op: 'attach', setup, authority, remoteSocket: started.socket,
      name: machineName(authority),
      scheme: vscode.env.uriScheme,
      folders: folders.map((folder) => folder.uri.path),
    });
  }

  async function onMessage(message, send) {
    if (message.op === 'known') {
      if (message.known) return attach(send, false);
      if (context.globalState.get(neverKey)) return;
      const choice = await vscode.window.showInformationMessage(
        'Show this machine on CodeIsland? This installs a helper there and adds CodeIsland’s hooks to your agents’ settings.',
        'Set Up', 'Never Here');
      if (choice === 'Never Here') await context.globalState.update(neverKey, true);
      if (choice === 'Set Up') await attach(send, true);
    } else if (message.op === 'attached') {
      forwarder?.dispose();
      forwarder = createForwarder({ socketPath: message.socket });
      log(`attached ${authority}`);
    } else if (message.op === 'exec') {
      let result;
      try {
        result = await vscode.commands.executeCommand('codeisland.remote.exec',
          { command: message.command, timeout: message.timeout });
      } catch (error) {
        result = { stdout: '', stderr: error.message, code: -1 };
      }
      send({ op: 'result', id: message.id, ...result });
    } else if (message.op === 'removed') {
      forwarder?.dispose();
      forwarder = null;
      await vscode.commands.executeCommand('codeisland.remote.stop');
    } else if (message.op === 'error') {
      log(`CodeIsland: ${message.message}`);
      vscode.window.showWarningMessage(`CodeIsland: ${message.message}`);
    }
  }

  link = createLink({
    socketPath: controlSocket(),
    handlers: {
      connected: (send) => send({ op: 'query', authority }),
      message: (message, send) => onMessage(message, send).catch((error) => log(error.message)),
      closed: () => { forwarder?.dispose(); forwarder = null; },
    },
  });
}

module.exports = { activate, deactivate: () => { link?.dispose(); forwarder?.dispose(); } };
