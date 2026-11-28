#!/usr/bin/env node
// Runs the API and the web app together. Ctrl+C stops both.
import { spawn } from 'node:child_process';

const procs = [
  ['api', ['--filter', '@shashat/api', 'dev']],
  ['web', ['--filter', '@shashat/web', 'dev']],
].map(([name, args]) => {
  const p = spawn('pnpm', args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: process.platform === 'win32',
  });
  const tag = name === 'api' ? '\x1b[36m[api]\x1b[0m ' : '\x1b[35m[web]\x1b[0m ';
  const out = (s) => (d) => s.write(d.toString().replace(/^(?=.)/gm, tag));
  p.stdout.on('data', out(process.stdout));
  p.stderr.on('data', out(process.stderr));
  p.on('exit', (code) => {
    console.log(`${tag}stopped (${code})`);
    procs.forEach((q) => q.kill());
    process.exitCode = code ?? 0;
  });
  return p;
});

process.on('SIGINT', () => procs.forEach((p) => p.kill('SIGINT')));
