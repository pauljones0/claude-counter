// ESLint flat config. ESLint is the sole devDependency; install with
// `npm install --ignore-scripts` (no install scripts ever run).
// Rules are deliberately small: correctness + security guards, no
// style policing of the existing tab-indented plain-JS codebase.
export default [
	{
		ignores: ['src/vendor/**', 'dist/**', 'userscript/**']
	},
	{
		linterOptions: { reportUnusedDisableDirectives: 'error' }
	},
	{
		files: ['src/**/*.js', 'test/**/*.mjs', 'companion/**/*.mjs', 'scripts/**/*.mjs', 'eslint.config.mjs'],
		languageOptions: {
			ecmaVersion: 2022,
			sourceType: 'script',
			globals: {
				globalThis: 'readonly', window: 'readonly', document: 'readonly',
				navigator: 'readonly', location: 'readonly', history: 'readonly',
				chrome: 'readonly', browser: 'readonly', console: 'readonly',
				setTimeout: 'readonly', clearTimeout: 'readonly',
				setInterval: 'readonly', clearInterval: 'readonly',
				requestIdleCallback: 'readonly', MutationObserver: 'readonly',
				CustomEvent: 'readonly', URL: 'readonly', Blob: 'readonly',
				TextEncoder: 'readonly', TextDecoder: 'readonly',
				crypto: 'readonly', fetch: 'readonly', Request: 'readonly',
				AbortController: 'readonly', importScripts: 'readonly',
				module: 'readonly', process: 'readonly', performance: 'readonly',
				Buffer: 'readonly'
			}
		},
		rules: {
			'no-eval': 'error',
			'no-implied-eval': 'error',
			'no-new-func': 'error',
			'no-script-url': 'error',
			'no-undef': 'error',
			'no-use-before-define': ['error', { functions: false, classes: true, variables: true }],
			'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none' }],
			'no-dupe-keys': 'error',
			'no-unreachable': 'error',
			'no-constant-condition': ['error', { checkLoops: false }],
			'no-unsafe-optional-chaining': 'error',
			'no-var': 'error',
			'no-redeclare': 'error',
			'no-dupe-args': 'error',
			'no-dupe-else-if': 'error',
			'no-duplicate-case': 'error',
			'no-fallthrough': 'error',
			'no-const-assign': 'error',
			'no-self-assign': 'error',
			'no-self-compare': 'error',
			'no-unsafe-finally': 'error',
			'no-unsafe-negation': 'error',
			'no-async-promise-executor': 'error',
			'no-constant-binary-expression': 'error',
			'no-throw-literal': 'error',
			'array-callback-return': 'error',
			'use-isnan': 'error',
			'valid-typeof': 'error',
			eqeqeq: ['error', 'smart']
		}
	},
	{
		files: ['test/**/*.mjs', 'companion/**/*.mjs', 'scripts/**/*.mjs', 'eslint.config.mjs'],
		languageOptions: { sourceType: 'module' }
	}
];
