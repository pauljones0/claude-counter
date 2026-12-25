/** Minimal DOM that counts writes, for ui.js in perf tests and profile.mjs. */
import vm from 'node:vm';
import { runSource } from './vm-app.mjs';

/** Load content scripts into a context; returns ClaudeCounter. */
export const load = (context, ...files) => {
	for (const f of files) {
		runSource(`src/content/${f}`, context);
	}
	return context.ClaudeCounter;
};
export const makeContext = (extra = {}) => {
	const context = vm.createContext({ console, setTimeout, clearTimeout, Date, ...extra });
	context.globalThis = context;
	context.window = context;
	return context;
};

export function uiHarness(extra = {}) {
	const stats = { textWrites: 0, styleWrites: 0, attrWrites: 0, rebuilds: 0 };
	class El {
		constructor() {
			this.children = []; this.attrs = {}; this.title = ''; this.className = ''; this._text = '';
			this.tabIndex = -1; this.isConnected = true; this.dataset = {};
			// Direct writes (style.width = …) count like setProperty().
			this.style = new Proxy({ setProperty() { stats.styleWrites++; } },
				{ set: (t, k, v) => { stats.styleWrites++; t[k] = v; return true; } });
			this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
		}
		get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
		set textContent(v) { stats.textWrites++; this._text = String(v); this.children = []; }
		appendChild(c) { this.children.push(c); return c; }
		replaceChildren(...kids) { stats.rebuilds++; this._text = ''; this.children = kids; }
		setAttribute(k, v) { stats.attrWrites++; this.attrs[k] = v; }
		hasAttribute(k) { return k in this.attrs; }
		addEventListener() {}
	}
	const root = new El();
	root.dataset.mode = 'dark';
	const document = { documentElement: root, body: new El(), createElement: () => new El(), createElementNS: () => new El(),
		createTextNode: (t) => { const e = new El(); e._text = t; return e; },
		querySelector: () => null, contains: () => true };
	const CC = load(makeContext({ document, ...extra }), '../shared/core.js', '../shared/usage.js', '../shared/i18n.js', 'constants.js', 'ui.js');
	const watched = [];
	CC.domWatch = { observe: (target, options, callback) => {
		const w = { target, options, callback, live: true }; watched.push(w); return () => { w.live = false; };
	} };
	const ui = new CC.ui.CounterUI();
	ui.initialize();
	return { ui, root, stats, watched, document, El };
}
