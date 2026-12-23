// Loads the script inside public/app.html into a sandbox with just enough of a
// DOM to build elements and read back the text a member would see. It does not
// lay out or parse HTML: use a browser for anything visual.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

class FakeNode {
  constructor(html = '') {
    this.html = html;
    this.children = [];
    this.style = {};
    this.classList = { toggle() {}, add() {}, remove() {} };
  }

  set innerHTML(html) { this.html = html; this.children = []; }
  get innerHTML() { return this.html; }
  set textContent(text) { this.innerHTML = text; }
  appendChild(node) { this.children.push(node); return node; }
  remove() { this.removed = true; }

  get text() {
    return [this.html.replace(/<[^>]*>/g, ' '), ...this.children.map((child) => child.text)].join(' ').replace(/\s+/g, ' ').trim();
  }

  find(pattern) {
    if (pattern.test(this.html)) return this;
    for (const child of this.children) {
      const match = child.find(pattern);
      if (match) return match;
    }
    return null;
  }
}

// Fixes the clock the app sees.
export function freezeClock(run, isoTime) {
  run(`{ const Real = Date, at = Real.parse('${isoTime}');
    globalThis.Date = class extends Real { constructor(...args) { super(...(args.length ? args : [at])); } static now() { return at; } }; }`);
}

// `fields` holds the values document.getElementById(id).value should report;
// `fetch` receives every request the app makes.
// `search` is the query string of the page address; `visited` lists the addresses
// the app sent the browser to. Timers do not run unless `runTimers` is set.
export function loadApp({ fetch, fields = {}, search = '', runTimers = false }) {
  const visited = [];
  const html = readFileSync(new URL('../../public/app.html', import.meta.url), 'utf8');
  const source = html.slice(html.lastIndexOf('<script>') + '<script>'.length, html.lastIndexOf('</script>')).replace(/\nboot\(\);\s*$/, '\n');
  const body = new FakeNode();
  const byId = new Map();
  const context = vm.createContext({
    document: {
      body,
      createElement: () => ({
        set innerHTML(value) { this.content = { firstChild: new FakeNode(value) }; }
      }),
      getElementById(id) {
        if (!byId.has(id)) byId.set(id, Object.assign(new FakeNode(), { value: fields[id] ?? '' }));
        return byId.get(id);
      },
      querySelector: () => null
    },
    window: { scrollTo() {} },
    navigator: {},
    localStorage: { getItem: () => null, setItem() {} },
    crypto: globalThis.crypto,
    setTimeout: runTimers ? (fn) => setImmediate(fn) : () => 0,
    URLSearchParams,
    location: { search, pathname: '/app', assign: (url) => visited.push(url) },
    history: { replaceState: (state, title, url) => { context.location.search = url.includes('?') ? url.slice(url.indexOf('?')) : ''; } },
    fetch
  });
  vm.runInContext(source, context);
  return { app: context, body, visited, node: () => new FakeNode(), run: (code) => vm.runInContext(code, context), setField: (id, value) => { context.document.getElementById(id).value = value; } };
}

export const jsonResponse = (status, payload) => ({ ok: status < 400, status, json: async () => payload });
