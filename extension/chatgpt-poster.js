/**
 * Content script trên ChatGPT: nhận ảnh ghép + prompt, đính ảnh vào ô soạn, gửi đi,
 * chờ ChatGPT tạo ảnh rồi trả ảnh về background Địa Bạ.
 */
(() => {
  if (window.__diabaGptPosterLoaded) return;
  window.__diabaGptPosterLoaded = true;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
  let cancelled = false;

  // Ảnh bắt ở tầng dữ liệu từ poster-net-hook.js (MAIN world) — không phụ thuộc HTML của ChatGPT.
  const capturedImages = [];
  let captureSince = 0;
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (!data || data.__diabaPosterImage !== true) return;
    if (!captureSince || Date.now() < captureSince) return;
    if (!(data.buffer instanceof ArrayBuffer) || !/^image\//i.test(data.type || "")) return;
    const blob = new Blob([data.buffer], { type: data.type });
    capturedImages.push({ at: Date.now(), blob, hash: "", width: 0, height: 0, source: data.source || "" });
    if (capturedImages.length > 20) capturedImages.shift();
  });
  const LOGIN_MESSAGE =
    "Chưa đăng nhập ChatGPT trong trình duyệt này. Đăng nhập chatgpt.com rồi bấm Tạo ảnh tờ rơi lại.";

  async function waitFor(check, timeoutMs, stepMs = 250) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (cancelled) throw new Error("Đã dừng tạo ảnh tờ rơi.");
      try {
        const value = check();
        if (value) return value;
      } catch {
        // DOM đang đổi
      }
      await sleep(stepMs);
    }
    return null;
  }

  function dataUrlToBlob(dataUrl) {
    const [meta, body] = String(dataUrl).split(",");
    const mime = (meta.match(/data:([^;]+)/) || [])[1] || "image/jpeg";
    const binary = atob(body || "");
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error("Không đọc được ảnh."));
      reader.readAsDataURL(blob);
    });
  }

  function findComposer() {
    const direct =
      document.querySelector("#prompt-textarea") ||
      document.querySelector('div.ProseMirror[contenteditable="true"]') ||
      document.querySelector('textarea[placeholder]');
    if (direct) return direct;
    const editables = Array.from(document.querySelectorAll('[contenteditable="true"], textarea, [role="textbox"]')).filter((el) => {
      if (el.getAttribute("aria-hidden") === "true") return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 40 && rect.height > 10;
    });
    // Ưu tiên ô soạn gần đáy trang (vị trí khung chat)
    editables.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
    return editables[0] || null;
  }

  function findFileInput() {
    const inputs = Array.from(document.querySelectorAll('input[type="file"]')).filter((el) => !el.disabled);
    return inputs.find((el) => !el.accept || /image/.test(el.accept)) || inputs[0] || null;
  }

  function isShown(el) {
    return Boolean(el && el.getClientRects().length > 0);
  }

  function findSendButton() {
    const direct = document.querySelector('[data-testid="send-button"]');
    if (isShown(direct)) return direct;
    return (
      Array.from(document.querySelectorAll('button, [role="button"]')).find((button) => {
        const label = norm(button.getAttribute("aria-label") || button.innerText || "");
        return isShown(button) && /^(send|send message|gửi|gửi tin nhắn)/i.test(label);
      }) || null
    );
  }

  function findStopButton() {
    const direct = document.querySelector('[data-testid="stop-button"]');
    if (isShown(direct)) return direct;
    return (
      Array.from(document.querySelectorAll('button, [role="button"]')).find((button) =>
        isShown(button) && /^(stop|stop generating|stop streaming|dừng|dừng tạo|dừng phản hồi)/i.test(norm(button.getAttribute("aria-label") || button.innerText || ""))
      ) || null
    );
  }

  const ASSISTANT_SCOPES = '[data-message-author-role="assistant"], [data-message-author-role="tool"]';

  function assistantMessages() {
    return Array.from(document.querySelectorAll(ASSISTANT_SCOPES));
  }

  function assistantText() {
    const messages = assistantMessages();
    const last = messages[messages.length - 1];
    return norm(last?.innerText || "").slice(0, 400);
  }

  // DOM ChatGPT đổi qua các bản UI (2026 bỏ data-message-author-role ở một số bản) → không bám vào role assistant:
  // quét mọi ảnh raster mới, bỏ ảnh trong ô soạn/tin nhắn người dùng, rồi đối chiếu dấu ảnh đã gửi lên.
  const IGNORE_IMG_SELECTOR =
    'form, [contenteditable="true"], [data-testid*="attachment"], [data-message-author-role="user"], [data-testid="user-message"], header, nav, aside, [role="navigation"]';

  async function blobHash(blob) {
    try {
      const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
      return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
    } catch {
      return "";
    }
  }

  // Dấu ảnh thu nhỏ 24×24 trên nền trắng để nhận ra bản sao ảnh đã gửi (ChatGPT nén/đổi cỡ khi upload).
  const GRID = 24;
  const ECHO_ASPECT_TOLERANCE = 0.04;
  const ECHO_MAX_DIFF = 0.08;

  function visualGridFromDrawable(source) {
    try {
      const canvas = document.createElement("canvas");
      canvas.width = GRID;
      canvas.height = GRID;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return null;
      ctx.fillStyle = "#FFFFFF";
      ctx.fillRect(0, 0, GRID, GRID);
      ctx.drawImage(source, 0, 0, GRID, GRID);
      const data = ctx.getImageData(0, 0, GRID, GRID).data;
      const grid = new Array(GRID * GRID * 3);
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

  async function blobVisualGrid(blob) {
    try {
      const bitmap = await createImageBitmap(blob);
      const grid = visualGridFromDrawable(bitmap);
      bitmap.close?.();
      return grid;
    } catch {
      return null;
    }
  }

  function visualDiff(a, b) {
    if (!a || !b || a.length !== b.length) return 1;
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
    return sum / (a.length * 255);
  }

  function nearSameAspect(w1, h1, w2, h2) {
    if (!w1 || !h1 || !w2 || !h2) return false;
    const a = w1 / h1;
    const b = w2 / h2;
    return Math.abs(a - b) / Math.max(a, b) <= ECHO_ASPECT_TOLERANCE;
  }

  function sameVisualContent(item, inputs) {
    return inputs.some(
      (input) =>
        input.grid &&
        item.grid &&
        nearSameAspect(item.width, item.height, input.width, input.height) &&
        visualDiff(input.grid, item.grid) < ECHO_MAX_DIFF
    );
  }

  async function imageFingerprints(images) {
    const out = [];
    for (const image of images) {
      try {
        const blob = dataUrlToBlob(image.dataUrl);
        const hash = await blobHash(blob);
        const bitmap = await createImageBitmap(blob);
        out.push({
          hash,
          width: bitmap.width,
          height: bitmap.height,
          grid: visualGridFromDrawable(bitmap),
        });
        bitmap.close?.();
      } catch {
        // ảnh lỗi thì bỏ qua, vẫn còn chặn theo src
      }
    }
    return out;
  }

  function insideIgnored(img) {
    try {
      return Boolean(img.closest(IGNORE_IMG_SELECTOR));
    } catch {
      return false;
    }
  }

  function newRasterImages(beforeSrcs) {
    return Array.from(document.querySelectorAll("img")).filter((img) => {
      const src = img.currentSrc || img.src || "";
      if (!src || beforeSrcs.has(src)) return false;
      if (!img.complete || img.naturalWidth < 160 || img.naturalHeight < 160) return false;
      if (insideIgnored(img)) return false;
      const rect = img.getBoundingClientRect();
      return rect.width >= 80 && rect.height >= 80;
    });
  }

  /** Chọn ảnh do ChatGPT tạo từ danh sách bắt ở tầng dữ liệu; loại ảnh trùng ảnh người dùng đã gửi lên. */
  async function pickCapturedImage(inputs) {
    let best = null;
    for (const item of capturedImages) {
      if (!item.hash) item.hash = await blobHash(item.blob);
      if (inputs.some((input) => input.hash && input.hash === item.hash)) continue;
      if (!item.width || !item.height) {
        try {
          const bitmap = await createImageBitmap(item.blob);
          item.width = bitmap.width;
          item.height = bitmap.height;
          item.grid = visualGridFromDrawable(bitmap);
          bitmap.close?.();
        } catch {
          continue;
        }
      } else if (!item.grid) {
        item.grid = await blobVisualGrid(item.blob);
      }
      if (item.width < 160 || item.height < 160) continue;
      if (inputs.some((input) => input.width === item.width && input.height === item.height)) continue;
      // ChatGPT nén/đổi cỡ ảnh đính kèm khi upload → bản sao ảnh ghép/mockup có hash và kích thước khác;
      // loại bằng tỉ lệ + nội dung thu nhỏ để không lấy nhầm nó làm ảnh tờ rơi.
      if (sameVisualContent(item, inputs)) continue;
      // Ảnh cuối thường nét/lớn nhất; cùng kích thước thì bản mới nhất (ChatGPT có thể tải ảnh mờ rồi bản rõ).
      const area = item.width * item.height;
      const bestArea = best ? best.width * best.height : 0;
      if (!best || area > bestArea || (area === bestArea && item.at > best.at)) best = item;
    }
    return best;
  }

  /** Ảnh đính kèm người dùng hiện lại trong khung chat (blob URL mới, có thể đã nén/đổi cỡ) → loại bằng kích thước, dấu nội dung hoặc nội dung thu nhỏ. */
  async function isInputEcho(img, inputs) {
    if (!inputs.length) return false;
    if (inputs.some((item) => item.width === img.naturalWidth && item.height === img.naturalHeight)) return true;
    const src = img.currentSrc || img.src || "";
    if (/^(blob:|data:)/.test(src)) {
      try {
        const hash = await blobHash(await (await fetch(src)).blob());
        if (hash && inputs.some((item) => item.hash === hash)) return true;
      } catch {
        // không đọc được blob thì vẫn xét nội dung thu nhỏ bên dưới
      }
    }
    if (!img.__diabaGrid) img.__diabaGrid = visualGridFromDrawable(img) || null;
    if (
      sameVisualContent(
        { width: img.naturalWidth, height: img.naturalHeight, grid: img.__diabaGrid },
        inputs
      )
    ) {
      return true;
    }
    return false;
  }

  function previewCount(beforeSrcs) {
    const fresh = Array.from(document.querySelectorAll("img")).filter((img) => {
      const src = img.currentSrc || img.src || "";
      return !beforeSrcs.has(src) && /^(blob:|data:image)/.test(src) && img.getBoundingClientRect().width > 16;
    }).length;
    const inComposer = document.querySelectorAll('[data-testid*="attachment"] img, [data-testid="composer-attachments"] img').length;
    return Math.max(fresh, inComposer);
  }

  function toFile(image) {
    const blob = dataUrlToBlob(image.dataUrl);
    return new File([blob], image.imageName || "poster-image.jpg", { type: blob.type || "image/jpeg" });
  }

  async function tryAttachFiles(files) {
    const input = findFileInput();
    if (input) {
      try {
        const dt = new DataTransfer();
        files.forEach((file) => dt.items.add(file));
        input.files = dt.files;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      } catch {
        // thử kéo thả bên dưới
      }
    }
    const composer = findComposer();
    if (composer) {
      try {
        const dt = new DataTransfer();
        files.forEach((file) => dt.items.add(file));
        for (const type of ["dragenter", "dragover", "drop"]) {
          composer.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
        }
        return true;
      } catch {
        // hết cách đính ảnh
      }
    }
    return false;
  }

  async function attachImages(images) {
    const files = images.map(toFile);
    const beforeSrcs = new Set(Array.from(document.querySelectorAll("img")).map((img) => img.currentSrc || img.src));

    // Đính cả bộ trong 1 lần (ChatGPT cho chọn nhiều ảnh).
    await tryAttachFiles(files);
    if (await waitFor(() => previewCount(beforeSrcs) >= files.length, 8000, 300)) return true;

    // Có nơi chỉ nhận 1 ảnh mỗi lần → đính lần lượt từng ảnh còn thiếu.
    for (let index = 0; index < files.length; index++) {
      const current = previewCount(beforeSrcs);
      if (current > index) continue;
      await tryAttachFiles([files[index]]);
      const attached = await waitFor(() => previewCount(beforeSrcs) > current, 8000, 300);
      if (!attached) return false;
    }
    return previewCount(beforeSrcs) >= files.length;
  }

  async function fillPrompt(prompt) {
    const composer = await waitFor(findComposer, 25000);
    if (!composer) throw new Error(LOGIN_MESSAGE);
    composer.focus();
    if (composer.tagName === "TEXTAREA") {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(composer, prompt);
      composer.dispatchEvent(new Event("input", { bubbles: true }));
    } else {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(composer);
      selection?.removeAllRanges();
      selection?.addRange(range);
      document.execCommand("delete", false);
      document.execCommand("insertText", false, prompt);
      await sleep(300);
      if (!norm(composer.innerText).includes(prompt.slice(0, 20))) {
        const dt = new DataTransfer();
        dt.setData("text/plain", prompt);
        composer.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
        await sleep(400);
      }
      if (!norm(composer.innerText).includes(prompt.slice(0, 20))) {
        composer.innerText = prompt;
        composer.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: prompt }));
      }
    }
    const filled = await waitFor(() => norm(composer.innerText || composer.value || "").includes(prompt.slice(0, 18)), 6000);
    if (!filled) throw new Error("Không nhập được prompt vào ChatGPT.");
    return composer;
  }

  async function run(prompt, images) {
    const composer = await waitFor(findComposer, 25000);
    if (!composer) throw new Error(LOGIN_MESSAGE);

    const list = Array.from(images || []).filter((item) => item && typeof item.dataUrl === "string" && item.dataUrl);
    if (list.length === 0) throw new Error("Thiếu ảnh để gửi ChatGPT.");
    const attached = await attachImages(list);
    if (!attached) {
      throw new Error("ChatGPT không nhận đủ ảnh đã gửi (cần thấy ảnh ghép và phone mockup trong ô soạn).");
    }

    const filledComposer = await fillPrompt(prompt);
    const sendButton = await waitFor(() => {
      const button = findSendButton();
      return button && !button.disabled && button.getAttribute("aria-disabled") !== "true" ? button : null;
    }, 6000);

    const beforeUserCount = document.querySelectorAll('[data-message-author-role="user"]').length;
    const beforeAssistantCount = assistantMessages().length;
    const inputs = await imageFingerprints(list);
    const beforeSrcs = new Set(Array.from(document.querySelectorAll("img")).map((img) => img.currentSrc || img.src));
    const composerEmpty = () => norm(filledComposer.innerText || filledComposer.value || "") === "";
    const pressEnter = () => {
      filledComposer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      filledComposer.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
    };
    captureSince = Date.now();
    capturedImages.length = 0;
    if (sendButton) sendButton.click();
    else pressEnter();

    const started = await waitFor(() => {
      const userCount = document.querySelectorAll('[data-message-author-role="user"]').length;
      const assistantCount = assistantMessages().length;
      return userCount > beforeUserCount || assistantCount > beforeAssistantCount || findStopButton() || composerEmpty() ? true : null;
    }, sendButton ? 8000 : 500);
    if (!started) {
      // Dự phòng: gửi bằng phím Enter
      pressEnter();
      const retried = await waitFor(() => {
        const userCount = document.querySelectorAll('[data-message-author-role="user"]').length;
        return userCount > beforeUserCount || findStopButton() || composerEmpty() ? true : null;
      }, 6000);
      if (!retried) throw new Error("Không gửi được tin nhắn tới ChatGPT.");
    }

    const deadline = Date.now() + 300000;
    // Ảnh ChatGPT có thể xuất hiện/tải bản mờ NGAY TRONG KHI còn tạo (nút Stop còn hiện).
    // Chỉ trả ảnh khi ChatGPT đã tạo xong: nút Stop biến mất và ảnh cuối đứng yên đủ lâu.
    const SETTLE_MS = 2000;
    let stoppedSince = 0;
    let sawStop = false;
    let finishedKey = "";
    let finishedSince = 0;
    while (Date.now() < deadline) {
      if (cancelled) throw new Error("Đã dừng tạo ảnh tờ rơi.");
      const stop = findStopButton();
      if (stop) sawStop = true;
      let candidate = null;
      const captured = await pickCapturedImage(inputs);
      if (captured) {
        candidate = {
          key: `net:${captured.hash || captured.at}`,
          read: async () => ({ ok: true, imageDataUrl: await blobToDataUrl(captured.blob) }),
        };
      } else {
        const candidates = [];
        for (const img of newRasterImages(beforeSrcs)) {
          if (!(await isInputEcho(img, inputs))) candidates.push(img);
        }
        candidates.sort((a, b) => b.naturalWidth * b.naturalHeight - a.naturalWidth * a.naturalHeight);
        if (candidates.length > 0) {
          const img = candidates[0];
          const srcNow = img.currentSrc || img.src || "";
          candidate = { key: `dom:${srcNow}:${img.naturalWidth}x${img.naturalHeight}`, read: () => extractImage(img) };
        }
      }
      if (stop) {
        finishedKey = "";
        finishedSince = 0;
      } else if (candidate) {
        if (finishedKey !== candidate.key) {
          finishedKey = candidate.key;
          finishedSince = Date.now();
        } else if (Date.now() - finishedSince >= SETTLE_MS) {
          if (findStopButton()) {
            finishedKey = "";
            finishedSince = 0;
          } else {
            const result = await candidate.read();
            if (result.ok) return result;
            if (result.error) throw new Error(result.error);
          }
        }
      } else {
        finishedKey = "";
        finishedSince = 0;
      }
      const hasNewAssistant = assistantMessages().length > beforeAssistantCount;
      if (!stop && (hasNewAssistant || sawStop)) {
        if (!stoppedSince) stoppedSince = Date.now();
        if (Date.now() - stoppedSince > 20000) {
          const text = assistantText();
          throw new Error(text ? `ChatGPT không trả ảnh: ${text.slice(0, 220)}` : "ChatGPT dừng mà không trả ảnh.");
        }
      } else {
        stoppedSince = 0;
      }
      await sleep(1000);
    }
    throw new Error("ChatGPT chưa trả ảnh sau 5 phút.");
  }

  async function fetchWithTimeout(url, init, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function extractImage(img) {
    const src = img.currentSrc || img.src || "";
    if (src.startsWith("data:")) return { ok: true, imageDataUrl: src };
    for (const credentials of ["omit", "include"]) {
      try {
        const response = await fetchWithTimeout(src, { credentials }, 15000);
        if (response.ok) {
          const blob = await response.blob();
          if (blob.size > 500) return { ok: true, imageDataUrl: await blobToDataUrl(blob) };
        }
      } catch {
        // thử cách khác / canvas / để background tải
      }
    }
    try {
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      canvas.getContext("2d").drawImage(img, 0, 0);
      const dataUrl = canvas.toDataURL("image/png");
      if (dataUrl.length > 1200) return { ok: true, imageDataUrl: dataUrl };
    } catch {
      // ảnh khác nguồn không vẽ canvas được
    }
    return { ok: false, imageUrl: src, error: "Không đọc được ảnh ChatGPT trả về." };
  }

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request?.type === "DIABA_GPT_POSTER_CANCEL") {
      cancelled = true;
      sendResponse({ ok: true });
      return false;
    }
    if (request?.type !== "DIABA_GPT_POSTER") return false;
    cancelled = false;
    const images = Array.isArray(request.images)
      ? request.images
      : [{ dataUrl: request.imageDataUrl, imageName: request.imageName }];
    run(request.prompt, images)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  });
})();
