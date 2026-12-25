import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config/env.js';
import { parseDotEnv, loadDotEnv } from '../src/config/dotenv.js';

const fixturePath = fileURLToPath(new URL('./fixtures/sample.env', import.meta.url));

test('parseDotEnv handles comments, export prefix, quotes, and junk lines', () => {
  const parsed = parseDotEnv([
    '# comment',
    'A=1',
    'export B=two',
    'C="quoted value"',
    "D='single'",
    'E=',
    'F = spaced ',
    'garbage line',
    '9BAD=skip'
  ].join('\n'));

  assert.deepEqual(parsed, { A: '1', B: 'two', C: 'quoted value', D: 'single', E: '', F: 'spaced' });
});

test('a comment after a value is not part of the value', () => {
  const parsed = parseDotEnv([
    'A=false              # turns it off',
    'B=                   # secret; nothing set yet',
    'C=#only a comment',
    "D='it # stays'  # and this does not",
    'E="say" # "quoted" words in the comment',
    'F=https://club.example/#account',
    'G=pa#ss\t# tab before the comment',
    'H="no closing quote',
    'I="" # empty'
  ].join('\n'));
  assert.deepEqual(parsed, {
    A: 'false', B: '', C: '', D: 'it # stays', E: 'say', F: 'https://club.example/#account', G: 'pa#ss', H: '"no closing quote', I: ''
  });
});

// The documented way to change a setting is to uncomment its line and edit the
// value, with the explanation still behind it.
test('every line of .env.example can be uncommented, and then holds the default it shows', () => {
  const template = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
  const parsed = parseDotEnv(template.replace(/^#(?=[A-Z][A-Z0-9_]*=)/gm, ''));
  assert.ok(Object.keys(parsed).length > 80);
  for (const [name, value] of Object.entries(parsed)) assert.doesNotMatch(value, /[#\s]/, name);
  assert.deepEqual(loadConfig(parsed), loadConfig({}));

  const edited = template
    .replace('#BILLING_ENABLED=true', 'BILLING_ENABLED=false')
    .replace('#ALERTS_WEBHOOKS_ENABLED=false', 'ALERTS_WEBHOOKS_ENABLED=true')
    .replace(/^#(?=(APP_URL|ALERTS_FILE)=)/gm, '');
  const config = loadConfig(parseDotEnv(edited));
  assert.equal(config.billingEnabled, false);
  assert.equal(config.alertsWebhooksEnabled, true);
  assert.equal(config.appUrl, 'http://localhost:3000');
  assert.equal(config.alertsFile, null);
});

test('loadDotEnv applies file values without overriding existing environment', () => {
  const env = { AMADEUS_CLIENT_ID: 'from-real-env' };
  const applied = loadDotEnv({ path: fixturePath, env });

  // Existing env always wins.
  assert.equal(env.AMADEUS_CLIENT_ID, 'from-real-env');
  assert.equal(applied.AMADEUS_CLIENT_ID, undefined);

  // New keys are applied.
  assert.equal(env.TRAVELPAYOUTS_TOKEN, 'tok-x');
  assert.equal(env.QUOTED, 'hello world');
  assert.equal(env.SINGLE, 'single quoted');
  assert.equal(env.SPACED, 'padded value');
  assert.equal(env['1BADKEY'], undefined);
});

test('loadDotEnv treats a missing file as nothing to load', () => {
  const env = {};
  assert.deepEqual(loadDotEnv({ path: '/nonexistent/definitely-not-here.env', env }), {});
  assert.deepEqual(env, {});
});
