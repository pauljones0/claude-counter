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
			this.children = []; this.attrs = {}; this.title = ''; this._class = ''; this._text = ''; this.listeners = {};
			this.tabIndex = -1; this.isConnected = true; this.dataset = {};
			// Direct writes (style.width = …) count like setProperty().
			this.style = new Proxy({ setProperty() { stats.styleWrites++; } },
				{ set: (t, k, v) => { stats.styleWrites++; t[k] = v; return true; } });
			// As in browsers: add()/remove() rewrite the attribute even when
			// nothing changes; toggle() with a force argument does not.
			const has = (c) => this._class.split(' ').includes(c);
			const put = (c, on) => {
				const rest = this._class.split(' ').filter((x) => x && x !== c);
				this.className = (on ? (has(c) ? this._class.split(' ') : [...rest, c]) : rest).join(' ');
			};
			this.classList = { contains: has, add: (c) => put(c, true), remove: (c) => put(c, false),
				toggle: (c, on = !has(c)) => { if (on !== has(c)) put(c, on); return on; } };
		}
		get className() { return this._class; }
		set className(v) { stats.attrWrites++; this._class = String(v); }
		get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
		set textContent(v) { stats.textWrites++; this._text = String(v); this.children = []; }
		appendChild(c) { this.children.push(c); return c; }
		replaceChildren(...kids) { stats.rebuilds++; this._text = ''; this.children = kids; }
		setAttribute(k, v) { stats.attrWrites++; this.attrs[k] = v; }
		getAttribute(k) { return this.attrs[k] ?? null; }
		hasAttribute(k) { return k in this.attrs; }
		addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
		getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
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
