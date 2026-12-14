// drive the packaged app over CDP: click the sidebar button, run an info refresh, close, check the gallery reloads
const sleep = ms => new Promise(r => setTimeout(r, ms));
const targets = async () => (await fetch('http://127.0.0.1:9333/json')).json();
async function cdp(t) {
  const ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise(r => ws.onopen = r);
  let id = 0; const pend = {};
  ws.onmessage = m => { const d = JSON.parse(m.data); if (pend[d.id]) { pend[d.id](d); delete pend[d.id]; } };
  const send = (method, params = {}) => new Promise(r => { const i = ++id; pend[i] = r; ws.send(JSON.stringify({id: i, method, params})); });
  const ev = async expr => { const r = await send('Runtime.evaluate', {expression: expr, awaitPromise: true, returnByValue: true}); return r.result && r.result.result && r.result.result.value; };
  return {send, ev, ws};
}
let ts; for (let i = 0; i < 60; i++) { try { ts = (await targets()).filter(t => t.type === 'page'); if (ts.length) break; } catch (e) {} await sleep(500); }
const main = await cdp(ts[0]);
await sleep(2500);
await main.ev(`window.__marker = 1`);
const hasBtn = await main.ev(`!!document.querySelector('#rfr')`);
console.log('sidebar button present:', hasBtn);
await main.ev(`document.querySelector('#rfr').click()`);
let rt; for (let i = 0; i < 20; i++) { await sleep(500); rt = (await targets()).find(t => t.url.endsWith('/refresh')); if (rt) break; }
console.log('refresh window opened:', !!rt);
const r = await cdp(rt); await sleep(1200);
await r.ev(`document.querySelector('#server').value='http://127.0.0.1:18000';document.querySelector('#key').value='testkey';document.querySelector('#start').click()`);
let state; for (let i = 0; i < 60; i++) { await sleep(500); state = await r.ev(`document.querySelector('#rtitle').textContent`); if (/finished|stopped/.test(state)) break; }
console.log('refresh title:', state);
console.log('summary:', await r.ev(`document.querySelector('#sum').innerText`));
const shot = await r.send('Page.captureScreenshot', {format: 'png'}); (await import('fs')).writeFileSync('/tmp/el/done.png', Buffer.from(shot.result.data, 'base64'));
await r.ev(`document.querySelector('#done').click()`);
await sleep(2500);
const ts2 = await targets(); const m2 = ts2.find(t => t.type === 'page' && !t.url.endsWith('/refresh'));
const main2 = await cdp(m2);
console.log('gallery reloaded:', (await main2.ev(`window.__marker`)) === undefined);
console.log('refresh window closed:', !ts2.some(t => t.url.endsWith('/refresh')));
console.log('description in gallery:', await main2.ev(`(window.MANIFEST.assets.find(a=>a.id==='a1')||{}).description`));
process.exit(0);
