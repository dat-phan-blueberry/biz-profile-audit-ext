/**
 * Content script trên Google Maps cho tờ rơi tự động: bấm lần lượt 4 tab hồ sơ
 * (Tổng quan, Thực đơn, Đánh giá, Giới thiệu) để background chụp màn hình từng tab.
 */
(() => {
  if (window.__diabaPosterCaptureLoaded) return;
  window.__diabaPosterCaptureLoaded = true;

  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
  const VIEW_PATTERNS = {
    overview: /(tổng quan|overview)/i,
    menu: /(thực đơn|menu)/i,
    reviews: /(bài đánh giá|đánh giá|reviews?)/i,
    about: /(giới thiệu|about)/i,
  };
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const placePane = () => document.querySelector('div[role="main"]');

  function findMainTab(view) {
    const list = placePane()?.querySelector('[role="tablist"]');
    const pattern = VIEW_PATTERNS[view];
    if (!list || !pattern) return null;
    return (
      Array.from(list.querySelectorAll('[role="tab"]')).find((tab) =>
        pattern.test(norm(tab.getAttribute("aria-label") || tab.innerText))
      ) || null
    );
  }

  function scrollPaneToTop() {
    const pane = placePane();
    if (!pane) return;
    try {
      if (typeof pane.scrollTo === "function") pane.scrollTo(0, 0);
      pane.scrollTop = 0;
      const scroller = Array.from(pane.querySelectorAll("div")).find(
        (el) => el.scrollHeight > el.clientHeight + 60 && el.clientHeight > 220
      );
      if (scroller) scroller.scrollTop = 0;
    } catch {
      // bỏ qua lỗi cuộn
    }
  }

  async function prepareView(view) {
    for (let i = 0; i < 80; i++) {
      const pane = placePane();
      if (pane && pane.querySelector('[role="tablist"] [role="tab"]')) break;
      await sleep(200);
    }
    const tab = findMainTab(view);
    if (!tab) {
      return { ok: false, error: `Không thấy tab "${view}" trên Google Maps` };
    }
    if (tab.getAttribute("aria-selected") !== "true") {
      tab.click();
      for (let i = 0; i < 35; i++) {
        if (findMainTab(view)?.getAttribute("aria-selected") === "true") break;
        await sleep(200);
      }
    }
    scrollPaneToTop();
    // Chờ Maps vẽ xong nội dung + ảnh của tab trước khi chụp.
    await sleep(1100);
    return {
      ok: true,
      title: norm(findMainTab(view)?.getAttribute("aria-label") || ""),
      url: location.href,
    };
  }

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request?.type !== "POSTER_CAPTURE_VIEW") return false;
    prepareView(request.view)
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  });
})();
