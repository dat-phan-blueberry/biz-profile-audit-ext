/**
 * Content script chạy trên trang Google Maps (https://www.google.com/maps/*)
 * Thu thập các mục còn thiếu: Menu (chữ), Tiện ích (About), Giờ đặc biệt (Special Hours).
 * Sử dụng kiến trúc lai: Script cố định -> fallback AI (ai-fallback.js) khi script gãy.
 *
 * Cấu trúc DOM đã đối chiếu trên Maps đăng nhập (2026-10-22):
 * - Panel quán: div[role="main"]; tab chính nằm trong [role="tablist"] đầu tiên (Tổng quan, Thực đơn, Bài đánh giá, Giới thiệu).
 * - Thực đơn: [role="tablist"] thứ hai là các nhóm món (tab đầu "Tổng quan" bỏ qua); món nằm trong [role="region"][aria-label="Menu"],
 *   mỗi món: tên .fontBodyMedium, mô tả .fontBodySmall, giá trong h2 (có thể không có giá).
 * - Giới thiệu: mỗi nhóm một h2, mỗi tiện ích là li > span[aria-label="Có …" | "Không có …"].
 * - Giờ: bảng <table> 7 ngày; ngày lễ sắp tới hiện kèm tên lễ / "giờ có thể khác".
 */

// runAiAgent do ai-fallback.js cung cấp (nạp trước file này trong cùng isolated world).
// Script ở đây chỉ là đường tắt: lỗi / ra 0 → needsAi; kết luận "không có" → verify (AI kiểm lại).

// Tiện ích chờ thời gian
var wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Trang ẩn (tab nền, cửa sổ Maps bị che kín/thu nhỏ) thì trình duyệt ngừng vẽ: bấm nhóm món không đổi nội dung,
 * script báo "chưa tải xong" còn AI bấm lặp mãi (tái hiện trên Chrome thật 04/11). Tạm dừng tới khi hiện lại —
 * không tính vào hạn, không gọi AI, không đọc trang đứng hình. Trả về số ms đã chờ.
 *
 * 10/12: để nguyên không ai nhìn thì tab Maps bị che kín (sale chuyển sang app khác), trình duyệt coi là ẩn và
 * lần chờ này không bao giờ kết thúc — nhìn như treo. Giờ tự nhờ background kéo tab Maps lên một lần, và ẩn
 * quá lâu thì báo lỗi rõ ràng thay vì treo tới hạn 20 phút của cả phiên.
 */
var PAUSE_NUDGE_MS = 1500; // ẩn tới mức này thì nhờ background bật tab Maps lên
var PAUSE_MAX_MS = 45000; // ẩn liên tục quá lâu → báo lỗi, không treo

async function diabaWaitVisible(section) {
  if (document.visibilityState !== "hidden") return 0;
  const t0 = Date.now();
  let nudged = false;
  let reportedAt = 0;
  reportProgress(section, "running", "Tạm dừng: tab Google Maps đang bị ẩn. Đang tự bật lại tab Maps…");
  while (document.visibilityState === "hidden" && !window.__diabaStop?.[section] && !window.__diabaStop?.[`ai:${section}`]) {
    const waited = Date.now() - t0;
    if (waited >= PAUSE_MAX_MS) {
      throw new Error(
        `Tab Google Maps bị ẩn quá ${Math.round(PAUSE_MAX_MS / 1000)}s nên trình duyệt ngừng đọc trang. Giữ cửa sổ Chrome ở trước mặt rồi thu thập lại.`,
      );
    }
    if (!nudged && waited >= PAUSE_NUDGE_MS) {
      nudged = true;
      try { chrome.runtime.sendMessage({ type: "diaba:focus" }); } catch { /* background đã đóng */ }
    }
    if (waited - reportedAt >= 5000) {
      reportedAt = waited;
      reportProgress(section, "running", `Tạm dừng ${Math.round(waited / 1000)}s: tab Google Maps đang bị ẩn. Mở lại tab Maps (hoặc để cửa sổ Chrome ở trước mặt) thì đọc tiếp.`);
    }
    markProgress(section);
    await wait(1000);
  }
  await wait(1000); // để Maps vẽ lại nội dung
  reportProgress(section, "running", "Tab Google Maps đã hiện lại, đọc tiếp…");
  return Date.now() - t0;
}

/** Chờ điều kiện đúng (poll 200ms), hết hạn trả về false. Thời gian trang bị ẩn không tính vào hạn. */
var waitFor = async (check, timeoutMs) => {
  let end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (document.visibilityState === "hidden") { end += await diabaWaitVisible(window.__diabaSection || "menu"); continue; }
    try { if (check()) return true; } catch { /* DOM đang đổi */ }
    await wait(200);
  }
  return false;
};

var norm = (s) => (s || "").replace(/\s+/g, " ").trim();
// Giá theo locale tài khoản: "219.000 ₫", "₫219,000", "từ 99.000 đ", "120k", "$12.50".
var MENU_PRICE_RE = /^(?:từ\s*|from\s*)?(?:₫\s*\d+(?:[.,]\d+)*(?:\s*[-–]\s*₫?\s*\d+(?:[.,]\d+)*)?|\d+(?:[.,]\d+)*(?:\s*[-–]\s*\d+(?:[.,]\d+)*)?\s*(?:₫|đ|vnđ|vnd)|\d+(?:[.,]\d+)?\s*k|(?:US)?\$\s*\d+(?:[.,]\d{1,2})?)$/i;

var placePane = () => document.querySelector('div[role="main"]');

/** Chờ panel quán và thanh tab chính xuất hiện (Maps là SPA, tải chậm). */
async function waitForPlace() {
  await waitFor(() => placePane()?.querySelector('[role="tablist"] [role="tab"]'), 12000);
  return placePane();
}

/** Tab chính của panel quán theo tên (aria-label có dạng "Giới thiệu về <tên quán>"). */
function findMainTab(regex) {
  const list = placePane()?.querySelector('[role="tablist"]');
  if (!list) return null;
  return Array.from(list.querySelectorAll('[role="tab"]')).find((t) => regex.test(norm(t.getAttribute("aria-label") || t.innerText))) || null;
}

async function openMainTab(regex) {
  const tab = findMainTab(regex);
  if (!tab) return null;
  if (tab.getAttribute("aria-selected") !== "true") {
    tab.click();
    // Maps có thể vẽ lại cả thanh tab → tìm lại tab theo tên thay vì giữ phần tử cũ.
    await waitFor(() => findMainTab(regex)?.getAttribute("aria-selected") === "true", 5000);
  }
  await wait(600);
  return findMainTab(regex) || tab;
}

/**
 * Tóm tắt cấu trúc panel khi một mục đọc lỗi (không lấy dữ liệu cá nhân, chỉ nội dung công khai của hồ sơ):
 * web hiện nút "Sao chép chẩn đoán" để dev sửa script đúng chỗ.
 */
function diagnose(section) {
  const main = placePane();
  if (!main) return { section, url: location.pathname.slice(0, 80), lang: document.documentElement.lang, error: "không có div[role=main]" };
  const uniq = (arr, n) => [...new Set(arr.filter(Boolean))].slice(0, n);
  return {
    section,
    url: location.pathname.slice(0, 80),
    lang: document.documentElement.lang,
    tabs: Array.from(main.querySelectorAll('[role="tab"]')).slice(0, 20).map((t) => `${norm(t.getAttribute("aria-label") || t.innerText).slice(0, 40)}${t.getAttribute("aria-selected") === "true" ? " *" : ""}`),
    headings: uniq(Array.from(main.querySelectorAll('h1, h2, h3, [role="heading"]')).map((h) => norm(h.textContent).slice(0, 50)), 20),
    regions: uniq(Array.from(main.querySelectorAll('[role="region"]')).map((r) => r.getAttribute("aria-label")), 10),
    li: main.querySelectorAll("li").length,
    liWithAria: Array.from(main.querySelectorAll("li")).filter((li) => li.querySelector("[aria-label]")).length,
    aria: uniq(Array.from(main.querySelectorAll("[aria-label]")).map((e) => `${e.tagName.toLowerCase()}:${norm(e.getAttribute("aria-label")).slice(0, 60)}`), 30),
    text: norm(main.innerText).slice(0, 600),
  };
}

/** Đọc các thẻ món trong vùng menu: neo theo tên món (hoặc theo giá nếu không có tên), leo lên tới khung chỉ chứa đúng một món. */
function menuItemsIn(region) {
  if (!region) return [];
  const isPrice = (el) => MENU_PRICE_RE.test(norm(el.textContent));
  let anchors = Array.from(region.querySelectorAll(".fontBodyMedium")).filter((el) => !el.closest("h2") && norm(el.textContent) && !isPrice(el));
  anchors = anchors.filter((a) => !anchors.some((o) => o !== a && o.contains(a)));
  if (!anchors.length) anchors = Array.from(region.querySelectorAll("*")).filter((el) => el.children.length === 0 && isPrice(el));
  const cards = [];
  for (const a of anchors) {
    let card = a;
    while (card.parentElement && card.parentElement !== region && anchors.filter((o) => card.parentElement.contains(o)).length === 1) card = card.parentElement;
    if (!cards.includes(card)) cards.push(card);
  }
  const items = [];
  for (const card of cards) {
    const priceEl = Array.from(card.querySelectorAll("*")).find((el) => el.children.length === 0 && isPrice(el));
    const price = priceEl ? norm(priceEl.textContent) : "";
    const nameEl = anchors.find((a) => card.contains(a) && !isPrice(a));
    const lines = (card.innerText || "").split("\n").map(norm).filter(Boolean).filter((l) => l !== price);
    const name = nameEl ? norm(nameEl.textContent) : lines[0] || "";
    const description = lines.filter((l) => l !== name).join(" ");
    // Hai món khác nhau có thể trùng tên và giá (vd: cùng nhãn rượu, khác giống nho) → so cả mô tả.
    if (name && !items.some((it) => it.name === name && it.price === price && it.description === description)) items.push({ name, description, price });
  }
  return items;
}

var menuRegion = (main) =>
  main?.querySelector('[role="region"][aria-label="Menu"], [role="region"][aria-label="Thực đơn"]') ||
  Array.from(main?.querySelectorAll('[role="region"]') || []).find((r) => /menu|thực đơn/i.test(r.getAttribute("aria-label") || ""));

function menuTabs() {
  const lists = Array.from(placePane()?.querySelectorAll('[role="tablist"]') || []);
  return lists.length > 1 ? Array.from(lists[lists.length - 1].querySelectorAll('[role="tab"]'))
    .filter(c => !/^(tổng\s*quan|overview)$/i.test(norm(c.getAttribute("aria-label") || c.innerText))) : [];
}

/** Đọc cả vùng cuộn; chỉ nhận sau khi nội dung ổn định và đã tới cuối nhóm. */
async function readMenuGroup(section) {
  const findTab = () => menuTabs().find(c => norm(c.getAttribute("aria-label") || c.innerText) === section);
  const previous = norm(menuRegion(placePane())?.innerText);
  const changed = findTab()?.getAttribute("aria-selected") !== "true";
  if (changed) findTab()?.click();
  const ready = await waitFor(() => {
    if (window.__diabaStop?.menu) return true;
    return findTab()?.getAttribute("aria-selected") === "true" && menuRegion(placePane())
      && (!changed || norm(menuRegion(placePane())?.innerText) !== previous);
  }, 12000);
  if (!ready || window.__diabaStop?.menu) throw new Error(`Chưa tải xong nhóm ${section}`);
  const items = new Map();
  let end = Date.now() + 20000;
  let stableBottom = 0;
  let signature = "";
  const region = menuRegion(placePane());
  region.scrollTop = 0;
  while (Date.now() < end && !window.__diabaStop?.menu) {
    await wait(400);
    if (document.visibilityState === "hidden") { end += await diabaWaitVisible("menu"); continue; }
    const current = menuRegion(placePane());
    if (!current || findTab()?.getAttribute("aria-selected") !== "true") throw new Error(`Nhóm ${section} đã thay đổi khi đang đọc`);
    const read = menuItemsIn(current);
    const before = items.size;
    for (const item of read) items.set(JSON.stringify([item.name, item.price, item.description]), item);
    if (items.size > before) markProgress("menu");
    const nextSignature = JSON.stringify(read);
    const bottom = current.scrollTop + current.clientHeight >= current.scrollHeight - 2;
    stableBottom = bottom && nextSignature === signature ? stableBottom + 1 : 0;
    if (stableBottom >= 2 && items.size) return [...items.values()];
    signature = nextSignature;
    if (!bottom) current.scrollTop += Math.max(200, current.clientHeight * 0.8);
  }
  throw new Error(`Chưa đọc hết nhóm ${section}`);
}

/**
 * Thu thập thực đơn dạng chữ (Menu)
 */
async function collectMenu() {
  const steps = [];
  try {
    let main = await waitForPlace();
    if (!main) return { ok: false, source: "script", error: "Không mở được hồ sơ quán trên Maps", steps };
    const tab = await openMainTab(/^(thực\s*đơn|menu)\b/i);
    main = placePane() || main;
    if (!tab) {
      return { ok: true, verify: true, source: "script", data: { categories: [], noTextMenu: true }, detail: "Hồ sơ không có tab Thực đơn", steps };
    }
    steps.push({ action: "click_tab", label: "Thực đơn" });

    // Thanh nhóm món tải sau tab chính; không đọc trạng thái đang dựng như thực đơn rỗng.
    await waitFor(() => window.__diabaStop?.menu || menuTabs().length > 0
      || menuItemsIn(menuRegion(placePane())).some(item => item.price), 12000);
    if (window.__diabaStop?.menu) throw new Error("Chưa tải xong thực đơn");
    const chips = menuTabs().map(c => norm(c.getAttribute("aria-label") || c.innerText));
    const categories = [];

    if (chips.length) {
      for (let i = 0; i < chips.length; i++) {
        if (window.__diabaStop?.menu) throw new Error("Chưa đọc hết thực đơn");
        const section = chips[i];
        reportProgress("menu", "running", `Đọc nhóm ${i + 1}/${chips.length}: ${section}`);
        const items = await readMenuGroup(section);
        markProgress("menu");
        steps.push({ action: "read_menu_section", section, items: items.length });
        if (items.length) categories.push({ section, items });
      }
    } else {
      // Không có nhóm món: chỉ nhận món có giá — phần "Điểm nổi bật" (chỉ tên món) và thẻ link menu ngoài không phải menu chữ.
      const items = menuItemsIn(menuRegion(placePane() || main)).filter((it) => it.price);
      if (items.length) categories.push({ section: "Thực đơn", items });
    }

    if (categories.length) {
      const items = categories.reduce((n, c) => n + c.items.length, 0);
      const priced = categories.reduce((n, c) => n + c.items.filter((it) => it.price).length, 0);
      // Báo rõ khi có nhóm món không đọc được (trang đổi giữa chừng / hết giờ) để không coi menu thiếu là đủ.
      const groups = chips.length ? `${categories.length}/${chips.length} nhóm` : `${categories.length} nhóm`;
      return { ok: true, source: "script", data: { categories, menuPhotosOnly: false }, detail: `${items} món trong ${groups}, ${priced} món có giá`, steps };
    }

    if (chips.length) {
      // Có nhóm món mà không đọc được món nào → giao diện đổi, giao cho AI agent.
      return { ok: false, needsAi: true, source: "script", error: `Có ${chips.length} nhóm món nhưng script không đọc được món`, steps, diag: diagnose("menu") };
    }

    // Tab Thực đơn chỉ có món nổi bật / ảnh / link menu ngoài: hồ sơ không có menu chữ.
    const labels = Array.from(main.querySelectorAll("[aria-label]")).map((e) => e.getAttribute("aria-label") || "").join(" | ");
    const hasLink = /liên kết menu|menu link/i.test(labels);
    return {
      ok: true,
      verify: true,
      source: "script",
      data: { categories: [], menuPhotosOnly: false, noTextMenu: true },
      detail: hasLink ? "Không có menu chữ trên Maps (chỉ có món nổi bật + link menu ngoài)" : "Không có menu chữ trên Maps (chỉ có món nổi bật/ảnh)",
      steps,
    };
  } catch (err) {
    return { ok: false, source: "script", error: err.message, steps };
  }
}

/** h2 gần nhất đứng trước phần tử (tên nhóm tiện ích). */
function headingBefore(el, main) {
  let found = "";
  for (const h of main.querySelectorAll("h2")) {
    if (h.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) found = norm(h.textContent);
    else break;
  }
  return found;
}

// aria-label của tiện ích trên Maps: "Có …", "Không có …", "Phục vụ …", "Bán …", "Chấp nhận …" (hoặc tiếng Anh "Has …", "No …", "Serves …").
var ATTR_ARIA_RE = /^(có|không|chưa|phục vụ|bán|chấp nhận|nhận|cho phép|thích hợp|phù hợp|dành cho|has|have|no|not|serves|accepts|offers|doesn't|does not|good for|free|paid)\b/i;
var ATTR_NEGATIVE_RE = /^(không|chưa|no|not|doesn['’]t|does not)\b|\b(?:not available|unavailable)\s*$/i;

/** Danh sách tiện ích trên tab Giới thiệu: ưu tiên li > [aria-label]; giao diện khác thì quét mọi [aria-label] dạng "Có …/Không có …". */
function attributeItems(main) {
  const out = [];
  const seen = new Set();
  const add = (el, aria, label) => {
    if (!aria || !label || label.length > 80) return;
    const group = headingBefore(el, main);
    const key = `${group}|${label}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ group, label, negative: ATTR_NEGATIVE_RE.test(aria) });
  };
  for (const li of main.querySelectorAll("li")) {
    const span = li.querySelector("[aria-label]");
    add(li, norm(span?.getAttribute("aria-label")), norm(span?.textContent));
  }
  if (out.length) return out;
  for (const el of main.querySelectorAll("[aria-label]")) {
    if (el.closest('button, a, [role="tab"], [role="button"], [role="link"]')) continue;
    const aria = norm(el.getAttribute("aria-label"));
    if (!ATTR_ARIA_RE.test(aria)) continue;
    add(el, aria, norm(el.textContent) || aria);
  }
  return out;
}

/**
 * Thu thập tiện ích & dịch vụ (Attributes từ tab About / Giới thiệu)
 */
async function collectAttributes() {
  const steps = [];
  try {
    if (!(await waitForPlace())) return { ok: false, source: "script", error: "Không mở được hồ sơ quán trên Maps", steps, diag: diagnose("attributes") };
    const tab = await openMainTab(/^(giới\s*thiệu|about)\b/i);
    if (!tab) return { ok: true, verify: true, source: "script", data: { available: [], unavailable: [] }, detail: "Hồ sơ không có tab Giới thiệu", steps };
    steps.push({ action: "click_tab", label: "Giới thiệu" });

    // Chờ nội dung tab thật sự xuất hiện (máy chậm / sau nhiều thao tác Maps tải chậm), luôn đọc panel mới nhất.
    let items = [];
    await waitFor(() => (items = attributeItems(placePane())).length > 0, 10000);
    steps.push({ action: "read_attributes", items: items.length });

    if (items.length) {
      return {
        ok: true,
        source: "script",
        data: {
          available: items.filter((i) => !i.negative).map(({ group, label }) => ({ group, label })),
          unavailable: items.filter((i) => i.negative).map(({ group, label }) => ({ group, label })),
        },
        steps,
      };
    }

    return { ok: false, needsAi: true, source: "script", error: "Script không đọc được tiện ích ở tab Giới thiệu", steps, diag: diagnose("attributes") };
  } catch (err) {
    return { ok: false, source: "script", error: err.message, steps, diag: diagnose("attributes") };
  }
}

/**
 * Thu thập Giờ đặc biệt (Special hours / Holiday hours)
 * Maps chỉ hiện giờ lễ của các ngày lễ sắp tới trong bảng giờ 7 ngày — không thấy không có nghĩa là quán không khai báo.
 */
async function collectSpecialHours() {
  const steps = [];
  try {
    const main = await waitForPlace();
    if (!main) return { ok: false, source: "script", error: "Không mở được hồ sơ quán trên Maps", steps };
    await openMainTab(/^(tổng\s*quan|overview)\b/i);
    await waitFor(() => placePane()?.querySelector("table"), 5000);
    const table = placePane()?.querySelector("table");
    if (!table) {
      return { ok: true, verify: true, source: "script", data: [], detail: "Hồ sơ không có bảng giờ mở cửa", steps };
    }
    const specialHours = [];
    for (const tr of table.querySelectorAll("tr")) {
      const cells = Array.from(tr.querySelectorAll("td, th")).map((c) => norm(c.textContent)).filter(Boolean);
      const line = cells.join(": ");
      if (/\(|có thể khác|might differ|giờ lễ|ngày lễ|holiday|tết|giáng sinh/i.test(line) && !specialHours.includes(line)) specialHours.push(line);
    }
    steps.push({ action: "read_hours_table", rows: table.querySelectorAll("tr").length, special: specialHours.length });
    return {
      ok: true,
      source: "script",
      data: specialHours,
      detail: specialHours.length ? undefined : "Tuần này không có ngày lễ trong bảng giờ (Maps chỉ hiện giờ lễ sắp tới)",
      steps,
    };
  } catch (err) {
    return { ok: false, source: "script", error: err.message, steps };
  }
}

/**
 * Lắng nghe thông điệp từ background hoặc popup
 */
// Báo tiến trình từng mục về background → web (hiện checklist khi thu thập).
var reportProgress = (section, status, detail, diag) => {
  try { chrome.runtime.sendMessage({ type: "diaba:progress", section, status, detail, diag }); } catch { /* background đã đóng */ }
};
// Hạn của script (đường tắt) tính theo lúc ĐỨNG YÊN: còn đọc thêm được nhóm/món thì chưa cắt —
// thực đơn nhiều nhóm trên máy/mạng chậm không bị bỏ dở rồi bắt AI làm lại từ đầu. Hết hạn thì giao cho AI agent.
var SECTION_TIMEOUT_MS = { menu: 90000, attributes: 40000, special_hours: 30000 };
// Chặn treo tuyệt đối của script dù vẫn báo tiến triển.
var SCRIPT_MAX_MS = 10 * 60000;
// Hạn của AI agent mỗi mục (gồm cả thời gian chờ quota theo phút). Chỉ để chặn treo vô hạn.
var AGENT_BUDGET_MS = { menu: 10 * 60000, attributes: 5 * 60000, special_hours: 4 * 60000 };
var markProgress = (section) => { window.__diabaProgressAt = { ...(window.__diabaProgressAt || {}), [section]: Date.now() }; };
var withDeadline = async (stopKey, promise, ms, { idle = false } = {}) => {
  let timer;
  const started = Date.now();
  try {
    return await Promise.race([promise, new Promise(resolve => {
      const check = () => {
        const last = idle ? Math.max(started, window.__diabaProgressAt?.[stopKey] || 0) : started;
        const left = Math.min(last + ms, idle ? started + SCRIPT_MAX_MS : Infinity) - Date.now();
        if (left > 0) { timer = setTimeout(check, Math.min(left, 1000)); return; }
        window.__diabaStop = { ...(window.__diabaStop || {}), [stopKey]: true };
        resolve({ ok: false, timedOut: true, error: idle ? `Quá ${Math.round(ms / 1000)}s không đọc thêm được` : `Quá ${Math.round(ms / 1000)}s chưa xong` });
      };
      check();
    })]);
  } finally { clearTimeout(timer); }
};

/** Script trước; script lỗi / ra 0 / hết giờ → AI agent làm; script kết luận "không có" → AI kiểm lại. */
async function collectSection(section, collect) {
  window.__diabaSection = section;
  // Options "Kiểm thử AI": bỏ qua script để kiểm AI agent tự làm được (Google đổi giao diện).
  const forceAi = await new Promise((r) => { try { chrome.storage.local.get("forceAi", (v) => r(!!v?.forceAi)); } catch { r(false); } });
  reportProgress(section, "running", forceAi ? "Kiểm thử AI: bỏ qua script…" : "Script đang đọc trang…");
  const script = forceAi
    ? { ok: false, needsAi: true, error: "kiểm thử AI (script bị tắt)", steps: [] }
    : await withDeadline(section, collect(), SECTION_TIMEOUT_MS[section], { idle: true });
  const scriptOk = script.ok && script.data && !script.needsAi;
  if (scriptOk && !script.verify) return script;
  if (typeof runAiAgent !== "function") return scriptOk ? script : { ...script, diag: script.diag || diagnose(section) };

  reportProgress(section, "running", scriptOk
    ? `Script kết luận "${script.detail}" — AI kiểm tra lại…`
    : `Script không đọc được (${script.error || "không rõ"}) — AI tự làm…`);
  const ai = await withDeadline(`ai:${section}`, runAiAgent(section, scriptOk ? { verifyClaim: script.detail } : { hint: script.error }), AGENT_BUDGET_MS[section]);
  if (ai.ok && ai.data) return { ...ai, steps: [...(script.steps || []), ...(ai.steps || [])] };
  // AI không làm được (hết quota ngày / cấu hình sai / hết giờ): giữ kết luận của script nếu có, ghi rõ chưa được AI kiểm.
  if (scriptOk) return { ...script, detail: `${script.detail} (AI chưa kiểm được: ${ai.error})` };
  return { ok: false, source: "ai", error: `Script: ${script.error || "lỗi"}; AI: ${ai.error}`, steps: [...(script.steps || []), ...(ai.steps || [])], diag: script.diag || diagnose(section) };
}
var summarize = (section, data, source) => {
  const via = source === "ai" ? " (AI)" : "";
  if (section === "menu") {
    const items = (data.categories || []).flatMap((c) => c.items || []);
    if (!items.length && data.menuPhotosOnly) return `Chỉ có ảnh thực đơn, không có menu chữ${via}`;
    if (!items.length) return `Không có menu chữ trên Maps${via}`;
    const priced = items.filter((it) => it.price).length;
    return `${items.length} món trong ${(data.categories || []).length} nhóm, ${priced} món có giá${via}`;
  }
  if (section === "attributes") return `${(data.available || []).length} có, ${(data.unavailable || []).length} không có${via}`;
  return `${(data || []).length} mốc giờ đặc biệt${via}`;
};

if (!window.__diabaContentLoaded) {
window.__diabaContentLoaded = true;
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.type === "COLLECT_DATA") {
    const missing = request.missing || ["menu", "attributes", "special_hours"];
    window.__diabaStop = {};

    (async () => {
      const data = {};
      const steps = [];
      const errors = [];
      const sections = [
        ["menu", collectMenu, "Menu"],
        ["attributes", collectAttributes, "Attributes"],
        ["special_hours", collectSpecialHours, "Special Hours"],
      ];

      for (const [section, collect, label] of sections) {
        if (!missing.includes(section)) continue;
        const res = await collectSection(section, collect);
        if (res.ok && res.data) {
          if (section === "menu") data.menu = { ...res.data, source: res.source };
          else if (section === "attributes") data.attributes = { ...res.data, source: res.source };
          else { data.special_hours = res.data; data.special_hours_source = res.source; }
          reportProgress(section, "done", res.detail || summarize(section, res.data, res.source));
        } else {
          errors.push(`${label}: ${res.error || "không lấy được"}`);
          reportProgress(section, "failed", res.error || "Không lấy được", res.diag || diagnose(section));
        }
        if (res.steps) steps.push(...res.steps);
      }

      sendResponse({
        ok: errors.length === 0 || Object.keys(data).length > 0,
        data,
        steps,
        errors,
      });
    })();

    return true; // Giữ kết nối async
  }
});
}
