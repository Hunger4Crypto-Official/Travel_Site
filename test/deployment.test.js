// Checks on the container files that need no Docker. CI also builds and runs the
// image for real (the "image" job).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountStore } from '../src/accounts/accountStore.js';
import { startServer } from './helpers/serverProcess.js';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

// Docker's rule, for the plain paths and simple globs this file uses: the last
// pattern that matches a path or one of its parents decides.
function inImage(path) {
  let included = true;
  for (const line of read('.dockerignore').split('\n').map((l) => l.trim())) {
    if (!line || line.startsWith('#')) continue;
    const negated = line.startsWith('!');
    const pattern = new RegExp(`^${line.slice(negated ? 1 : 0).replace(/[.]/g, '\\.').replace(/\*/g, '[^/]*')}(/|$)`);
    if (pattern.test(path)) included = negated;
  }
  return included;
}

test('every file server.js reads at startup is in the image', () => {
  const paths = [...read('server.js').matchAll(/'\.\/((?:docs|public)\/[^']+)'/g)].map((match) => match[1]);
  assert.ok(paths.includes('docs/openapi.yaml') && paths.length >= 5, 'the pattern still finds them');
  for (const path of [...paths, 'server.js', 'package-lock.json', 'src/data/migrations.js']) assert.equal(inImage(path), true, path);
});

test('secrets, local data, and tests stay out of the image', () => {
  for (const path of ['.env', '.git/config', 'data/accounts.jsonl', 'test/app.test.js', 'docs/deployment.md', 'node_modules/pg/package.json']) {
    assert.equal(inImage(path), false, path);
  }
});

test('compose is private by default and has no built-in secrets', () => {
  const compose = read('docker-compose.yml');
  assert.match(compose, /"\$\{APP_BIND:-127\.0\.0\.1\}:/);
  assert.match(compose, /TRUST_PROXY_HOPS: \$\{TRUST_PROXY_HOPS:-0\}/);
  for (const name of ['SESSION_SECRET', 'OFFER_SIGNING_SECRET', 'POSTGRES_PASSWORD']) {
    assert.match(compose, new RegExp(`\\$\\{${name}:\\?`));
    assert.doesNotMatch(compose, new RegExp(`\\$\\{${name}(:-[^}]*)?\\}`));
  }
});

test('the image build stops when its dependencies cannot be installed', () => {
  assert.match(read('Dockerfile'), /^RUN npm ci --omit=dev$/m);
});

test('the image, CI, and package.json agree on Node.js, and the image is pinned', () => {
  const [, major] = read('Dockerfile').match(/^FROM node:(\d+)\.\d+\.\d+-alpine@sha256:[0-9a-f]{64}$/m);
  const [, oldest] = JSON.parse(read('package.json')).engines.node.match(/^>=(\d+)$/);
  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, new RegExp(`node-version: \\[${oldest}, ${major}\\]`));
  for (const [, version] of ci.matchAll(/node-version: (\d+)/g)) assert.equal(version, major);
});

test('CI runs once per change, only reads the repository, and ignores no failure', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, /^on:\n {2}push:\n {4}branches: \[main\]\n {2}pull_request:\n/m);
  assert.match(ci, /^permissions:\n {2}contents: read\n\n/m);
  assert.doesNotMatch(ci, /\|\| true|continue-on-error/);
  assert.match(ci, /run: npm audit --omit=dev$/m);
});

test('the health check of the container still works once API keys protect /ready', async () => {
  const command = JSON.parse(read('docker-compose.yml').match(/test: (\["CMD", "node".*\])$/m)[1]);
  for (const env of [{}, { API_KEYS: 'first-example-key, second-example-key' }]) {
    const server = await startServer(env);
    try {
      const script = command[3].replace('http://127.0.0.1:3000', server.base);
      const [code] = await once(spawn(process.execPath, ['-e', script], { env }), 'exit');
      assert.equal(code, 0, JSON.stringify(env));
    } finally {
      await server.stop();
    }
  }
});

// The advice in section 8 rests on this: one process erases what another saved.
test('two processes on one store file lose records, which the runbook warns about', async () => {
  const filePath = join(mkdtempSync(join(tmpdir(), 'overlap-')), 'accounts.jsonl');
  const [old, next] = [new AccountStore({ filePath }), new AccountStore({ filePath })];
  next.create({ email: 'during@example.com', passwordHash: 'h' });
  old.create({ email: 'after@example.com', passwordHash: 'h' });
  assert.equal(new AccountStore({ filePath }).findByEmail('during@example.com'), null);
  const runbook = read('docs/deployment.md');
  assert.match(runbook, /stop the old process before you start the new one/);
  assert.match(runbook, /Do not roll back the first release that stores members in Postgres/);
  assert.match(runbook, /`DATABASE_URL` must be the direct address/);
});
