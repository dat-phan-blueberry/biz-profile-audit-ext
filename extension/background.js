/**
 * Service Worker (Background) cho Địa Bạ Chrome Extension
 * Quản lý mở tab ngầm Google Maps, inject content script, điều phối AI proxy và trả kết quả về Web Địa Bạ.
 */

// Version duy nhất ở manifest.json (tag release ext-vX.Y.Z phải khớp).
const EXTENSION_VERSION = chrome.runtime.getManifest().version;
const CONTENT_SCRIPT_FILES = ["ai-fallback.js", "content.js"];
const REPAIR_MESSAGE = "Bản cài Địa Bạ bị thiếu hoặc không đọc được tệp. Hãy tải lại bản mới, giải nén vào thư mục cố định rồi cài lại tiện ích.";

async function installationHealth() {
  const missing = [];
  for (const file of CONTENT_SCRIPT_FILES) {
    try {
      const response = await fetch(chrome.runtime.getURL(file), { cache: "no-store" });
      if (!response.ok || !(await response.text()).trim()) missing.push(file);
    } catch { missing.push(file); }
  }
  return { healthy: missing.length === 0, missing };
}

async function injectCollector(tabId) {
  const health = await installationHealth();
  if (!health.healthy) throw new Error(REPAIR_MESSAGE);
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: CONTENT_SCRIPT_FILES });
  } catch (error) {
    if (/Could not load file/i.test(error.message)) throw new Error(REPAIR_MESSAGE);
    throw error;
  }
}

// Tiện ích chờ thời gian
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Web gửi URL vào: chỉ mở trang Google Maps, không mở URL tùy ý trong tab ngầm.
function isGoogleMapsUrl(value) {
  try {
    const u = new URL(String(value));
    if (u.protocol !== "https:") return false;
    return u.hostname === "maps.google.com" || (u.hostname === "www.google.com" && u.pathname.startsWith("/maps"));
  } catch {
    return false;
  }
}

// Lấy cấu hình Gateway từ chrome.storage.local
async function getGatewayConfig() {
  return new Promise((resolve) => {
    chrome.storage.local.get(["gatewayUrl", "gatewayKey"], (items) => {
      resolve({
        gatewayUrl: (items.gatewayUrl || "http://localhost:8000").replace(/\/+$/, ""),
        gatewayKey: items.gatewayKey || "",
      });
    });
  });
}

/**
 * Kéo tab đang thu thập (kèm cửa sổ chứa nó) lên trước. Cửa sổ bị che kín/thu nhỏ thì trình duyệt coi tab là
 * "ẩn": Maps ngừng vẽ, bấm nhóm món không đổi nội dung. Không có người nhìn thì phải tự bật lên.
 */
async function bringCollectTabToFront(tab) {
  try {
    await chrome.tabs.update(tab.id, { active: true });
    if (tab.windowId != null) await chrome.windows.update(tab.windowId, { focused: true });
  } catch {
    // Tab/cửa sổ vừa bị đóng — không còn gì để bật.
  }
}

/**
 * Chờ tab tải xong hoàn toàn (status === "complete") kèm timeout
 */
function waitForTabLoad(tabId, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      resolve(); // Không reject để vẫn thử tiếp nếu mạng chậm
    }, timeoutMs);

    function listener(updatedTabId, changeInfo) {
      if (updatedTabId === tabId && changeInfo.status === "complete") {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

/**
 * Điều phối thu thập dữ liệu trên một URL Google Maps
 */
// Tab thu thập đang chạy → hàm báo tiến trình về web (qua Port).
const progressByTab = new Map();
// Tab thu thập đang chạy → hàm nhờ web gọi AI (web dùng phiên đăng nhập + key phía server Địa Bạ).
const llmByTab = new Map();
// Cả phiên tối đa 20 phút: AI agent có thể phải chờ quota theo phút. Web chỉ báo lỗi khi 2 phút không có tiến trình.
const COLLECT_TIMEOUT_MS = 20 * 60000;

async function collectFromMapsUrl(mapsUrl, missing = ["menu", "attributes", "special_hours"], onProgress = () => {}, askLlm = null, origin = null) {
  let tab = null;
  const steps = [];
  const errors = [];

  try {
    // 1. Mở Maps ở tab ĐANG HIỂN THỊ ngay cạnh trang Địa Bạ. Tab nền bị trình duyệt ngừng vẽ: bấm nhóm món không đổi
    //    nội dung, script hỏng và AI bấm lặp mãi (tái hiện trên Chrome thật 04/11). Cửa sổ riêng cũng bị che/ẩn tuỳ
    //    Windows xếp lớp, không điều khiển được; chuyển tab trong cùng cửa sổ thì trình duyệt bảo đảm.
    onProgress({ stage: "open", detail: "Đang mở Google Maps ở tab bên cạnh (tự đóng và quay lại trang này khi xong)…" });
    steps.push({ action: "create_tab", url: mapsUrl });
    tab = await chrome.tabs.create({
      url: mapsUrl, active: true,
      ...(origin?.windowId != null ? { windowId: origin.windowId, index: origin.index + 1, openerTabId: origin.id } : {}),
    });
    progressByTab.set(tab.id, onProgress);
    if (askLlm) llmByTab.set(tab.id, askLlm);
    // Cửa sổ Chrome đang bị che kín/thu nhỏ thì tab mới vẫn "ẩn" với trình duyệt: Maps không vẽ, đọc không được.
    if (tab.windowId != null) chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});

    // 2. Chờ trang tải hoàn tất
    await waitForTabLoad(tab.id);
    onProgress({ stage: "loaded", detail: "Đã tải trang, đang đọc hồ sơ…" });
    await wait(2500); // Chờ Google Maps SPA khởi tạo các thành phần giao diện

    // 3. Inject content script vào tab
    steps.push({ action: "inject_script", tabId: tab.id });
    await injectCollector(tab.id);

    await wait(500);

    // 4. Gửi lệnh thu thập dữ liệu
    steps.push({ action: "send_collect_command", missing });
    const response = await chrome.tabs.sendMessage(tab.id, {
      type: "COLLECT_DATA",
      missing,
    });

    if (response) {
      if (response.steps) steps.push(...response.steps);
      if (response.errors) errors.push(...response.errors);
      return {
        ok: response.ok,
        data: response.data || {},
        steps,
        errors,
      };
    }

    return {
      ok: false,
      data: {},
      steps,
      errors: ["Không nhận được phản hồi từ Content Script"],
    };
  } catch (err) {
    errors.push(err.message);
    return {
      ok: false,
      data: {},
      steps,
      errors,
    };
  } finally {
    // 5. Đóng tab ngầm sau khi hoàn tất
    if (tab && tab.id) {
      progressByTab.delete(tab.id);
      llmByTab.delete(tab.id);
      try {
        await chrome.tabs.remove(tab.id);
      } catch {
        // Tab có thể đã bị đóng trước đó
      }
      // Quay về trang Địa Bạ đã bấm thu thập.
      if (origin?.id != null) chrome.tabs.update(origin.id, { active: true }).catch(() => {});
    }
  }
}

/** Chạy thu thập có hạn tổng; hết giờ vẫn trả kết quả (tab được đóng trong finally). */
function collectWithDeadline(mapsUrl, missing, onProgress, askLlm, origin) {
  return Promise.race([
    collectFromMapsUrl(mapsUrl, missing, onProgress, askLlm, origin),
    wait(COLLECT_TIMEOUT_MS).then(() => ({ ok: false, data: {}, steps: [], errors: [`Quá ${COLLECT_TIMEOUT_MS / 1000}s chưa thu thập xong`] })),
  ]);
}

/**
 * 0. Kênh Port từ web (chrome.runtime.connect): gửi tiến trình theo thời gian thực rồi kết quả cuối.
 */
chrome.runtime.onConnectExternal.addListener((port) => {
  if (port.name !== "diaba-collect") return;
  let closed = false;
  port.onDisconnect.addListener(() => { closed = true; });
  const post = (msg) => { if (!closed) { try { port.postMessage(msg); } catch { closed = true; } } };
  // Yêu cầu AI gửi sang web, chờ "llm_result" cùng id (tối đa 25s).
  const pendingLlm = new Map();
  let llmSeq = 0;
  const askLlm = (body) => new Promise((resolve) => {
    if (closed) return resolve({ ok: false, error: "Trang Địa Bạ đã đóng kết nối." });
    const id = ++llmSeq;
    const timer = setTimeout(() => { pendingLlm.delete(id); resolve({ ok: false, error: "AI không phản hồi sau 33s" }); }, 33000);
    pendingLlm.set(id, (r) => { clearTimeout(timer); resolve(r); });
    post({ type: "llm", id, body });
  });

  port.onMessage.addListener(async (message) => {
    if (message?.type === "llm_result") {
      const done = pendingLlm.get(message.id);
      if (done) {
        pendingLlm.delete(message.id);
        done({ ok: !!message.ok, data: message.data, error: message.error, status: message.status, retryAfterSeconds: message.retryAfterSeconds, quotaPeriod: message.quotaPeriod });
      }
      return;
    }
    if (message?.type !== "diaba:collect") return;
    if (!isGoogleMapsUrl(message.mapsUrl)) {
      post({ type: "result", ok: false, errors: ["Chỉ nhận link Google Maps."] });
      return;
    }
    const result = await collectWithDeadline(message.mapsUrl, message.missing, (p) => post({ type: "progress", ...p }), askLlm, port.sender?.tab);
    post({ type: "result", ...result });
  });
});

/**
 * 1. Lắng nghe thông điệp từ trang Web bên ngoài (externally_connectable)
 * Web Địa Bạ gọi qua: chrome.runtime.sendMessage(EXTENSION_ID, message)
 */
chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
  // Lệnh ping kiểm tra extension đã cài chưa
  if (message.type === "diaba:ping") {
    installationHealth().then(health => sendResponse({ ok: true, version: EXTENSION_VERSION, features: ["collect", "poster"], ...health }));
    return true;
  }

  // Lệnh thu thập thông tin còn thiếu từ Google Maps
  if (message.type === "diaba:collect") {
    const { mapsUrl, missing } = message;
    if (!isGoogleMapsUrl(mapsUrl)) {
      sendResponse({ ok: false, error: "Chỉ nhận link Google Maps (https://www.google.com/maps… hoặc https://maps.google.com/…)." });
      return false;
    }

    (async () => {
      const result = await collectWithDeadline(mapsUrl, missing, undefined, undefined, sender.tab);
      sendResponse(result);
    })();

    return true; // Giữ channel async mở
  }

  sendResponse({ ok: false, error: `Lệnh không hỗ trợ: ${message.type}` });
  return false;
});

/**
 * 2. Lắng nghe thông điệp nội bộ (từ popup hoặc content script)
 */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Agent trong tab chạy ngầm nhờ background đếm giờ (Chrome bóp setTimeout của tab ẩn lâu).
  if (message.type === "diaba:sleep") {
    setTimeout(() => sendResponse(true), Math.min(Math.max(Number(message.ms) || 0, 0), 60000));
    return true;
  }

  // Tiến trình từ content script của tab đang thu thập → web
  if (message.type === "diaba:progress") {
    const relay = sender.tab && progressByTab.get(sender.tab.id);
    if (relay) relay({ stage: "section", section: message.section, status: message.status, detail: message.detail, diag: message.diag });
    return false;
  }

  // Tab thu thập bị ẩn (sale chuyển sang app khác) → trình duyệt ngừng vẽ, script phải chờ vô hạn.
  // Kéo tab đang thu thập cùng cửa sổ chứa nó lên trước để Maps vẽ lại và đọc tiếp.
  if (message.type === "diaba:focus") {
    const tab = sender.tab;
    if (tab && progressByTab.has(tab.id)) bringCollectTabToFront(tab);
    return false;
  }

  // Chuyển tiếp request AI Chat từ content script để tránh Mixed Content
  if (message.type === "diaba:llm_chat") {
    // Đang thu thập theo lệnh của web → nhờ web gọi AI qua máy chủ Địa Bạ (không cần cấu hình Options).
    const viaWeb = sender.tab && llmByTab.get(sender.tab.id);
    if (viaWeb) {
      viaWeb(message.body).then(sendResponse);
      return true;
    }
    // Test tay từ popup: dùng Gateway trong Options.
    (async () => {
      try {
        const { gatewayUrl, gatewayKey } = await getGatewayConfig();
        const res = await fetch(`${gatewayUrl}/v1/llm/chat`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": gatewayKey,
          },
          body: JSON.stringify(message.body),
          signal: AbortSignal.timeout(25000),
        });

        if (!res.ok) {
          const text = await res.text().catch(() => "");
          sendResponse({ ok: false, error: `Gateway HTTP ${res.status}: ${text}` });
          return;
        }

        const data = await res.json();
        sendResponse({ ok: true, data });
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }

  // Thu thập trên tab Maps hiện tại từ Popup test tay
  if (message.type === "diaba:collect_active_tab") {
    (async () => {
      try {
        const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!activeTab || !activeTab.id) {
          sendResponse({ ok: false, error: "Không tìm thấy tab Maps đang hoạt động." });
          return;
        }

        // Đảm bảo content script đã được nạp
        await injectCollector(activeTab.id);

        const res = await chrome.tabs.sendMessage(activeTab.id, {
          type: "COLLECT_DATA",
          missing: message.missing || ["menu", "attributes", "special_hours"],
        });

        sendResponse(res || { ok: false, error: "Không có phản hồi từ tab" });
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }
});

/* ================= TỜ RƠI TỰ ĐỘNG: chụp Google Maps → ghép ảnh → ChatGPT → trả ảnh ================= */

const POSTER_VIEWS = [
  ["overview", "Tổng quan"],
  ["menu", "Thực đơn"],
  ["reviews", "Đánh giá"],
  ["about", "Giới thiệu"],
];
const POSTER_TIMEOUT_MS = 9 * 60 * 1000;

function dataUrlToBlob(dataUrl) {
  const [meta, body] = String(dataUrl).split(",");
  const mime = (meta.match(/data:([^;]+)/) || [])[1] || "image/jpeg";
  const binary = atob(body || "");
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

async function blobToDataUrl(blob) {
  return `data:${blob.type || "application/octet-stream"};base64,${arrayBufferToBase64(await blob.arrayBuffer())}`;
}

async function stitchPosterShots(shots) {
  if (shots.length === 1) return shots[0].dataUrl;
  const bitmaps = await Promise.all(shots.map(async (shot) => createImageBitmap(dataUrlToBlob(shot.dataUrl))));
  const columns = 2;
  const cell = 1024;
  const gap = 18;
  const pad = 18;
  const scaled = bitmaps.map((bitmap) => {
    const scale = Math.min(1, cell / bitmap.width);
    return { width: Math.round(bitmap.width * scale), height: Math.round(bitmap.height * scale) };
  });
  const rows = Math.ceil(bitmaps.length / columns);
  const rowHeights = Array.from({ length: rows }, (_, row) => {
    const heights = scaled.slice(row * columns, row * columns + columns).map((item) => item.height);
    return Math.max(...heights, 1);
  });
  const width = pad * 2 + columns * cell + (columns - 1) * gap;
  const height = pad * 2 + rowHeights.reduce((sum, value) => sum + value, 0) + (rows - 1) * gap;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#FFFFFF";
  ctx.fillRect(0, 0, width, height);
  const rowTops = [];
  let rowCursor = pad;
  for (const rowHeight of rowHeights) {
    rowTops.push(rowCursor);
    rowCursor += rowHeight + gap;
  }
  bitmaps.forEach((bitmap, index) => {
    const col = index % columns;
    const row = Math.floor(index / columns);
    const x = pad + col * (cell + gap);
    const cellY = rowTops[row];
    const item = scaled[index];
    ctx.drawImage(bitmap, x + Math.round((cell - item.width) / 2), cellY + Math.round((rowHeights[row] - item.height) / 2), item.width, item.height);
    ctx.fillStyle = "#FF6D0B";
    ctx.beginPath();
    ctx.arc(x + 42, cellY + 42, 30, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#FFFFFF";
    ctx.font = "700 32px Arial, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(String(index + 1), x + 42, cellY + 44);
    bitmap.close?.();
  });
  const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.9 });
  return blobToDataUrl(blob);
}

async function capturePosterShots(mapsUrl, origin, onProgress, state) {
  let tab = null;
  const shots = [];
  try {
    if (state?.cancelled) throw new Error("Đã dừng tạo ảnh tờ rơi.");
    onProgress("Đang mở Google Maps…");
    tab = await chrome.tabs.create({
      url: mapsUrl,
      active: true,
      ...(origin?.windowId != null ? { windowId: origin.windowId, index: origin.index + 1, openerTabId: origin.id } : {}),
    });
    if (tab.windowId != null) chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    await waitForTabLoad(tab.id, 30000);
    await wait(3000);
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["poster-capture.js"] });
    await chrome.tabs.update(tab.id, { active: true });
    if (tab.windowId != null) chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    await wait(600);

    for (const [view, label] of POSTER_VIEWS) {
      if (state?.cancelled) throw new Error("Đã dừng tạo ảnh tờ rơi.");
      const result = await chrome.tabs
        .sendMessage(tab.id, { type: "POSTER_CAPTURE_VIEW", view })
        .catch((error) => ({ ok: false, error: error.message }));
      if (!result?.ok) {
        onProgress(`Không chụp được tab ${label}: ${result?.error || "không thấy tab"}`);
        continue;
      }
      await wait(300);
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
      shots.push({ view, dataUrl });
      onProgress(`Đã chụp ${shots.length}/${POSTER_VIEWS.length}: ${label}`);
      await wait(500);
    }
    if (shots.length === 0) throw new Error("Không chụp được tab nào trên Google Maps của quán.");
    return shots;
  } finally {
    if (tab?.id) {
      try {
        await chrome.tabs.remove(tab.id);
      } catch {
        // tab đã bị đóng
      }
      if (origin?.id != null) chrome.tabs.update(origin.id, { active: true }).catch(() => {});
      if (origin?.windowId != null) chrome.windows.update(origin.windowId, { focused: true }).catch(() => {});
    }
  }
}

async function fetchWithTimeout(url, init = {}, timeoutMs = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchRemoteImageAsDataUrl(url) {
  for (const credentials of ["omit", "include"]) {
    try {
      const response = await fetchWithTimeout(url, { credentials }, 20000);
      if (!response.ok) continue;
      const blob = await response.blob();
      if (!blob.type.startsWith("image/") || blob.size < 500) continue;
      return blobToDataUrl(blob);
    } catch {
      // thử chế độ credentials khác
    }
  }
  return "";
}

const ECHO_GRID = 24;
const ECHO_MAX_DIFF = 0.08;

function posterVisualGrid(bitmap) {
  try {
    const canvas = new OffscreenCanvas(ECHO_GRID, ECHO_GRID);
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, ECHO_GRID, ECHO_GRID);
    ctx.drawImage(bitmap, 0, 0, ECHO_GRID, ECHO_GRID);
    const data = ctx.getImageData(0, 0, ECHO_GRID, ECHO_GRID).data;
    const grid = new Array(ECHO_GRID * ECHO_GRID * 3);
    for (let i = 0, j = 0; i < data.length; i += 4) {
      grid[j++] = data[i];
      grid[j++] = data[i + 1];
      grid[j++] = data[i + 2];
    }
    return grid;
  } catch {
    return null;
  }
}

function posterGridDiff(a, b) {
  if (!a || !b || a.length !== b.length) return 1;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / (a.length * 255);
}

function nearSameAspect(w1, h1, w2, h2) {
  if (!w1 || !h1 || !w2 || !h2) return false;
  const a = w1 / h1;
  const b = w2 / h2;
  return Math.abs(a - b) / Math.max(a, b) <= 0.04;
}

async function assertGeneratedPosterImage(imageDataUrl, collageDataUrl, phoneMockupDataUrl) {
  const inputs = [
    { dataUrl: collageDataUrl, label: "ảnh ghép" },
    { dataUrl: phoneMockupDataUrl, label: "phone mockup" },
  ];
  for (const input of inputs) {
    if (imageDataUrl === input.dataUrl) {
      throw new Error(`ChatGPT trả lại đúng ${input.label} đã gửi thay vì ảnh mới. Kiểm tra tab ChatGPT rồi bấm Thử lại.`);
    }
  }
  try {
    const generated = await createImageBitmap(dataUrlToBlob(imageDataUrl));
    const generatedGrid = posterVisualGrid(generated);
    for (const input of inputs) {
      const source = await createImageBitmap(dataUrlToBlob(input.dataUrl));
      const sameSize = generated.width === source.width && generated.height === source.height;
      // ChatGPT nén/đổi cỡ ảnh đính kèm khi upload → bản sao ảnh ghép/mockup khác kích thước nhưng cùng tỉ lệ + nội dung.
      const sameContent =
        nearSameAspect(generated.width, generated.height, source.width, source.height) &&
        posterGridDiff(generatedGrid, posterVisualGrid(source)) < ECHO_MAX_DIFF;
      source.close?.();
      if (sameSize || sameContent) {
        generated.close?.();
        throw new Error(`Ảnh ChatGPT trả về giống ${input.label} đã gửi (cùng tỉ lệ và nội dung), có vẻ chưa tạo ảnh mới. Kiểm tra tab ChatGPT rồi bấm Thử lại.`);
      }
    }
    generated.close?.();
  } catch (error) {
    if (/giống .* đã gửi|trùng kích thước/.test(error?.message || "")) throw error;
    // không đọc được kích thước thì chỉ dựa vào so khớp dữ liệu ở trên
  }
}

async function runChatGptPoster(collageDataUrl, phoneMockupDataUrl, prompt, origin, onProgress, state) {
  if (state?.cancelled) throw new Error("Đã dừng tạo ảnh tờ rơi.");
  const config = await chrome.storage.local.get("posterChatGptUrl");
  const chatUrl = (typeof config?.posterChatGptUrl === "string" && config.posterChatGptUrl.trim()) || "https://chatgpt.com/";
  onProgress("Đang mở ChatGPT…");
  const tab = await chrome.tabs.create({
    url: chatUrl,
    active: true,
    ...(origin?.windowId != null ? { windowId: origin.windowId, index: origin.index + 1, openerTabId: origin.id } : {}),
  });
  if (state) state.chatTabId = tab.id;
  if (tab.windowId != null) chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  const closeChatTab = async () => {
    if (state) state.chatTabId = null;
    try {
      await chrome.tabs.remove(tab.id);
    } catch {
      // tab đã bị đóng
    }
    if (origin?.id != null) chrome.tabs.update(origin.id, { active: true }).catch(() => {});
    if (origin?.windowId != null) chrome.windows.update(origin.windowId, { focused: true }).catch(() => {});
  };

  try {
    await waitForTabLoad(tab.id, 45000);
    await wait(2500);
    if (state?.cancelled) throw new Error("Đã dừng tạo ảnh tờ rơi.");
    // Hook MAIN world bắt ảnh ở tầng dữ liệu (fetch/XHR/createObjectURL) — không bám cấu trúc HTML của ChatGPT.
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "MAIN", files: ["poster-net-hook.js"] });
    } catch (error) {
      console.warn("[poster] không cài được net hook, vẫn dùng quét ảnh DOM:", error);
    }
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["chatgpt-poster.js"] });
    onProgress("Đang gửi ảnh ghép + phone mockup + prompt cho ChatGPT…");
    const heartbeat = setInterval(() => onProgress("Đang chờ ChatGPT tạo ảnh…"), 15000);
    let response;
    try {
      response = await chrome.tabs
        .sendMessage(tab.id, {
          type: "DIABA_GPT_POSTER",
          prompt,
          images: [
            { dataUrl: collageDataUrl, imageName: "google-maps-collage.jpg" },
            { dataUrl: phoneMockupDataUrl, imageName: "phone-mockup.png" },
          ],
        })
        .catch((error) => ({ ok: false, error: error.message }));
    } finally {
      clearInterval(heartbeat);
    }
    if (state?.cancelled) throw new Error("Đã dừng tạo ảnh tờ rơi.");
    if (!response?.ok || (!response.imageDataUrl && !response.imageUrl)) {
      throw new Error(response?.error || "ChatGPT không trả về ảnh.");
    }
    let imageDataUrl = response.imageDataUrl || "";
    if (!imageDataUrl && response.imageUrl) {
      onProgress("Đang tải ảnh từ ChatGPT…");
      imageDataUrl = await fetchRemoteImageAsDataUrl(response.imageUrl);
    }
    if (!imageDataUrl) throw new Error("Không tải được ảnh ChatGPT trả về.");
    await assertGeneratedPosterImage(imageDataUrl, collageDataUrl, phoneMockupDataUrl);
    onProgress("Đã nhận ảnh phần giữa từ ChatGPT");
    await closeChatTab();
    return imageDataUrl;
  } catch (error) {
    if (state?.cancelled) {
      await closeChatTab();
    } else {
      // Giữ tab ChatGPT mở để còn xem/đăng nhập, nhưng đưa sale về lại Địa Bạ để thấy lỗi và chọn Thử lại / Dùng cách thủ công.
      if (origin?.id != null) chrome.tabs.update(origin.id, { active: true }).catch(() => {});
      if (origin?.windowId != null) chrome.windows.update(origin.windowId, { focused: true }).catch(() => {});
    }
    throw error;
  }
}

async function autoPosterFlow(mapsUrl, prompt, phoneMockupDataUrl, onProgress, origin, state) {
  const shots = await capturePosterShots(mapsUrl, origin, onProgress, state);
  if (state?.cancelled) throw new Error("Đã dừng tạo ảnh tờ rơi.");
  onProgress(`Đang ghép ${shots.length} ảnh chụp Google Maps thành 1 tấm…`);
  const collageDataUrl = await stitchPosterShots(shots);
  const imageDataUrl = await runChatGptPoster(collageDataUrl, phoneMockupDataUrl, prompt, origin, onProgress, state);
  return { ok: true, imageDataUrl, collageDataUrl, shotCount: shots.length, views: shots.map((shot) => shot.view) };
}

function autoPosterWithDeadline(mapsUrl, prompt, phoneMockupDataUrl, onProgress, origin, state) {
  return Promise.race([
    autoPosterFlow(mapsUrl, prompt, phoneMockupDataUrl, onProgress, origin, state),
    wait(POSTER_TIMEOUT_MS).then(() => ({ ok: false, errors: [`Quá ${POSTER_TIMEOUT_MS / 60000} phút chưa tạo xong ảnh tờ rơi.`] })),
  ]);
}

/** Kênh Port riêng cho nút "Tạo ảnh tờ rơi": web gửi link Maps + prompt, extension làm hết rồi trả ảnh. */
chrome.runtime.onConnectExternal.addListener((port) => {
  if (port.name !== "diaba-poster") return;
  let closed = false;
  const state = { cancelled: false, chatTabId: null };
  port.onDisconnect.addListener(() => {
    closed = true;
    state.cancelled = true;
    if (state.chatTabId != null) {
      chrome.tabs.sendMessage(state.chatTabId, { type: "DIABA_GPT_POSTER_CANCEL" }).catch(() => {});
    }
  });
  const post = (msg) => {
    if (!closed) {
      try {
        port.postMessage(msg);
      } catch {
        closed = true;
      }
    }
  };
  port.onMessage.addListener(async (message) => {
    if (message?.type !== "diaba:poster_auto") return;
    if (!isGoogleMapsUrl(message.mapsUrl)) {
      post({ type: "result", ok: false, errors: ["Chỉ nhận link Google Maps."] });
      return;
    }
    if (typeof message.prompt !== "string" || !message.prompt.trim()) {
      post({ type: "result", ok: false, errors: ["Thiếu prompt cho ChatGPT."] });
      return;
    }
    if (typeof message.phoneMockupDataUrl !== "string" || !/^data:image\/(png|jpeg|jpg|webp);base64,/.test(message.phoneMockupDataUrl)) {
      post({ type: "result", ok: false, errors: ["Thiếu phone mockup của quán để gửi ChatGPT."] });
      return;
    }
    try {
      const result = await autoPosterWithDeadline(
        message.mapsUrl,
        message.prompt,
        message.phoneMockupDataUrl,
        (detail) => post({ type: "progress", stage: "poster", detail }),
        port.sender?.tab,
        state
      );
      post({ type: "result", ...result });
    } catch (error) {
      console.error("[poster] auto lỗi:", error);
      post({ type: "result", ok: false, errors: [error?.message || String(error)] });
    }
  });
});
