// Gives each relayed request to the machine's own socket on the Mac, which is
// what names the machine to CodeIsland. No VS Code here.
'use strict';
const net = require('net');

function createForwarder({ socketPath }) {
  const pending = new Map();

  function send(id, text) {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ path: socketPath, allowHalfOpen: true });
      const chunks = [];
      pending.set(id, socket);
      socket.once('connect', () => socket.end(text)); // half-close: request done
      socket.on('data', (chunk) => chunks.push(chunk));
      socket.once('end', () => { resolve(Buffer.concat(chunks).toString('utf8')); socket.destroy(); });
      socket.once('error', reject);
      socket.once('close', () => { pending.delete(id); resolve(''); });
    });
  }

  // Closing the connection is how the island learns the hook is gone.
  function cancel(id) {
    const socket = pending.get(id);
    if (socket) socket.destroy();
    return !!socket;
  }

  function dispose() {
    for (const socket of pending.values()) socket.destroy();
  }

  return { send, cancel, dispose, socketPath, pendingCount: () => pending.size };
}

module.exports = { createForwarder };
