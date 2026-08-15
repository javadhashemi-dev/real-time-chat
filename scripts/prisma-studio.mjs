#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';

function lanIPv4() {
  const ips = [];
  for (const addrs of Object.values(networkInterfaces())) {
    for (const addr of addrs ?? []) {
      if (addr.family === 'IPv4' && !addr.internal) {
        ips.push(addr.address);
      }
    }
  }
  return ips;
}

function isWsl() {
  try {
    return /microsoft|wsl/i.test(readFileSync('/proc/version', 'utf8'));
  } catch {
    return false;
  }
}

const portIdx = process.argv.indexOf('--port');
const port = portIdx >= 0 ? Number(process.argv[portIdx + 1]) : 5555;

const args = ['exec', 'prisma', 'studio', '--browser', 'none', '--port', String(port)];
const child = spawn('pnpm', args, { stdio: 'inherit', env: process.env });

console.log('[studio] starting Prisma Studio…');
console.log(`[studio] inside WSL:      http://localhost:${port}`);
if (isWsl()) {
  for (const ip of lanIPv4()) {
    console.log(`[studio] Windows browser:  http://${ip}:${port}`);
  }
} else {
  console.log(`[studio] open:              http://localhost:${port}`);
}

child.on('error', (err) => {
  console.error('[studio] failed to start:', err);
  process.exit(1);
});
child.on('exit', (code) => process.exit(code ?? 0));
