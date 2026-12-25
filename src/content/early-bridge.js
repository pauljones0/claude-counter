/**
 * @file early-bridge.js — document_start content script whose only
 * job is injecting the page-world bridge before claude.ai's framework
 * caches window.fetch/history. The main content scripts run at
 * document_idle; bridge-client.js handshakes with the bridge this
 * file injected (and re-injects if the handshake fails).
 */
(() => {
	'use strict';
	const ext = globalThis.browser || globalThis.chrome;
	const runtime = ext?.runtime;
	if (!runtime?.getURL) return;
	const script = document.createElement('script');
	script.src = runtime.getURL('src/injected/bridge.js');
	// Not left in the page: in Firefox the URL holds an ID unique to
	// this install, which page scripts could read from the element.
	script.onload = script.onerror = () => script.remove();
	(document.head || document.documentElement).appendChild(script);
})();
