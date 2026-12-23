// Runs one of the island's install commands here, as ssh would on an SSH host.
'use strict';
const { spawn } = require('child_process');

const KEEP_BYTES = 256 * 1024; // the end of each stream, where the answer is

function runShell(command, timeoutSeconds = 30) {
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-s'], { detached: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout = (stdout + d).slice(-KEEP_BYTES); });
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-KEEP_BYTES); });
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    }, timeoutSeconds * 1000);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ stdout, stderr: error.message, code: -1 });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code: code === null ? -1 : code });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(`${command}\n`);
  });
}

module.exports = { runShell };
