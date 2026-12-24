// ESLint flat config. ESLint is the sole devDependency; install with
// `npm install --ignore-scripts` (no install scripts ever run).
// Rules are deliberately small: correctness + security guards, no
// style policing of the existing tab-indented plain-JS codebase.
export default [
	{
		ignores: ['src/vendor/**', 'dist/**', 'userscript/**']
	},
	{
		files: ['src/**/*.js', 'test/**/*.mjs', 'companion/**/*.mjs', 'eslint.config.mjs'],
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
				module: 'readonly', process: 'readonly'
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
			eqeqeq: ['error', 'smart']
		}
	},
	{
		files: ['test/**/*.mjs', 'companion/**/*.mjs', 'eslint.config.mjs'],
		languageOptions: { sourceType: 'module' }
	}
];
