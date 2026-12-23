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
    this.attributes = {};
    this.classList = { toggle() {}, add() {}, remove() {} };
  }

  set innerHTML(html) { this.html = html; this.children = []; }
  get innerHTML() { return this.html; }
  set textContent(text) { this.innerHTML = String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;'); }
  appendChild(node) { this.children.push(node); node.parent = this; return node; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this); }
  setAttribute(name, value) { this.attributes[name] = value; }
  removeAttribute(name) { delete this.attributes[name]; }
  focus() {}
  showModal() {}
  close() { this.onclose?.(); }

  get text() {
    return [this.html.replace(/<[^>]*>/g, ' '), ...this.children.map((child) => child.text)].join(' ').replace(/\s+/g, ' ').trim();
  }

  // The innermost element whose own markup matches, searching depth first.
  find(pattern) {
    for (const child of this.children) {
      const match = child.find(pattern);
      if (match) return match;
    }
    return pattern.test(this.html) ? this : null;
  }

  // Sends the first form inside, the way a click on its button would.
  submit() { return this.find(/^<form/).onsubmit({ preventDefault() {} }); }
}

// Fixes the clock the app sees.
export function freezeClock(run, isoTime) {
  run(`{ const Real = Date, at = Real.parse('${isoTime}');
    globalThis.Date = class extends Real { constructor(...args) { super(...(args.length ? args : [at])); } static now() { return at; } }; }`);
}

// `fields` holds the values document.getElementById(id).value should report;
// `fetch` receives every request the app makes.
// `search` and `hash` belong to the page address; `visited` lists the addresses
// the app sent the browser to. `stored` is what localStorage holds. Timers do not
// run unless `runTimers` is set.
export function loadApp({ fetch, fields = {}, search = '', hash = '', runTimers = false, stored = {} }) {
  const visited = [];
  const listeners = {};
  const location = {
    search, pathname: '/app', current: hash,
    assign: (url) => visited.push(url),
    get hash() { return this.current; },
    set hash(value) { this.current = `#${value.replace(/^#/, '')}`; listeners.hashchange?.(); }
  };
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
      querySelector: () => null,
      querySelectorAll: () => body.children.filter((child) => /^<dialog/.test(child.html))
    },
    window: { scrollTo() {}, addEventListener: (type, listener) => { listeners[type] = listener; } },
    navigator: {},
    localStorage: { getItem: (key) => stored[key] ?? null, setItem: (key, value) => { stored[key] = value; }, removeItem: (key) => { delete stored[key]; } },
    crypto: globalThis.crypto,
    setTimeout: runTimers ? (fn) => setImmediate(fn) : () => 0,
    clearTimeout() {},
    URL,
    URLSearchParams,
    location,
    history: {
      replaceState(state, title, url) {
        const [rest, fragment] = url.split('#');
        if (rest) location.search = rest.includes('?') ? rest.slice(rest.indexOf('?')) : '';
        location.current = fragment === undefined ? '' : `#${fragment}`;
      }
    },
    fetch
  });
  vm.runInContext(source, context);
  // The message shown last, outside any sheet.
  const toast = () => byId.get('toast')?.text ?? '';
  return { app: context, body, visited, stored, toast, node: () => new FakeNode(), run: (code) => vm.runInContext(code, context), setField: (id, value) => { context.document.getElementById(id).value = value; } };
}

export const jsonResponse = (status, payload) => ({ ok: status < 400, status, json: async () => payload });
