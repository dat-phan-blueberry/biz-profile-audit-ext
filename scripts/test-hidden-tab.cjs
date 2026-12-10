// Hồi quy 10/12/2026: "để nguyên thì nó cũng đơ".
// Tab Google Maps bị ẩn (cửa sổ Chrome bị che kín, sale chuyển sang app khác) thì trình duyệt ngừng vẽ, nên
// diabaWaitVisible phải: (1) nhờ background kéo tab Maps lên đúng một lần, (2) hiện lại thì đọc tiếp,
// (3) ẩn quá lâu thì báo lỗi rõ thay vì treo tới hạn 20 phút của cả phiên.
// Chạy thẳng content.js trong máy ảo Node (không cần trình duyệt):
//   node scripts/test-hidden-tab.cjs
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const source = fs.readFileSync(path.join(__dirname, "../extension/content.js"), "utf8");

function equal(actual, expected, label) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function makeHarness() {
  const sent = [];
  const progress = [];
  const doc = { visibilityState: "hidden" };
  const win = {};
  const chrome = {
    runtime: {
      sendMessage(message, callback) {
        sent.push(message);
        if (message?.type === "diaba:progress") progress.push(message);
        if (callback) callback();
      },
      onMessage: { addListener() {} },
    },
    storage: { local: { get(_keys, cb) { cb({}); } } },
  };
  const sandbox = {
    window: win,
    document: doc,
    chrome,
    setTimeout,
    clearTimeout,
    console,
    Date,
    Promise,
    Map,
    Set,
    JSON,
    RegExp,
    String,
    Number,
    Array,
    Object,
    Error,
    Element: class Element {},
    MutationObserver: class MutationObserver { observe() {} disconnect() {} },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: "content.js" });
  return { sandbox, doc, sent, progress };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
  // 1. Ẩn rồi hiện lại: nhờ background bật tab đúng một lần, rồi đọc tiếp (không ném lỗi).
  {
    const { sandbox, doc, sent } = makeHarness();
    sandbox.PAUSE_NUDGE_MS = 50;
    sandbox.PAUSE_MAX_MS = 4000;
    const waiting = sandbox.diabaWaitVisible("menu");
    await sleep(1300);
    doc.visibilityState = "visible";
    const waitedMs = await waiting;
    equal(sent.filter((m) => m?.type === "diaba:focus").length, 1, "số lần nhờ background bật tab");
    if (!(waitedMs > 0)) throw new Error("phải báo đã chờ một khoảng thời gian");
    console.log("ca 1 OK: nhờ bật tab 1 lần, hiện lại thì đọc tiếp, chờ", waitedMs, "ms");
  }

  // 2. Ẩn mãi: báo lỗi rõ ràng thay vì treo.
  {
    const { sandbox } = makeHarness();
    sandbox.PAUSE_NUDGE_MS = 20;
    sandbox.PAUSE_MAX_MS = 300;
    let caught = null;
    try { await sandbox.diabaWaitVisible("menu"); } catch (error) { caught = error; }
    if (!caught) throw new Error("ẩn quá lâu mà không báo lỗi");
    if (!/bị ẩn quá/.test(caught.message)) throw new Error(`câu lỗi không rõ: ${caught.message}`);
    console.log("ca 2 OK: ẩn quá lâu →", caught.message);
  }

  // 3. Đang hiện thì không chờ, không nhờ bật tab.
  {
    const { sandbox, doc, sent } = makeHarness();
    doc.visibilityState = "visible";
    equal(await sandbox.diabaWaitVisible("menu"), 0, "trang đang hiện thì trả 0");
    equal(sent.filter((m) => m?.type === "diaba:focus").length, 0, "không được nhờ bật tab khi đang hiện");
    console.log("ca 3 OK: trang hiện sẵn thì không chờ");
  }
})().catch((error) => {
  console.error("FAIL:", error.message);
  process.exitCode = 1;
});
