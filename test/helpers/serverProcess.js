// Runs the real server.js in its own process, with outside services turned off.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';

export const productionEnv = {
  NODE_ENV: 'production',
  SESSION_SECRET: 'server-process-session-secret',
  OFFER_SIGNING_SECRET: 'server-process-offer-secret'
};

// Lets `npm run coverage` count what these processes run.
const coverage = process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } : {};

export async function startServer(env = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('../..', import.meta.url),
    env: {
      PATH: process.env.PATH, ...coverage, PORT: String(port), ALLOWED_ORIGINS: 'http://localhost:3000',
      OPENSKY_ENABLED: 'false', ADSB_ENABLED: 'false', CONCIERGE_ENABLED: 'false', HOLIDAYS_ENABLED: 'false', ...env
    }
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const exited = once(child, 'exit').then(([code]) => code);
  const base = `http://127.0.0.1:${port}`;
  const server = {
    base,
    exited,
    output: () => output,
    async stop() {
      child.kill('SIGTERM');
      return exited;
    }
  };
  // Resolves once it answers, or once it has exited (see `exited`).
  let done = false;
  exited.then(() => { done = true; });
  while (!done) {
    if (await fetch(`${base}/health`).then((res) => res.ok, () => false)) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return server;
}

async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  return port;
}
