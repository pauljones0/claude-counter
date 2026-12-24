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
	const BRIDGE_SCRIPT_ID = 'cc-bridge-script';
	if (document.getElementById(BRIDGE_SCRIPT_ID)) return;
	const script = document.createElement('script');
	script.id = BRIDGE_SCRIPT_ID;
	script.src = runtime.getURL('src/injected/bridge.js');
	(document.head || document.documentElement).appendChild(script);
})();
