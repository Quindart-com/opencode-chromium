import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';

// The server records every click independently, including extra or untrusted clicks.
// A replacement button stays in the same spot so an unintended repeat is observable.
export async function verifyFirefoxDispatch(invoke, tabId) {
  const effects = new Map();
  const modes = ['replacement', 'navigation', 'failed-settle', 'stale-before-click'];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const [, route, mode] = url.pathname.split('/');
    if (!modes.includes(mode)) { res.writeHead(404).end(); return; }
    if (route === 'effect' && req.method === 'POST') {
      effects.get(mode).push({ control: url.searchParams.get('control'), trusted: url.searchParams.get('trusted') });
      req.resume();
      res.writeHead(204).end();
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (route === 'receipt') { res.end('<title>Ticket receipt</title><p>Ticket stamped</p>'); return; }
    if (route !== 'board') { res.writeHead(404).end(); return; }
    res.end(`<!doctype html><title>Inspection tickets</title>
      <button value="requested">Stamp blue ticket</button>
      <button value="neighbor">Stamp red ticket</button>
      ${mode === 'stale-before-click' ? '<button id="retire">Retire blue ticket</button>' : ''}
      <p>Awaiting stamp</p>
      <script>
        document.addEventListener('click', event => {
          if (!(event.target instanceof HTMLButtonElement)) return;
          const button = event.target;
          if (button.id === 'retire') {
            document.querySelector('[value="requested"]').remove();
            return;
          }
          const params = new URLSearchParams({ control: button.value, trusted: String(event.isTrusted) });
          // Complete the loopback receipt before the control disappears.
          const receipt = new XMLHttpRequest();
          receipt.open('POST', '/effect/${mode}?' + params, false);
          receipt.send();
          if (receipt.status !== 204) throw Error('Ticket receipt failed');
          if (${JSON.stringify(mode)} === 'navigation') {
            location.assign('/receipt/navigation');
          } else {
            button.replaceWith(button.cloneNode(true));
            document.querySelector('p').textContent = 'Ticket stamped';
          }
        });
      </script>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const call = (tool, args) => invoke(tool, { tabId, ...args });
  const run = (step, extra) => call('browser_run', { memoryMode: 'off', steps: [step], ...extra });
  const receipts = [];
  try {
    for (const mode of modes) {
      effects.set(mode, []);
      const entry = await run({ action: 'navigate', url: origin + '/board/' + mode });
      assert.equal(entry.ok, true, JSON.stringify(entry));
      const read = await call('browser_observe', { mode: 'read', detail: 'full' });
      const match = read.result?.view?.match(/\[(\d+)\] button "Stamp blue ticket"/);
      assert.ok(match, JSON.stringify(read));
      const ref = Number(match[1]);
      if (mode === 'stale-before-click') {
        const retired = await run({ action: 'click', target: { selector: '#retire' } });
        assert.equal(retired.ok, true, JSON.stringify(retired));
      }
      const settle = mode === 'failed-settle' ? { condition: 'contains', target: { ref }, value: 'Ticket stamped' } : { condition: 'dom-quiet' };
      const reply = await run({ action: 'click', target: { ref }, settle }, { postObserve: { mode: 'read' } });
      const step = reply.results?.[0];
      const verification = await call('browser_observe', { mode: 'extract', target: { selector: 'p' } });
      assert.equal(verification.ok, true, JSON.stringify(verification));
      receipts.push({ mode, status: reply.status, ok: reply.ok, summary: reply.summary, stepOk: step?.ok,
        clicked: step?.result?.clicked, error: step?.error, postObservedStamp: /Ticket stamped/.test(reply.observation?.view ?? ''),
        stampVisible: verification.result.text === 'Ticket stamped',
        effects: effects.get(mode) });
    }
    for (const receipt of receipts) {
      const context = JSON.stringify(receipts);
      if (receipt.mode === 'stale-before-click') {
        assert.deepEqual(receipt.effects, [], context);
        assert.equal(receipt.stampVisible, false, context);
        assert.equal(receipt.ok, false, context);
        assert.equal(receipt.error?.code, 'STALE_TARGET', context);
        assert.equal(receipt.error?.executionState, 'not_started', context);
        assert.equal(receipt.error?.uncertain, false, context);
        assert.match(receipt.summary, /^0\/1 actions completed/, context);
        continue;
      }
      assert.deepEqual(receipt.effects, [{ control: 'requested', trusted: 'true' }], context);
      assert.equal(receipt.stampVisible, true, context);
      assert.match(receipt.summary, /^1\/1 actions completed/, context);
      if (receipt.mode === 'failed-settle') {
        assert.equal(receipt.status, 'partial', context);
        assert.equal(receipt.ok, false, context);
        assert.equal(receipt.stepOk, false, context);
        assert.equal(receipt.clicked, true, context);
        assert.equal(receipt.error?.executionState, 'completed', context);
        assert.equal(receipt.error?.uncertain, true, context);
        assert.equal(receipt.error?.retryable, false, context);
        assert.match(receipt.error?.hint ?? '', /browser_observe/, context);
        assert.match(receipt.error?.hint ?? '', /(?:do not|never|avoid) repeat/i, context);
      } else {
        assert.equal(receipt.status, 'completed', context);
        assert.equal(receipt.ok, true, context);
        assert.equal(receipt.stepOk, true, context);
        assert.equal(receipt.postObservedStamp, true, context);
        assert.equal(receipt.error, undefined, context);
      }
    }
    return receipts;
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}
