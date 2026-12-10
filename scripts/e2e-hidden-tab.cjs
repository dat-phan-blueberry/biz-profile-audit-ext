// E2E TRÌNH DUYỆT THẬT cho ca "để nguyên cũng đơ" (10/12/2026).
// Không cần đăng nhập Google: chỉ kiểm cơ chế — tab Maps bị ẩn thì extension tự kéo nó lên lại và phiên thu thập
// không treo. Nội dung thực đơn vẫn phải kiểm bằng scripts/e2e-real-browser.cjs (cần profile đã đăng nhập).
//   node --experimental-websocket scripts/e2e-hidden-tab.cjs
// Cần: web Địa Bạ chạy ở 127.0.0.1:3100 (chỉ để có trang localhost trong externally_connectable), Node ≥ 20.
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const EXT = process.env.EXT || path.join(__dirname, "../extension");
const PORT = 9233;
const BROWSER = process.env.BROWSER || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "diaba-hidden-"));
const proc = spawn(BROWSER, [
  `--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`, "--enable-unsafe-extension-debugging",
  "--no-first-run", "--no-default-browser-check", "--start-maximized",
  // Bỏ qua việc Windows coi cửa sổ bị che kín là ẩn (máy test dùng chung màn hình); chuyển tab vẫn làm ẩn.
  "--disable-backgrounding-occluded-windows", "--disable-features=CalculateNativeWinOcclusion",
  "about:blank",
], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  let version;
  for (let i = 0; i < 40 && !version; i++) {
    await sleep(500);
    version = await fetch(`http://127.0.0.1:${PORT}/json/version`).then((r) => r.json()).catch(() => null);
  }
  if (!version) throw new Error("Không mở được Chrome debug");

  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const send = (method, params = {}, sessionId) => new Promise((r) => {
    const i = ++id;
    pending.set(i, r);
    ws.send(JSON.stringify({ id: i, method, params, sessionId }));
  });

  const loaded = await send("Extensions.loadUnpacked", { path: EXT });
  const extId = loaded.result?.id;
  if (!extId) throw new Error("load ext: " + JSON.stringify(loaded.error));
  await sleep(1500);

  // Trang web (giả làm Địa Bạ) mở phiên thu thập qua Port như thật.
  const webId = (await send("Target.createTarget", { url: "about:blank" })).result.targetId;
  const { result: { sessionId: webSession } } = await send("Target.attachToTarget", { targetId: webId, flatten: true });
  const ev = async (expr, awaitPromise = false) =>
    (await send("Runtime.evaluate", { expression: expr, awaitPromise, returnByValue: true }, webSession)).result?.result?.value;
  await send("Page.navigate", { url: "http://localhost:3100/" }, webSession);
  await sleep(4000);

  await ev(`window.__log=[];window.__res=null;
    const port=chrome.runtime.connect(${JSON.stringify(extId)},{name:'diaba-collect'});
    port.onMessage.addListener(m=>{
      if(m.type==='progress') window.__log.push((m.section||m.stage)+': '+(m.detail||''));
      if(m.type==='llm'){ window.__log.push('AI được gọi'); port.postMessage({type:'llm_result',id:m.id,ok:false,error:'test: không có AI'}); }
      if(m.type==='result') window.__res=m;
    });
    port.postMessage({type:'diaba:collect',mapsUrl:'https://www.google.com/maps/place/?q=place_id:ChIJl0xjZCenQTERtEpZF8LzmbU&hl=vi',missing:['menu','attributes','special_hours']}); 0`);

  // Chờ trang Maps mở rồi chuyển về tab Địa Bạ → tab Maps bị ẩn.
  let mapsId = null;
  for (let i = 0; i < 20 && !mapsId; i++) {
    await sleep(1000);
    mapsId = (await send("Target.getTargets")).result.targetInfos.find((t) => t.type === "page" && t.url.includes("google.com/maps"))?.targetId;
  }
  if (!mapsId) throw new Error("Extension không mở tab Google Maps");
  await sleep(1500);
  await send("Target.activateTarget", { targetId: webId });
  console.log("… đã chuyển về tab Địa Bạ (tab Maps bị ẩn)");

  // Hỏi thẳng extension: tab đang active là tab nào? (đọc từ service worker)
  const swId = (await send("Target.getTargets")).result.targetInfos.find((t) => t.type === "service_worker" && t.url.includes(extId))?.targetId;
  let swSession = null;
  if (swId) swSession = (await send("Target.attachToTarget", { targetId: swId, flatten: true })).result?.sessionId;
  const activeTab = async () => {
    if (!swSession) return null;
    const r = await send("Runtime.evaluate", {
      expression: "chrome.tabs.query({active:true,lastFocusedWindow:true}).then(t=>t[0]?.url||'')",
      awaitPromise: true, returnByValue: true,
    }, swSession);
    return r.result?.result?.value || "";
  };

  let raisedAfterMs = null;
  const t0 = Date.now();
  let res = null;
  while (Date.now() - t0 < 40000) {
    await sleep(2000);
    if (!raisedAfterMs) {
      const url = await activeTab();
      if (url.includes("google.com/maps")) raisedAfterMs = Date.now() - t0;
    }
    res = await ev("window.__res");
    if (raisedAfterMs && res) break;
  }

  const log = (await ev("window.__log")) || [];
  const paused = log.filter((l) => /Tạm dừng/.test(l));
  console.log(JSON.stringify({
    giay: Math.round((Date.now() - t0) / 1000),
    tabMapsTuBatLaiSau: raisedAfterMs === null ? null : `${Math.round(raisedAfterMs / 1000)}s`,
    xong: !!res,
    loi: res?.errors || [],
    soLanTamDung: paused.length,
    tamDungDau: paused[0] || "",
  }, null, 2));
  console.log("đầu log:", log.filter((l) => l !== "AI được gọi").slice(0, 6).join(" | "));
  console.log("cuối log:", log.filter((l) => l !== "AI được gọi").slice(-3).join(" | "));
  ws.close();
  if (raisedAfterMs === null) { console.error("FAIL: tab Maps không được bật lại"); process.exitCode = 1; }
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => {
  proc.kill();
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* Chrome còn giữ file, bỏ qua */ }
});
