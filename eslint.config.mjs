// ESLint flat config: ESLint's own recommended rules plus correctness and
// security guards. No style policing of the tab-indented plain-JS codebase.
// Install with `npm ci --ignore-scripts` (no install scripts ever run).
import js from '@eslint/js';

const readonly = (names) => Object.fromEntries(names.trim().split(/\s+/).map((name) => [name, 'readonly']));

// Each environment lists only what it really has, so no-undef catches a
// Node global in shipped code or a page global in a CLI script.
const shared = readonly(`console setTimeout clearTimeout setInterval clearInterval URL Blob
	TextEncoder TextDecoder crypto fetch Request AbortController performance`);
const browser = {
	...shared,
	...readonly(`window document navigator location history chrome browser
		requestIdleCallback MutationObserver CustomEvent`)
};
const node = { ...shared, ...readonly('process Buffer CustomEvent') };

const NODE_FILES = ['test/**/*.mjs', 'companion/**/*.mjs', 'scripts/**/*.mjs', 'eslint.config.mjs'];

export default [
	{ ignores: ['src/vendor/**', 'dist/**'] },
	{ linterOptions: { reportUnusedDisableDirectives: 'error' } },
	js.configs.recommended,
	{
		rules: {
			'no-eval': 'error',
			'no-implied-eval': 'error',
			'no-new-func': 'error',
			'no-script-url': 'error',
			'no-use-before-define': ['error', { functions: false, classes: true, variables: true }],
			'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }],
			'no-constant-condition': ['error', { checkLoops: false }],
			'no-control-regex': 'off', // stripping control characters is deliberate
			'no-var': 'error',
			'no-self-compare': 'error',
			'no-throw-literal': 'error',
			'array-callback-return': 'error',
			eqeqeq: ['error', 'smart']
		}
	},
	{
		files: ['src/**/*.js', 'userscript/**/*.js'],
		languageOptions: { ecmaVersion: 2022, sourceType: 'script', globals: browser }
	},
	{
		// These also load in Node: tests and scripts require() them.
		files: ['src/shared/*.js', 'src/popup/details-text.js'],
		languageOptions: { globals: { module: 'readonly' } }
	},
	{
		files: ['src/background.js'],
		languageOptions: { globals: { importScripts: 'readonly' } }
	},
	{
		files: NODE_FILES,
		languageOptions: { ecmaVersion: 2022, sourceType: 'module', globals: node }
	}
];
