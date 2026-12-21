// Test hồi quy cho driver chatgpt-poster.js + poster-net-hook.js (extension 1.2.0):
// 1. Driver phải đính CẢ 2 ảnh (ảnh ghép Google Maps + phone mockup) vào ô soạn rồi mới gửi.
// 2. Bắt ảnh ChatGPT tạo KHÔNG phụ thuộc HTML: ca "net" không thêm <img> nào vào DOM (đổi cấu trúc HTML vẫn nhận được
//    nhờ hook bắt blob ở tầng dữ liệu); ca "dom" chỉ có <img> mới không có data-message-author-role.
// 3. Không lấy nhầm ảnh người dùng đã gửi lên (luôn trả ảnh 360×600 của ChatGPT, không trả ảnh đính kèm).
// Chạy: node scripts/test-chatgpt-poster.cjs
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const EXT_DIR = process.env.EXT_DIR || path.join(__dirname, "..", "extension");
const DRIVER = path.join(EXT_DIR, "chatgpt-poster.js");
const HOOK = path.join(EXT_DIR, "poster-net-hook.js");
const CHROME = process.env.CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const mockHtml = `<!doctype html><html><head><meta charset="utf-8"><title>Driver test</title></head><body>
<main>
  <div id="messages"></div>
  <form id="composer">
    <div id="prompt-textarea" contenteditable="true"></div>
    <div id="attachments"></div>
    <input type="file" accept="image/*" multiple style="display:none">
    <button type="button" data-testid="send-button" disabled>Send</button>
  </form>
</main>
<script>
const mode = new URLSearchParams(location.search).get('mode') || 'dom';
window.chrome = { runtime: { onMessage: { addListener(fn) { window.__driverListener = fn; } } } };
const composer = document.getElementById('prompt-textarea');
const input = document.querySelector('input[type=file]');
const send = document.querySelector('[data-testid=send-button]');
const messages = document.getElementById('messages');
const attachments = document.getElementById('attachments');
let pendingFiles = [];
window.__attachedNames = [];
const refresh = () => {
  const hasText = (composer.innerText || '').trim().length > 0;
  send.disabled = !(hasText && pendingFiles.length >= 2);
};
composer.addEventListener('input', refresh);
composer.addEventListener('keyup', refresh);
input.addEventListener('change', () => {
  const files = Array.from(input.files || []);
  if (!files.length) return;
  for (const file of files) {
    pendingFiles.push(file);
    window.__attachedNames.push(file.name);
    const img = document.createElement('img');
    img.src = URL.createObjectURL(file);
    img.style.width = '80px'; img.style.height = '80px';
    attachments.appendChild(img);
  }
  input.value = '';
  refresh();
});
const makeNoiseCanvas = (w, h) => {
  const canvas = document.createElement('canvas'); canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  const imgData = ctx.createImageData(w, h);
  for (let i = 0; i < imgData.data.length; i += 4) {
    imgData.data[i] = (i * 37) % 255; imgData.data[i + 1] = (i * 91) % 255; imgData.data[i + 2] = (i * 53) % 255; imgData.data[i + 3] = 255;
  }
  ctx.putImageData(imgData, 0, 0);
  return canvas;
};
send.addEventListener('click', () => {
  if (send.disabled) return;
  const filesUsed = pendingFiles.slice();
  const user = document.createElement('div'); user.setAttribute('data-message-author-role', 'user');
  user.textContent = composer.innerText.trim();
  messages.appendChild(user);
  const uploaded = document.createElement('div'); uploaded.id = 'uploaded-preview';
  for (const file of filesUsed) {
    const up = document.createElement('img'); up.src = URL.createObjectURL(file); up.style.width = '600px';
    uploaded.appendChild(up);
  }
  messages.appendChild(uploaded);
  composer.innerHTML = ''; attachments.innerHTML = ''; pendingFiles = []; send.disabled = true;
  const stop = document.createElement('button'); stop.setAttribute('data-testid', 'stop-button'); stop.textContent = 'Stop';
  document.getElementById('composer').appendChild(stop);
  if (mode === 'echo') {
    // ChatGPT nén/đổi cỡ ảnh đính kèm khi upload → bản sao ảnh ghép (600×400 → 300×200) bị hook bắt như ảnh mạng;
    // ảnh thật chỉ nằm trong DOM (data URL, không qua hook) và hiện sau khi Stop mất.
    setTimeout(() => {
      const source = new Image();
      source.onload = () => {
        const c = document.createElement('canvas'); c.width = 300; c.height = 200;
        c.getContext('2d').drawImage(source, 0, 0, 300, 200);
        c.toBlob((blob) => { window.__echoBlobUrl = URL.createObjectURL(blob); }, 'image/png');
      };
      source.src = window.__collage;
    }, 500);
    setTimeout(() => {
      stop.remove();
      const canvas = makeNoiseCanvas(360, 600);
      const assistant = document.createElement('div'); assistant.className = 'turns-unknown-structure';
      const img = document.createElement('img'); img.src = canvas.toDataURL('image/png'); img.style.width = '360px';
      assistant.appendChild(img); messages.appendChild(assistant);
    }, 1800);
    return;
  }
  if (mode === 'slow') {
    // Ảnh bản mờ về sớm trong lúc ChatGPT còn tạo (nút Stop còn hiện); ảnh thật về sau, Stop mới biến mất.
    setTimeout(() => {
      makeNoiseCanvas(240, 400).toBlob((blob) => { window.__previewBlobUrl = URL.createObjectURL(blob); }, 'image/png');
    }, 400);
    setTimeout(() => {
      makeNoiseCanvas(360, 600).toBlob((blob) => { window.__finalBlobUrl = URL.createObjectURL(blob); }, 'image/png');
    }, 6500);
    setTimeout(() => { stop.remove(); }, 7200);
    return;
  }
  setTimeout(() => {
    const canvas = makeNoiseCanvas(360, 600);
    if (mode === 'net') {
      // Không thêm <img> vào DOM: chỉ tạo blob ảnh như app thật rồi hiển thị theo cách nào đó.
      canvas.toBlob((blob) => { window.__generatedBlobUrl = URL.createObjectURL(blob); stop.remove(); }, 'image/png');
    } else {
      stop.remove();
      const assistant = document.createElement('div'); assistant.className = 'turns-unknown-structure';
      const img = document.createElement('img'); img.src = canvas.toDataURL('image/png'); img.style.width = '360px';
      assistant.appendChild(img); messages.appendChild(assistant);
    }
  }, 700);
});
const makeDataUrl = (w, h, color, type) => {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d'); ctx.fillStyle = color; ctx.fillRect(0, 0, w, h);
  return c.toDataURL(type, 0.9);
};
const makeCollageCanvas = (w, h) => {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  const grad = ctx.createLinearGradient(0, 0, w, h);
  grad.addColorStop(0, '#15684b'); grad.addColorStop(1, '#2563eb');
  ctx.fillStyle = grad; ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#f8fafc';
  for (let i = 0; i < 6; i++) ctx.fillRect(40 + i * 90, 50 + (i % 3) * 100, 70, 130);
  ctx.fillStyle = '#f59e0b';
  for (let i = 0; i < 4; i++) ctx.fillRect(60 + i * 130, 320, 90, 40);
  return c;
};
window.__collage = makeCollageCanvas(600, 400).toDataURL('image/jpeg', 0.85);
window.__mockup = makeDataUrl(540, 960, '#ffffff', 'image/png');
</script></body></html>`;

function pngSize(dataUrl) {
  const buf = Buffer.from(String(dataUrl).split(",")[1] || "", "base64");
  if (buf.length < 24 || buf[0] !== 0x89 || buf.toString("ascii", 1, 4) !== "PNG") return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

async function main() {
  const server = http.createServer((req, res) => { res.setHeader("Content-Type", "text/html; charset=utf-8"); res.end(mockHtml); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "diaba-driver-"));
  const chrome = spawn(CHROME, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--remote-debugging-port=9360",
    `--user-data-dir=${profile}`, "about:blank",
  ], { stdio: "ignore" });
  try {
    let version = null;
    for (let i = 0; i < 40 && !version; i++) {
      await sleep(250);
      version = await fetch("http://127.0.0.1:9360/json/version").then((r) => r.json()).catch(() => null);
    }
    if (!version) throw new Error("Chrome debug không lên");

    for (const mode of ["net", "dom", "slow", "echo"]) {
      const target = await (await fetch(`http://127.0.0.1:9360/json/new?${encodeURIComponent(`http://127.0.0.1:${port}/?mode=${mode}`)}`, { method: "PUT" })).json();
      const ws = new WebSocket(target.webSocketDebuggerUrl);
      await new Promise((resolve) => ws.addEventListener("open", resolve, { once: true }));
      let nextId = 1;
      const pending = new Map();
      ws.addEventListener("message", (event) => {
        const msg = JSON.parse(event.data);
        if (msg.id && pending.has(msg.id)) {
          const { resolve, reject } = pending.get(msg.id);
          pending.delete(msg.id);
          msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
        }
      });
      const send = (method, params = {}) => new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
      const evaluate = async (expression, awaitPromise = true) => {
        const result = await send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
        if (result.exceptionDetails) throw new Error(result.exceptionDetails.text + " " + (result.exceptionDetails.exception?.description || ""));
        return result.result?.value;
      };
      await send("Runtime.enable");
      for (let i = 0; i < 40; i++) {
        if (await evaluate("typeof window.__driverListener === 'function' && typeof window.__collage === 'string' && typeof window.__mockup === 'string'", false)) break;
        await sleep(200);
      }
      // Thứ tự thật trong extension: hook MAIN world trước, rồi content script.
      await evaluate(fs.readFileSync(HOOK, "utf8"), false);
      await evaluate(fs.readFileSync(DRIVER, "utf8"), false);
      const startedAt = Date.now();
      const result = await evaluate(`new Promise((resolve) => {
        window.__driverListener(
          {
            type: "DIABA_GPT_POSTER",
            prompt: "Tạo ảnh tờ rơi 3:5 từ hồ sơ Bò Leo Thang và 3 điểm cần cải thiện.",
            images: [
              { dataUrl: window.__collage, imageName: "google-maps-collage.jpg" },
              { dataUrl: window.__mockup, imageName: "phone-mockup.png" },
            ],
          },
          null,
          resolve
        );
      })`);
      const attachedNames = await evaluate("window.__attachedNames", false);
      ws.close();
      if (!result?.ok) throw new Error(`[${mode}] Driver báo lỗi: ` + (result?.error || JSON.stringify(result)));
      if (!Array.isArray(attachedNames) || attachedNames.length !== 2 || !attachedNames.includes("google-maps-collage.jpg") || !attachedNames.includes("phone-mockup.png")) {
        throw new Error(`[${mode}] Driver chưa đính đủ 2 ảnh: ` + JSON.stringify(attachedNames));
      }
      const size = pngSize(result.imageDataUrl);
      const elapsed = Date.now() - startedAt;
      if (!size || size.width !== 360 || size.height !== 600) {
        throw new Error(`[${mode}] Lấy nhầm ảnh đính kèm/bản mờ (phải là PNG 360×600 của ChatGPT, nhận: ` + JSON.stringify(size) + ", sau " + elapsed + "ms)");
      }
      if (mode === "echo" && elapsed < 2500) {
        throw new Error(`[echo] Driver trả ảnh quá sớm (sau ${elapsed}ms), nhiều khả năng lấy bản sao ảnh ghép.`);
      }
      if (mode === "slow" && elapsed < 6000) {
        throw new Error(`[slow] Driver trả ảnh khi ChatGPT còn đang tạo (sau ${elapsed}ms, nút Stop còn hiện tới 7200ms).`);
      }
      console.log(`PASS [${mode}]: driver đính đủ 2 ảnh và trả đúng ảnh 360×600 ChatGPT tạo sau ${elapsed}ms, không lấy ảnh đã gửi lên/bản mờ.`);
    }
  } finally {
    chrome.kill();
    server.close();
    setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch {} }, 500);
  }
}
main().catch((error) => { console.error("FAIL:", error.message); process.exit(1); });
