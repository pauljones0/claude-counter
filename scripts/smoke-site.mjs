// smoke-site.mjs — the stand-in for claude.ai that both smoke tests serve:
// a bare page with the hooks the content scripts look for, and made-up
// answers for the three API calls the extension reads. It does not try to
// look like claude.ai, and is never used for screenshots.

const ORG = 'smoke-site-org';
const CHAT = 'smoke-chat';
export const CHAT_PATH = `/chat/${CHAT}`;
const CHAT_TEXT = 'The quick brown fox jumps over the lazy dog. '.repeat(40);

const PAGE = `<!doctype html><meta charset="utf-8"><title>smoke test page</title>
<header><div><button data-testid="chat-menu-trigger">Chat</button></div></header>
<main><form>
<div><div id="composer" contenteditable="true" role="textbox" aria-label="Message" style="min-height: 2em"></div></div>
<div id="toolbar" style="display: flex">
<button type="button">Attach</button>
<button type="button" data-testid="model-selector-dropdown">Model</button>
<button type="button" id="send">Send</button>
</div></form></main>
<script>
document.getElementById('send').addEventListener('click', async () => {
	const response = await fetch('/api/organizations/${ORG}/chat_conversations/${CHAT}/completion', { method: 'POST', body: '{}' });
	document.title = 'page read ' + (await response.text()).length;
});
</script>`;

const inHours = (hours) => new Date(Date.now() + hours * 3600000).toISOString();
const json = (value) => ({ status: 200, type: 'application/json', body: JSON.stringify(value) });

function stream() {
	const frames = [
		{ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello' } },
		{ type: 'message_limit', message_limit: { type: 'within_limit', windows: {
			'5h': { utilization: 0.5, resets_at: Math.floor(Date.now() / 1000) + 7200 }
		} } }
	];
	return frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join('');
}
/** Characters the page itself must still receive from the stream. */
export const STREAM_LENGTH = stream().length;

/** @returns {{status: number, type: string, body: string, cookie?: string}} */
export function answer(method, url) {
	const { pathname } = new URL(url, 'https://claude.ai');
	const api = `/api/organizations/${ORG}`;
	if (method === 'GET' && pathname === CHAT_PATH) {
		return { status: 200, type: 'text/html', body: PAGE, cookie: `lastActiveOrg=${ORG}; Path=/; Secure` };
	}
	if (method === 'GET' && pathname === `${api}/usage`) {
		return json({ five_hour: { utilization: 25, resets_at: inHours(2) }, seven_day: { utilization: 10, resets_at: inHours(72) } });
	}
	if (method === 'GET' && pathname === `${api}/chat_conversations/${CHAT}`) {
		return json({ name: 'Smoke', current_leaf_message_uuid: 'b', chat_messages: [
			{ uuid: 'a', sender: 'human', created_at: inHours(-0.02), content: [{ type: 'text', text: CHAT_TEXT }] },
			{ uuid: 'b', parent_message_uuid: 'a', sender: 'assistant', created_at: inHours(-0.01), content: [{ type: 'text', text: 'Hello.' }] }
		] });
	}
	if (method === 'POST' && pathname === `${api}/chat_conversations/${CHAT}/completion`) {
		return { status: 200, type: 'text/event-stream', body: stream() };
	}
	return { status: 204, type: 'text/plain', body: '' };
}

const row = 'document.querySelector(".cc-usageRow")';
const visible = (selector) => `document.querySelector(${JSON.stringify(selector)})?.offsetWidth > 0`;
const sessionShows = (left) => `${row}?.textContent.includes('${left}% left')
	&& Math.abs(${row}.querySelector('.cc-bar__fill').offsetWidth / ${row}.querySelector('.cc-bar').clientWidth - ${left / 100}) < 0.03`;

/**
 * Use the page the way a person would. Everything is observed from the
 * page's own DOM, so the same steps run in both browsers.
 * @param {object} io - inPage(expression), until(fn), check(ok, label),
 *   click(selector) and type(selector, text) with real input events
 */
export async function useChatPage({ inPage, until, check, click, type }) {
	const sees = async (expression, label) => check(await until(() => inPage(`!!(${expression})`)), label);
	await sees('window.__claudeCounterBridgeV1 === true', 'page bridge installed');
	await sees(`document.getElementById('toolbar').nextElementSibling === ${row} && ${visible('.cc-usageRow')}`,
		'usage row sits under the composer toolbar');
	await sees(sessionShows(75), 'usage fetched over the bridge: session bar at 75% left');
	await sees(`${visible('#cc-length-text')} && /\\d/.test(document.getElementById('cc-length-text').textContent)`,
		'conversation fetched over the bridge: header shows its tokens');
	await type('#composer', 'smoke test words '.repeat(300));
	await sees(visible('.cc-presend'), 'a long draft shows its size estimate');
	await click('#send');
	await sees(sessionShows(50), 'reply stream moves the session bar to 50% left');
	await sees(`document.title === 'page read ${STREAM_LENGTH}'`, 'the page still gets its whole stream');
	await inPage('void history.pushState({}, "", "/new")');
	await sees("!document.getElementById('cc-length-text')?.textContent", 'leaving the chat clears its token count');
	check(await inPage('!document.querySelector(".cc-sponsored")'), 'claude.ai shows no sponsored module');
}
