// E2E TRÌNH DUYỆT THẬT (không Playwright) — bắt buộc trước khi release extension (M-0109).
// Playwright luôn giữ trang "visible" và tắt cơ chế làm chậm tab nền, nên KHÔNG tái hiện được lỗi tab Maps bị ẩn
// (Maps ngừng vẽ → script hỏng → AI lặp). Script này mở Chrome/Edge bình thường, nạp extension, một trang localhost
// gửi lệnh thu thập qua Port như web Địa Bạ, giữa chừng chuyển về tab đó (Maps bị ẩn) rồi mở lại tab Maps.
// AI bị chặn (trả lỗi) để đếm: bản đúng phải đọc xong bằng script với 0 lượt AI.
// Cần: web Địa Bạ đang chạy ở 127.0.0.1:3100 (chỉ để có trang localhost), Node ≥ 20, profile ĐÃ đăng nhập Google
// (bản sao; script tự xoá cache service worker của bản sao để không chạy background cũ — M-0108).
//   PROFILE=<bản sao profile> EXT=<thư mục extension> BROWSER=<chrome.exe|msedge.exe> NO_OCCLUSION=1 \
//     node --experimental-websocket scripts/e2e-real-browser.cjs
// NO_OCCLUSION=1: bỏ qua việc Windows coi cửa sổ bị che kín là ẩn (máy test dùng chung màn hình); chuyển tab vẫn làm ẩn.
const { spawn } = require('child_process');
const fs = require('fs'), path = require('path');
const EXT = process.env.EXT || path.join(__dirname, '../extension'), PORT = 9232;
fs.rmSync(path.join(process.env.PROFILE, 'Default/Service Worker'), { recursive: true, force: true });
const proc = spawn(process.env.BROWSER, [`--user-data-dir=${process.env.PROFILE}`, `--remote-debugging-port=${PORT}`, '--enable-unsafe-extension-debugging',
  '--host-resolver-rules=MAP localhost 127.0.0.1', '--no-first-run', '--no-default-browser-check', '--start-maximized', ...(process.env.NO_OCCLUSION ? ['--disable-backgrounding-occluded-windows', '--disable-features=CalculateNativeWinOcclusion'] : []), 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  let ver; for (let i = 0; i < 40 && !ver; i++) { await sleep(500); ver = await fetch(`http://127.0.0.1:${PORT}/json/version`).then(r => r.json()).catch(() => null); }
  const ws = new WebSocket(ver.webSocketDebuggerUrl); await new Promise(r => ws.onopen = r);
  let id = 0; const pend = new Map();
  ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  const send = (method, params = {}, sessionId) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
  const loaded = await send('Extensions.loadUnpacked', { path: EXT });
  const extId = loaded.result?.id; if (!extId) throw Error('load ext: ' + JSON.stringify(loaded.error));
  await sleep(1500);
  const webId = (await send('Target.createTarget', { url: 'about:blank' })).result.targetId;
  const { result: { sessionId } } = await send('Target.attachToTarget', { targetId: webId, flatten: true });
  const ev = async (expr, awaitPromise = false) => (await send('Runtime.evaluate', { expression: expr, awaitPromise, returnByValue: true }, sessionId)).result?.result?.value;
  await send('Page.navigate', { url: 'http://localhost:3100/' }, sessionId); await sleep(4000);
  await ev(`window.__log=[];window.__res=null;const port=chrome.runtime.connect(${JSON.stringify(extId)},{name:'diaba-collect'});
    port.onMessage.addListener(m=>{ if(m.type==='progress') window.__log.push((m.section||m.stage)+': '+(m.detail||'')); if(m.type==='llm'){window.__log.push('AI được gọi'); port.postMessage({type:'llm_result',id:m.id,ok:false,error:'test: không có AI'});} if(m.type==='result') window.__res=m; });
    port.postMessage({type:'diaba:collect',mapsUrl:'https://www.google.com/maps/search/?api=1&query=Amphora%20Restaurant%20Da%20Nang&hl=vi',missing:['menu','attributes','special_hours']}); 0`);
  const t0 = Date.now(); let covered = 0, uncovered = false, res = null;
  while (!res && Date.now() - t0 < (+process.env.MAXS || 360) * 1000) {
    await sleep(2000);
    if (!covered && Date.now() - t0 > 12000) { await send('Target.activateTarget', { targetId: webId }); covered = Date.now(); console.log('… sale bấm về tab Địa Bạ (Maps bị ẩn)'); }
    if (covered && !uncovered && Date.now() - covered > 20000) {
      const maps = (await send('Target.getTargets')).result.targetInfos.find(t => t.type === 'page' && t.url.includes('google.com/maps'));
      if (maps) await send('Target.activateTarget', { targetId: maps.targetId });
      uncovered = true; console.log('… sale mở lại tab Google Maps');
    }
    res = await ev('window.__res');
  }
  const log = await ev('window.__log');
  const menu = res?.data?.menu?.categories?.flatMap(c => c.items) || [];
  console.log(JSON.stringify({ ext: process.env.LABEL, seconds: Math.round((Date.now() - t0) / 1000), ok: res?.ok, menuItems: menu.length, priced: menu.filter(i => i.price).length, attributes: res?.data?.attributes?.available?.length, aiCalled: log.filter(l => l === 'AI được gọi').length, errors: res?.errors }));
  console.log('đầu log:', log.filter(l => l !== 'AI được gọi').slice(0, 12).join(' | '));
  console.log('tạm dừng:', log.filter(l => /Tạm dừng|hiện lại/.test(l)).length, 'lần;', log.filter(l => /Tạm dừng|hiện lại/.test(l)).slice(0, 2).join(' | '));
  console.log('cuối log:', log.filter(l => l !== 'AI được gọi').slice(-3).join(' | '));
  ws.close();
  if (!res?.ok || menu.length < 163 || log.includes('AI được gọi')) process.exitCode = 1;
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => proc.kill());
