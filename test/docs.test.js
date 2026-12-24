// The API specification, the README, and the settings files describe the code, so
// they are compared with it: a route or a setting that is added, renamed, or
// removed without them fails here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openSite } from '../browser/site.js';
import { loadConfig } from '../src/config/env.js';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const unique = (values) => [...new Set(values)].sort();

// { '/v1/orders': ['get', 'post'], ... } as docs/openapi.yaml has it.
function documented() {
  const paths = {};
  let path;
  for (const line of read('docs/openapi.yaml').split('\ncomponents:')[0].split('\n')) {
    const [, found] = line.match(/^ {2}(\/\S*):$/) ?? [];
    if (found) paths[path = found] = [];
    const [, method] = line.match(/^ {4}(get|post|put|patch|delete):$/) ?? [];
    if (method) paths[path].push(method.toUpperCase());
  }
  return paths;
}

test('the specification lists the methods that every route accepts, and only real routes', async (t) => {
  const site = await openSite();
  t.after(() => site.stop());
  for (const [path, methods] of Object.entries(documented())) {
    const url = site.base + path.replace('{id}', 'some-id');
    const refused = await fetch(url, { method: 'PUT' });
    assert.equal(refused.status, 405, path);
    assert.deepEqual(refused.headers.get('allow').split(', ').sort(), [...methods, 'OPTIONS'].sort(), path);
    const answer = await (await fetch(url, { method: methods[0] })).text();
    assert.doesNotMatch(answer, /Route not found/, path);
  }
});

test('every route the server knows or advertises is in the specification', async (t) => {
  const site = await openSite();
  t.after(() => site.stop());
  // The pages for people are not part of the API.
  const known = [...Object.keys(documented()), '/app', '/admin', '/privacy', '/terms'];
  const inCode = [...read('src/routes/router.js').matchAll(/'(\/v1\/[a-z0-9/-]*[a-z0-9])'/g)].map((match) => match[1]);
  const { availableRoutes } = (await (await fetch(`${site.base}/nowhere`)).json()).error.details;
  const { endpoints } = (await (await fetch(site.base)).json()).data;
  const advertised = Object.values(endpoints).map((example) => example.split('?')[0]);
  assert.ok(inCode.length > 25 && availableRoutes.length > 15 && advertised.length > 15);
  assert.deepEqual(unique([...inCode, ...availableRoutes, ...advertised]).filter((path) => !known.includes(path)), []);
});

// In YAML's one-line maps a comma starts the next key, which cuts the text short.
test('one-line descriptions with a comma are quoted', () => {
  const cut = read('docs/openapi.yaml').split('\n').filter((line) => /\{ (.*, )?description: [^'"][^}]*,(?! \w+: )/.test(line));
  assert.deepEqual(cut, []);
});

test('the examples of the service index are valid requests today', async (t) => {
  const site = await openSite();
  t.after(() => site.stop());
  const { endpoints } = (await (await fetch(site.base)).json()).data;
  assert.equal(endpoints.holidays.match(/year=(\d+)/)[1], endpoints.flights.match(/date=(\d+)/)[1], 'the year follows the clock');
  for (const name of ['flights', 'flightsCalendar', 'hotels', 'cars', 'priceHistory', 'holidays', 'concierge']) {
    const res = await fetch(site.base + endpoints[name]);
    assert.notEqual(res.status, 400, `${name}: ${endpoints[name]}`);
  }
});

test('the README lists the same operations as the specification', () => {
  const block = read('README.md').split('## API endpoints')[1].split('```')[1];
  const listed = [...block.matchAll(/^(GET|POST|DELETE)\s+(\/[^\s?]*)/gm)].map(([, method, path]) => `${method} ${path.replace('<id>', '{id}')}`);
  const specified = Object.entries(documented()).flatMap(([path, methods]) => methods.map((method) => `${method} ${path}`));
  assert.deepEqual(unique(listed), unique(specified));
});

const settingsSource = read('src/config/env.js');
const integers = new Map([...settingsSource.matchAll(/\['([A-Z_]+)', (\d+)\]/g)].map(([, name, fallback]) => [name, fallback]));
// OUTBOUND_USER_AGENT is read where it is used, in the HTTP client.
const settings = unique([...integers.keys(), ...[...settingsSource.matchAll(/\benv\.([A-Z_]+)|readFlag\(env, '([A-Z_]+)'/g)].map((match) => match[1] ?? match[2]), 'OUTBOUND_USER_AGENT']);

test('.env.example has every setting the server reads, no others, and the real defaults', () => {
  const example = [...read('.env.example').matchAll(/^#?([A-Z][A-Z0-9_]+)=(\S*)/gm)].map(([, name, value]) => [name, value]);
  assert.deepEqual(unique(example.map(([name]) => name)), settings);
  for (const [name, value] of example) {
    if (integers.has(name)) assert.equal(value, integers.get(name), name);
  }
});

const settingsNamedIn = (text) => unique([...text.matchAll(/`([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)(?:=[^`]*)?`/g)].map((match) => match[1])).filter((name) => settings.includes(name));

test('compose passes on the settings the launch guides name, and only ones the server reads', () => {
  const app = read('docker-compose.yml').split('\n  app:')[1].split('\n  postgres:')[0];
  const passed = [...app.split('environment:')[1].split('volumes:')[0].matchAll(/^ {6}([A-Z_]+):/gm)].map((match) => match[1]);
  assert.ok(passed.length > 20);
  assert.deepEqual(passed.filter((name) => !settings.includes(name)), []);
  // Setting one of these in .env, as the guides say, must reach the container.
  const table = read('docs/deployment.md').split('| Variable | Purpose |')[1].split('\n\n')[0];
  const named = unique([...settingsNamedIn(read('docs/going-live.md')), ...settingsNamedIn(table)]);
  assert.ok(named.includes('DEMO_AFFILIATE_ID') && named.includes('ORDER_RETENTION_DAYS'));
  assert.deepEqual(named.filter((name) => !passed.includes(name)), []);
});

test('a setting that compose passes on empty has its default', () => {
  const empty = Object.fromEntries(settings.map((name) => [name, '']));
  assert.deepEqual(loadConfig(empty), loadConfig({}));
});

test('the guides name only settings, scripts, and files that exist', () => {
  const scripts = Object.keys(JSON.parse(read('package.json')).scripts);
  // Settings of the database container, the compose file itself, the switch in
  // src/billing/index.js, and the database address that only the tests read.
  const elsewhere = ['POSTGRES_PASSWORD', 'APP_BIND', 'LIVE_CHARGES_READY', 'TEST_DATABASE_URL'];
  for (const guide of ['README.md', 'docs/deployment.md', 'docs/enterprise-readiness.md', 'docs/going-live.md', 'docs/compliance.md']) {
    const text = read(guide);
    for (const [, name] of text.matchAll(/`([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)(?:=[^`]*)?`/g)) {
      assert.ok(settings.includes(name) || elsewhere.includes(name), `${guide}: ${name}`);
    }
    for (const [, name] of text.matchAll(/npm run ([a-z:]+)/g)) assert.ok(scripts.includes(name), `${guide}: npm run ${name}`);
    for (const [, path] of text.matchAll(/`((?:src|docs|public|scripts|test|browser)\/[\w./-]+\.\w+)`/g)) read(path);
  }
});

test('the privacy notice names every cookie', () => {
  const cookies = [...read('src/routes/router.js').matchAll(/_COOKIE = '(\w+)'/g)].map((match) => match[1]);
  assert.equal(cookies.length, 2);
  for (const cookie of cookies) assert.ok(read('public/privacy.html').includes(`<code>${cookie}</code>`), cookie);
});
