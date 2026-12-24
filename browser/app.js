// The member app in a real browser: what a fake DOM cannot show, such as focus,
// history, the service worker, and what a screen reader is told.
// Run with `npm run test:browser`; it needs `npx playwright install chromium` once.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { isoAhead, openSite, partnerProvider } from './site.js';

let browser;
before(async () => { browser = await chromium.launch(); });
after(() => browser.close());

// A phone with its own cookies and storage, looking at a site of its own.
async function visit(t, options = {}, path = '/app') {
  const site = await openSite(options);
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  t.after(async () => { await context.close(); await site.stop(); });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const crashes = [];
  page.on('pageerror', (err) => crashes.push(err.message));
  t.after(() => assert.deepEqual(crashes, []));
  await page.goto(site.base + path);
  await page.getByRole('heading', { level: 1 }).waitFor();
  return { site, page, button: (name) => page.getByRole('button', { name, exact: true }), link: (name) => page.getByRole('link', { name, exact: true }) };
}

async function join(page, { password = 'correct-horse' } = {}) {
  await page.goto(`${page.url().split('#')[0]}#account?mode=join`);
  await page.getByLabel('Email').fill('ada@example.com');
  await page.getByLabel('New password').fill(password);
  await page.getByRole('button', { name: 'Create my account' }).click();
  await page.getByRole('heading', { name: 'Your membership' }).waitFor();
}

const focused = (page) => page.evaluate(() => document.activeElement?.textContent);

test('Back moves between views, and every view has an address', async (t) => {
  const { page, link } = await visit(t);
  await link('Trips').click();
  await page.getByRole('heading', { name: 'My trips' }).waitFor();
  assert.equal(await focused(page), 'My trips', 'focus follows the view');
  assert.equal(await link('Trips').getAttribute('aria-current'), 'page');
  assert.match(await page.title(), /^My trips/);
  await link('Concierge').click();
  await page.goBack();
  assert.equal(new URL(page.url()).hash, '#trips');
  await page.goBack();
  await page.getByRole('heading', { name: 'Find the honest lowest price' }).waitFor();
});

test('every input has a name, sheets are dialogs that Escape closes, and focus comes back', async (t) => {
  const { page, button } = await visit(t);
  await join(page);
  await page.goto(`${page.url().split('#')[0]}#search`);
  await button('Search flights').press('Enter');
  await button('Try a demo booking').first().waitFor();
  assert.match(await page.getByRole('status').first().textContent(), /3 offers for LAX to JFK/);

  const opener = button('Try a demo booking').first();
  await opener.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Try a demo booking' });
  await dialog.waitFor();
  assert.equal(await focused(page), 'Try a demo booking', 'the title is read first');
  const unnamed = await page.locator('input, select').evaluateAll((all) => all.filter((input) => !input.labels?.length).map((input) => input.id));
  assert.deepEqual(unnamed, []);
  await page.keyboard.press('Escape');
  assert.equal(await dialog.count(), 0);
  assert.ok(await opener.evaluate((node) => node === document.activeElement));

  // Errors are announced next to the button, inside the sheet.
  await page.getByRole('link', { name: 'Account' }).click();
  await button('Delete my account').click();
  await page.getByLabel('Your password').fill('wrong-password');
  await page.getByLabel('Your password').press('Enter');
  await page.getByRole('dialog').getByRole('alert').getByText('That is not your password').waitFor();
});

test('sign-in works from the keyboard and tells password managers what is what', async (t) => {
  const { page, link, button } = await visit(t, {}, '/app#account');
  assert.equal(await page.getByLabel('Password').getAttribute('autocomplete'), 'current-password');
  assert.equal(await page.getByLabel('Email').getAttribute('autocomplete'), 'username');
  await link('Create a free account').click();
  assert.equal(await page.getByLabel('New password').getAttribute('autocomplete'), 'new-password');
  await page.getByLabel('Email').fill('ada@example.com');
  await page.getByLabel('New password').fill('correct-horse');
  await page.keyboard.press('Enter');
  await button('Sign out').click();
  await page.getByRole('heading', { name: 'Find the honest lowest price' }).waitFor();
  await page.goto(`${page.url().split('#')[0]}#account`);
  await page.getByLabel('Email').fill('ada@example.com');
  await page.getByLabel('Password').fill('wrong-password');
  await page.keyboard.press('Enter');
  await page.getByRole('alert').getByText('Invalid email or password').waitFor();
});

test('a family round trip is searched, named, booked as a demo, and briefed', async (t) => {
  const { site, page, button } = await visit(t);
  await join(page);
  await page.goto(`${page.url().split('#')[0]}#search`);
  await page.getByLabel('Depart').fill(isoAhead(5));
  await page.getByLabel('Return').fill(isoAhead(9));
  await page.getByLabel('Adults').selectOption('2');
  await page.getByLabel('Children').selectOption('1');
  await button('Search flights').click();
  await button('Try a demo booking').first().click();
  assert.equal(await page.getByLabel('Given names').first().inputValue(), '', 'no guess from the email address');
  for (let i = 0; i < 3; i += 1) {
    await page.getByLabel('Given names').nth(i).fill(`Given${i}`);
    await page.getByLabel('Family name').nth(i).fill('Lovelace');
  }
  await button('Place demo booking').click();
  await page.getByRole('dialog', { name: 'Demo finished. You are not booked.' }).waitFor();
  await button('View my trips').click();
  await page.getByRole('link', { name: 'Trip briefing' }).waitFor();
  const [order] = [...site.storage.orders.byId.values()];
  assert.deepEqual(order.passengers.map(({ givenName }) => givenName), ['Given0', 'Given1', 'Given2']);
  assert.deepEqual(order.trip, { destination: 'New York', start: isoAhead(5), end: isoAhead(9) });

  // It starts soon, so the briefing was saved without being asked for.
  await page.waitForFunction(() => localStorage.getItem('tc.briefings'));
  await page.getByRole('link', { name: 'Trip briefing' }).click();
  await page.getByText('Public holidays during your stay').waitFor();
  const text = await page.locator('main').textContent();
  for (const shown of ['Town Day', '70% rain', '22 km/h wind', 'your stay', 'Open: Tu-Su 10:00-18:00']) assert.ok(text.includes(shown), shown);
  assert.equal(await page.getByRole('link', { name: 'Website of City Museum' }).getAttribute('href'), 'https://museum.example');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing is wider than the phone');
});

test('the provider site is the way to book, with the commission disclosed and the click counted', async (t) => {
  const { site, page, button } = await visit(t, { providers: [partnerProvider()] });
  await page.context().route('https://www.aviasales.com/**', (route) => route.fulfill({ body: 'partner page' }));
  await button('Search flights').click();
  const book = page.getByRole('link', { name: /^Book on aviasales\.com/ });
  assert.equal(await book.getAttribute('rel'), 'noopener sponsored');
  const text = await page.locator('main').textContent();
  assert.match(text, /estimate, taxes and fees may be added/);
  assert.match(text, /We may earn a commission/);
  assert.match(text, /Some prices are estimates/);
  assert.doesNotMatch(await page.locator('.price').textContent(), /all-in/);
  assert.equal(await page.locator('.badge.best').count(), 0, 'estimates have no lowest price');
  const [popup] = await Promise.all([page.waitForEvent('popup'), book.click()]);
  assert.match(popup.url(), /^https:\/\/www\.aviasales\.com\/search\/X1\?t=1&marker=7/);
  for (let i = 0; i < 100 && !site.engine.metricsSnapshot().counters['offer.click{provider=travelpayouts,type=flights}']; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(site.engine.metricsSnapshot().counters['offer.click{provider=travelpayouts,type=flights}'], 1);
});

test('an outage is called an outage, and cars offer no booking that could only fail', async (t) => {
  const down = await visit(t, { providers: [partnerProvider({ fail: true })] });
  await down.button('Search flights').click();
  await down.page.getByText('No answer from: Aviasales (not available)').waitFor();
  assert.match(await down.page.locator('main').textContent(), /temporarily unavailable/);

  const cars = await visit(t);
  await cars.button('Cars').click();
  await cars.button('Search cars').click();
  await cars.page.getByText('This is a sample, so there is nothing to book.').first().waitFor();
  assert.equal(await cars.page.getByRole('button', { name: /book/i }).count(), 0);
});

// The limit is for a service worker that never becomes ready.
test('without a connection the app opens and shows the saved briefing with its date', { timeout: 30000 }, async (t) => {
  const { site, page } = await visit(t, {}, '/app#concierge?city=Lisbon');
  await page.getByText('Open: Tu-Su').waitFor();
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForFunction(() => navigator.serviceWorker.controller);
  await site.stop();

  await page.goto('about:blank');
  await page.goto(`${site.base}/app#concierge?city=Lisbon`);
  await page.getByText('Open: Tu-Su').waitFor();
  assert.match(await page.locator('main').textContent(), /You are offline\. This is the copy saved on .*saved \w+/);
  await page.goto(`${site.base}/privacy`);
  await page.getByRole('heading', { name: 'Privacy notice' }).waitFor();
  await page.goto(`${site.base}/app#trips`);
  await page.getByText('These briefings are saved on this device:').waitFor();
  await page.getByRole('link', { name: 'Lisbon' }).waitFor();
});

test('a traveler can pick the right Springfield, and the choice is kept', async (t) => {
  const { page, button } = await visit(t, {}, '/app#concierge?city=Springfield');
  await page.getByText('Missouri · United States').waitFor();
  await page.getByLabel('Another place with this name?').selectOption('Springfield, Illinois, United States');
  await button('Use this place').click();
  await page.getByText('Illinois · United States').waitFor();
  assert.match(page.url(), /place=2/);
  await button('Eat').click();
  await page.getByText('Illinois · United States').waitFor();
  assert.equal(await focused(page), 'Eat');
});

test('a forgotten password is reset through the emailed link', async (t) => {
  const { site, page, button, link } = await visit(t);
  await join(page);
  await button('Sign out').click();
  await page.getByRole('heading', { name: 'Find the honest lowest price' }).waitFor();
  await page.goto(`${page.url().split('#')[0]}#account`);
  await link('Forgot your password?').click();
  await page.getByRole('heading', { name: 'Reset your password' }).waitFor(); // the sign-in view also has an email field
  await page.getByLabel('Email').fill('ada@example.com');
  await button('Email me a link').click();
  await page.getByText('a link is on its way').waitFor();
  await page.goto(site.sent[0].text.match(/https?:\S+/)[0]);
  await page.getByLabel('New password').fill('new-password');
  await button('Save and sign in').click();
  await page.getByRole('heading', { name: 'Your membership' }).waitFor();
  assert.doesNotMatch(page.url(), /token/);
});

test('the emailed reset link works in a browser that is signed in', async (t) => {
  const { site, page, button, link } = await visit(t);
  await join(page);
  const app = page.url().split('#')[0];
  // Asked for on another device.
  const ask = async () => {
    const answer = await fetch(`${site.base}/v1/auth/reset-request`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'ada@example.com' }) });
    assert.equal(answer.status, 202);
    return site.sent.at(-1).text.match(/https?:\S+/)[0];
  };
  const first = await ask();
  await page.goto(first);
  await page.getByRole('heading', { name: 'Choose a new password' }).waitFor();
  await page.getByLabel('New password').fill('new-password');
  await button('Save and sign in').click();
  await page.getByRole('heading', { name: 'Your membership' }).waitFor();
  assert.doesNotMatch(page.url(), /token/);
  const login = (password) => fetch(`${site.base}/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'ada@example.com', password }) }).then((res) => res.status);
  assert.deepEqual([await login('correct-horse'), await login('new-password')], [401, 200]);

  // A used link says so, and a new one can be asked for without signing out.
  await page.goto(first);
  await page.getByLabel('New password').fill('other-password');
  await button('Save and sign in').click();
  await page.getByText('expired or was already used').waitFor();
  await link('Ask for a new link').click();
  await page.getByRole('heading', { name: 'Reset your password' }).waitFor();
  await link('Back to your account').click();
  await page.getByRole('heading', { name: 'Your membership' }).waitFor();
  assert.equal(page.url(), `${app}#account`);
});

test('a member can download their data and delete the account, which clears the device too', async (t) => {
  const { site, page, button, link } = await visit(t);
  await join(page);
  await page.goto(`${page.url().split('#')[0]}#concierge?city=Lisbon`);
  await page.getByText('Open: Tu-Su').waitFor();
  await page.goto(`${page.url().split('#')[0]}#account`);
  const [download] = await Promise.all([page.waitForEvent('download'), link('Download my data').click()]);
  assert.equal(download.suggestedFilename(), 'travel-club-data.json');
  await button('Delete my account').click();
  await page.getByLabel('Your password').fill('correct-horse');
  await page.keyboard.press('Enter');
  await page.getByText('Your account and your data were deleted.').waitFor();
  assert.equal(site.storage.accounts.count(), 0);
  assert.equal(await page.evaluate(() => localStorage.getItem('tc.briefings')), null);
});
