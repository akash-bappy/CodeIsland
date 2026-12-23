// The real remote hook → relay → forwarder → a stand-in island, without VS Code.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createRelay } = require('../remote/relay');
const hooks = require('../remote/spike-hooks');
const { createForwarder } = require('../local/forward');
const { createLink } = require('../local/link');
const { machineName, isOlder } = require('../local/machine');
const { runShell } = require('../remote/shell');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-'));
const hook = path.join(__dirname, '../../Sources/CodeIsland/Resources/codeisland-remote-hook.py');
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const ALLOW = '{"hookSpecificOutput":{"decision":{"behavior":"allow"}}}';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await sleep(50);
  }
  assert.fail(`timed out: ${what}`);
}

// answerAfter: ms before the stand-in island answers a waiting hook.
async function island(t, name, answerAfter) {
  const socketPath = path.join(root, `${name}.sock`);
  const seen = { requests: [], gone: 0 };
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    let text = '';
    let answered = false;
    socket.on('data', (d) => { text += d; });
    socket.on('error', () => {});
    socket.on('close', () => { if (!answered) seen.gone++; });
    socket.on('end', () => {
      const payload = JSON.parse(text);
      seen.requests.push(payload);
      const answer = () => { answered = true; socket.end(payload._edge.waits ? ALLOW : '{}'); };
      if (!payload._edge.waits) answer();
      else if (answerAfter !== null) setTimeout(answer, answerAfter);
      // Held: notice the peer leaving, as the island's kqueue watch does.
      else {
        const poll = setInterval(() => socket.write(' '), 20);
        socket.on('close', () => clearInterval(poll));
      }
    });
  });
  await new Promise((r) => server.listen(socketPath, r));
  t.after(() => server.close());
  return { socketPath, seen };
}

async function relayTo(t, name, islandPath) {
  const forwarder = createForwarder({ socketPath: islandPath });
  const relay = createRelay({
    socketPath: path.join(root, name, 'island.sock'),
    keepaliveMs: 50,
    forward: (id, text) => forwarder.send(id, text),
    cancel: (id) => forwarder.cancel(id),
  });
  await relay.start();
  t.after(() => { relay.dispose(); forwarder.dispose(); });
  return { relay, forwarder };
}

function runHook(socketPath, input) {
  const child = spawn('python3', ['-I', hook], {
    env: { ...process.env, CODEISLAND_SOURCE: 'claude', CODEISLAND_SOCKET_PATH: socketPath },
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const done = new Promise((r) => child.on('close', () => r(out)));
  child.stdin.end(JSON.stringify(input));
  return { child, done };
}

const approval = { hook_event_name: 'PermissionRequest', session_id: 's1', tool_name: 'Bash' };
const toolStep = { hook_event_name: 'PreToolUse', session_id: 's1', tool_name: 'Bash' };

test('an answer reaches the hook exactly, keepalive spaces stripped', async (t) => {
  const { socketPath, seen } = await island(t, 'a', 400);
  const { relay } = await relayTo(t, 'ra', socketPath);
  assert.strictEqual(await runHook(relay.socketPath, approval).done, `${ALLOW}\n`);
  assert.strictEqual(seen.requests[0].tool_name, 'Bash');
});

test('an event nobody waits on is delivered and prints nothing', async (t) => {
  const { socketPath, seen } = await island(t, 'b', 0);
  const { relay } = await relayTo(t, 'rb', socketPath);
  assert.strictEqual(await runHook(relay.socketPath, toolStep).done, '');
  await until(() => seen.requests.length === 1, 'delivery');
});

test('a killed hook closes its request at the island', async (t) => {
  const { socketPath, seen } = await island(t, 'c', null);
  const { relay, forwarder } = await relayTo(t, 'rc', socketPath);
  const { child } = runHook(relay.socketPath, approval);
  await until(() => seen.requests.length === 1, 'request');
  assert.strictEqual(seen.gone, 0);
  child.kill('SIGKILL');
  await until(() => seen.gone === 1, 'island noticing');
  assert.strictEqual(forwarder.pendingCount(), 0);
});

test('with no island the hook gets no answer of any kind', async (t) => {
  const { relay } = await relayTo(t, 'rd', path.join(root, 'absent.sock'));
  assert.strictEqual(await runHook(relay.socketPath, approval).done, '');
});

test('a newer window takes over from one that still answers', async (t) => {
  const { socketPath } = await island(t, 'e', 0);
  // The stale one: listening, but its way to the Mac is gone.
  const stale = createRelay({
    socketPath: path.join(root, 're', 'island.sock'), standbyMs: 50,
    forward: async () => { throw new Error('Channel has been closed'); }, cancel: () => {},
  });
  t.after(() => stale.dispose());
  await stale.start();
  const newer = await relayTo(t, 're', socketPath);
  await sleep(150); // the stale one must not take it back
  assert.strictEqual(await runHook(newer.relay.socketPath, approval).done, `${ALLOW}\n`);
});

test('a window still running takes the socket back when the newer one closes', async (t) => {
  const older = createRelay({
    socketPath: path.join(root, 'rf', 'island.sock'), standbyMs: 50,
    forward: async () => ALLOW, cancel: () => {},
  });
  t.after(() => older.dispose());
  await older.start();
  const newer = createRelay({
    socketPath: older.socketPath, forward: async () => '', cancel: () => {},
  });
  await newer.start();
  newer.dispose();
  await until(() => fs.existsSync(older.socketPath), 'takeover');
  assert.strictEqual(await runHook(older.socketPath, approval).done, `${ALLOW}\n`);
});

test('a plugin that says nothing about waiting still gets its answer', async (t) => {
  const relay = createRelay({
    socketPath: path.join(root, 'rg', 'island.sock'), keepaliveMs: 20,
    forward: async () => { await sleep(80); return '{"ok":true}'; }, cancel: () => {},
  });
  await relay.start();
  t.after(() => relay.dispose());
  const reply = await new Promise((resolve) => {
    const socket = net.createConnection({ path: relay.socketPath, allowHalfOpen: true });
    let text = '';
    socket.on('data', (d) => { text += d; });
    socket.on('end', () => resolve(text));
    socket.end('{"hook_event_name":"PermissionRequest"}');
  });
  assert.deepStrictEqual(JSON.parse(reply), { ok: true });
});

test('install commands run in a shell, and are stopped in time', async () => {
  assert.deepStrictEqual(await runShell("cat <<'X'\nhi\nX\nexit 3", 5), { stdout: 'hi\n', stderr: '', code: 3 });
  const started = Date.now();
  assert.strictEqual((await runShell('sleep 20', 0.2)).code, -1);
  assert.ok(Date.now() - started < 5000);
});

test('the link sends lines, reads them, and comes back', async (t) => {
  const socketPath = path.join(root, 'control.sock');
  const lines = [];
  let peer = null;
  const server = net.createServer((socket) => {
    peer = socket;
    socket.on('data', (d) => { lines.push(String(d)); socket.write('{"op":"known","known":true}\n'); });
  });
  await new Promise((r) => server.listen(socketPath, r));
  t.after(() => server.close());
  const got = [];
  let closed = 0;
  const link = createLink({
    socketPath, retryMs: 20,
    handlers: {
      connected: (send) => send({ op: 'query' }),
      message: (message) => got.push(message.op),
      closed: () => { closed++; },
    },
  });
  t.after(() => link.dispose());
  await until(() => got.length === 1, 'reply');
  assert.strictEqual(lines[0], '{"op":"query"}\n');
  peer.destroy();
  await until(() => got.length === 2, 'reconnect');
  assert.strictEqual(closed, 1);
});

test('machine names and versions', () => {
  assert.strictEqual(machineName('tunnel+lab-box'), 'lab-box');
  assert.strictEqual(machineName('dev-container+7b22@tunnel+lab-box'), 'lab-box (container)');
  assert.ok(isOlder(true, '0.1.0'));
  assert.ok(isOlder('0.1.0', '0.1.10'));
  assert.ok(!isOlder('0.2.0', '0.1.0'));
});

test('the prototype hooks can be removed, keeping the rest', () => {
  const home = path.join(root, 'home');
  const settings = path.join(home, '.claude', 'settings.json');
  const before = { model: 'x', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } };
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, JSON.stringify(before));
  hooks.install(hook, { home });
  hooks.uninstall({ home });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(settings)), before);
});
