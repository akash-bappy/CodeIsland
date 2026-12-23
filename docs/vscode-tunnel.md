# VS Code Remote Tunnels

Agents on a machine opened through a VS Code tunnel show on the island, and
their permission requests and questions can be answered there. No SSH route to
the machine is needed.

## Use it

1. **CodeIsland → Settings → Remote → Show VS Code tunnel machines.** The app
   installs its extension into VS Code (and Insiders or Cursor, if present).
2. Open a window on the tunnel machine and choose **Set Up**. CodeIsland
   installs a helper there and adds its hooks, as it does on an SSH host.
3. Start a new agent session on that machine.

The machine is listed under **Settings → Remote** by its tunnel name.

## How it works

```
agent hook
  → codeisland-remote-hook.py          (on the machine, as over SSH)
  → /tmp/codeisland-<uid>/island.sock
  → remote half: workspace extension   (vscode-extension/remote)
  → VS Code command, over the tunnel
  → local half: UI extension           (vscode-extension/local)
  → the machine's own socket on the Mac
  → HookServer
```

- The local half keeps a connection to CodeIsland at `control.sock`, in the
  same private folder as the remote hosts' sockets. The connection lasts as long
  as the window does.
- CodeIsland runs `RemoteInstaller` over that connection: each command it would
  send through `ssh` runs in a shell on the machine instead.
- Each machine gets a socket of its own, so the socket, not the payload, says
  which host a request is from.
- The relay writes a space every 2 seconds while a hook waits: after the hook
  half-closes, Node reports nothing when it dies until a write fails. The hook
  strips the spaces.
- On any failure the relay closes without a reply, so the agent asks in its own
  way. It never makes up an allow or a deny.
- With several windows on one machine, the newest takes the socket.
- A click on a session's card raises the window whose folder holds the session.

## Limits

- Events arrive only while a desktop VS Code window is connected to the machine.
- A window closed for more than 15 seconds removes that machine's sessions. They
  come back with their next event.
- `vscode.dev` in a browser cannot work: nothing runs on the Mac.
- Linux and macOS machines with `python3`.
- Do not add one machine both as an SSH host and as a tunnel host: they share
  the socket path on the machine.

## Security

- Tunnel support is off until turned on, and each machine is set up only after a
  yes in its window.
- `control.sock` is reachable only by the Mac's user.
- CodeIsland's install commands run on the machine, as they do over SSH.
- Anything that can call VS Code commands in that window can send events in that
  machine's name. It cannot name another host or this Mac.

## Develop

```bash
node --test vscode-extension/test/relay.test.js
swift test --filter VSCodeTunnelTests
./build.sh        # packs the extension into the app
```

Logs are in `~/.codeisland/tunnel.log`, on the Mac and on the machine.
