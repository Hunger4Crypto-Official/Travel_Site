// Checks on the container files that need no Docker. CI also builds and runs the
// image for real (the "image" job).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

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
