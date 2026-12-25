import js from '@eslint/js';
import globals from 'globals';

// Hands ESLint only the script of a page, padded so that line and column stay
// those of the page. (eslint-plugin-html does this too, on a parser with known
// vulnerabilities.) Fixes are not applied to pages.
const pageScripts = {
  preprocess(html) {
    let script = '';
    let end = 0;
    for (const match of html.matchAll(/(<script>)([\s\S]*?)<\/script>/g)) {
      const start = match.index + match[1].length;
      script += html.slice(end, start).replace(/[^\n]/g, ' ') + match[2];
      end = start + match[2].length;
    }
    return [script];
  },
  postprocess: ([messages]) => messages
};

// Bugs, not style: the recommended rules plus a few that catch real mistakes.
export default [
  { ignores: ['coverage/', 'data/'] },
  { linterOptions: { reportUnusedDisableDirectives: 'error' } },
  js.configs.recommended,
  // Storage can be blocked and an answer can lack a body; both are fine to ignore.
  { rules: { 'no-empty': ['error', { allowEmptyCatch: true }] } },
  {
    files: ['**/*.js'],
    ignores: ['public/**'],
    languageOptions: { globals: globals.node },
    rules: {
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'no-var': 'error',
      'prefer-const': 'error',
      'array-callback-return': 'error'
    }
  },
  // Callbacks handed to page.evaluate run in the page.
  { files: ['browser/**/*.js'], languageOptions: { globals: globals.browser } },
  { files: ['public/sw.js'], languageOptions: { sourceType: 'script', globals: globals.serviceworker } },
  // The scripts inside the pages, which a syntax check of .js files never saw.
  {
    files: ['public/**/*.html'],
    processor: pageScripts,
    languageOptions: { sourceType: 'script', globals: globals.browser }
  }
];
