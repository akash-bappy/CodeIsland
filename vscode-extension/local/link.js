// The connection to CodeIsland that lives as long as this window: it says
// which machine the window is on, and carries the island's install commands.
// No VS Code here, so the tests can drive it.
'use strict';
const net = require('net');

/**
 * handlers: connected(send), message(object, send), closed().
 * Reconnects every `retryMs` until disposed, so CodeIsland can start later.
 */
function createLink({ socketPath, handlers, retryMs = 10000 }) {
  let socket = null;
  let timer = null;
  let disposed = false;

  const send = (object) => {
    if (socket && !socket.destroyed) socket.write(`${JSON.stringify(object)}\n`);
  };

  function connect() {
    if (disposed) return;
    let buffer = '';
    let up = false;
    socket = net.createConnection(socketPath);
    socket.setEncoding('utf8');
    socket.once('connect', () => { up = true; handlers.connected(send); });
    socket.on('data', (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        try {
          handlers.message(JSON.parse(line), send);
        } catch { /* not the island's */ }
      }
    });
    socket.on('error', () => {}); // followed by 'close'
    socket.once('close', () => {
      if (up) handlers.closed();
      if (!disposed) timer = setTimeout(connect, retryMs);
    });
  }

  function dispose() {
    disposed = true;
    clearTimeout(timer);
    socket?.destroy();
  }

  connect();
  return { send, dispose };
}

module.exports = { createLink };
