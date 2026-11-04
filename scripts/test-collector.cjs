// NODE_PATH trỏ tới playwright-core đã cài; không gọi Google hoặc AI.
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../extension/content.js'), 'utf8');
const aiSource = fs.readFileSync(path.join(__dirname, '../extension/ai-fallback.js'), 'utf8');
const card = (name, price) => `<article><div class="fontBodyMedium">${name}</div><div class="fontBodySmall">Mô tả ${name}</div><h2>${price}</h2></article>`;
const shell = (tabs, items) => `<div role="main"><div role="tablist"><button role="tab" aria-selected="true">Menu</button></div><div role="tablist">${tabs}</div><div role="region" aria-label="Menu">${items}</div></div>`;
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
  try {
    const page = await browser.newPage();
    const load = async html => {
      await page.setContent(html);
      await page.evaluate('window.__diabaContentLoaded=true;window.__diabaStop={};\n' + source + '\nwindow.__test={collectMenu,menuItemsIn,attributeItems}; reportProgress=()=>{};');
    };
    const prices = ['79 ₫', '1 ₫', '₫2', '0 ₫', '219.000 ₫', '₫219,000', '120k', '$12.50'];
    await load(shell('', prices.map((price, i) => card('Món ' + i, price)).join('')));
    assert.deepEqual(await page.evaluate(() => window.__test.menuItemsIn(document.querySelector('[role=region]')).map(i => i.price)), prices);
    assert.ok((await page.evaluate(() => window.__test.menuItemsIn(document.querySelector('[role=region]')))).every(i => !i.description.includes('₫')));
    console.log('PASS: giữ nguyên giá nhỏ, giá 0, các định dạng tiền; không lẫn giá vào mô tả.');

    await load('<div role="main"><h2>Service options</h2><ul><li><span aria-label="Onsite services not available">Onsite services</span></li><li><span aria-label="High chairs available">High chairs</span></li><li><span aria-label="Không có dịch vụ tại chỗ">Dịch vụ tại chỗ</span></li></ul></div>');
    assert.deepEqual(await page.evaluate(() => window.__test.attributeItems(document.querySelector('[role=main]')).map(i => i.negative)), [true, false, true]);
    console.log('PASS: nhãn âm ở cuối câu tiếng Anh và đầu câu tiếng Việt đều là tiện ích không có.');

    await load(shell('<button role="tab" aria-selected="true">Soup</button><button role="tab">Steak</button>', card('Soup', '79 ₫')));
    await page.evaluate(steak => {
      const tabs = document.querySelectorAll('[role=tablist]')[1];
      tabs.children[1].onclick = () => setTimeout(() => {
        tabs.innerHTML = '<button role="tab" aria-selected="false">Soup</button><button role="tab" aria-selected="true">Steak</button>';
        document.querySelector('[role=region]').innerHTML = steak;
      }, 6500);
    }, card('Steak', '500 ₫'));
    const delayed = await page.evaluate(() => window.__test.collectMenu());
    assert.equal(delayed.ok, true);
    assert.deepEqual(delayed.data.categories.map(c => [c.section, c.items.map(i => i.name)]), [['Soup', ['Soup']], ['Steak', ['Steak']]]);
    console.log('PASS: tải nhóm chậm và thay toàn bộ thanh tab vẫn đọc đúng món, không nhân bản nhóm trước.');

    await load(shell('<button role="tab" aria-selected="true">Soup</button><button role="tab">Never loads</button>', card('Soup', '79 ₫')));
    const incomplete = await page.evaluate(() => window.__test.collectMenu());
    assert.equal(incomplete.ok, false);
    assert.equal(incomplete.data, undefined);
    console.log('PASS: nhóm không tải được không trả thực đơn thiếu như thành công.');

    // Amphora/REDS: hai chai "TERRE FORTI" cùng giá, khác giống nho → là hai món.
    const twin = (desc) => `<article><div class="fontBodyMedium">TERRE FORTI</div><div class="fontBodySmall">${desc}</div><h2>120 ₫</h2></article>`;
    await load(shell('', twin('Sangiovese | Italy') + twin('Merlot | Italy')));
    assert.deepEqual(await page.evaluate(() => window.__test.menuItemsIn(document.querySelector('[role=region]')).map(i => i.description)), ['Sangiovese | Italy', 'Merlot | Italy']);
    console.log('PASS: hai món trùng tên và giá nhưng khác mô tả không bị gộp.');

    // AI dự phòng: thẻ món đánh số, AI trả theo số thẻ. Lượt 1 sót một thẻ và bịa một món → lượt 2 chỉ hỏi thẻ còn thiếu.
    const reds = `<div class="g">${twin('Sangiovese | Italy')}</div><div class="g">${twin('Merlot | Italy')}</div><div class="g"><article><div class="fontBodyMedium">MIOPASSO</div><div>Primitivo</div><h2>900 ₫</h2></article></div><div class="g">WINE LIST</div>`;
    await page.setContent(shell('<button role="tab" aria-selected="false">WHITES</button><button role="tab" aria-selected="true">REDS</button>', reds));
    const ai = await page.evaluate(`window.__diabaContentLoaded=true;window.__diabaStop={};\n${aiSource}\n${source}\nreportProgress=()=>{};
      (async () => {
        const asked = [];
        agentLlm = async (ctx, messages) => {
          const content = messages[1].content;
          asked.push([...content.matchAll(/\\[Món (\\d+)\\]/g)].map(m => Number(m[1])));
          if (asked.length === 1) return { items: [{ index: 1, name: 'TERRE FORTI', price: '120 ₫', description: 'Sangiovese | Italy' }, { index: 3, name: 'BAROLO RISERVA', price: '900 ₫' }] };
          return { items: [{ index: 2, name: 'TERRE FORTI', price: '120 ₫', description: 'Merlot | Italy' }, { index: 3, name: 'MIOPASSO', price: '900 ₫', description: 'Primitivo' }] };
        };
        const ctx = { section: 'menu', progress: () => {}, checkStop: () => {} };
        const out = await agentExtract(ctx, '', 'REDS');
        return { asked, out, state: agentMenuState() };
      })()`);
    assert.deepEqual(ai.state.groups, ['WHITES', 'REDS']);
    assert.equal(ai.state.selected, 'REDS');
    assert.deepEqual(ai.asked, [[1, 2, 3], [2, 3]], 'thẻ tiêu đề không giao cho AI; lượt 2 chỉ gửi thẻ còn thiếu');
    assert.equal(ai.out.__complete, true);
    assert.deepEqual(ai.out.items.map(i => [i.name, i.price, i.description]), [
      ['TERRE FORTI', '120 ₫', 'Sangiovese | Italy'], ['TERRE FORTI', '120 ₫', 'Merlot | Italy'], ['MIOPASSO', '900 ₫', 'Primitivo'],
    ]);
    console.log('PASS: AI dự phòng giữ món trùng tên, loại món bịa, chỉ hỏi lại thẻ còn thiếu.');

    const merged = await page.evaluate(() => {
      const ctx = { section: 'menu', reads: 0, seen: '', menu: new Map() };
      agentMerge(ctx, { items: [{ name: 'TERRE FORTI', price: '120 ₫', description: 'Sangiovese' }, { name: 'TERRE FORTI', price: '120 ₫', description: 'Merlot' }] }, 'REDS');
      return ctx.menu.get('REDS').length;
    });
    assert.equal(merged, 2);
    console.log('PASS: gộp kết quả AI không làm mất món trùng tên.');

    // Vòng lặp production 04/11: còn thiếu một nhóm thì AI read_each lại CẢ danh sách → mỗi vòng đọc lại mọi nhóm tới hết hạn.
    const dish = (name, price) => `<div class="g"><article><div class="fontBodyMedium">${name}</div><div>Mô tả ${name}</div><h2>${price}</h2></article></div>`;
    await page.setContent(shell('<button role="tab" aria-selected="true">WHITES</button><button role="tab" aria-selected="false">REDS</button>', dish('CHABLIS', '150 ₫')));
    await page.evaluate(([w, r]) => {
      const groups = { WHITES: w, REDS: r };
      document.querySelectorAll('[role=tablist]')[1].querySelectorAll('[role=tab]').forEach(tab => tab.addEventListener('click', () => setTimeout(() => {
        document.querySelectorAll('[role=tablist]')[1].querySelectorAll('[role=tab]').forEach(t => t.setAttribute('aria-selected', String(t === tab)));
        document.querySelector('[role=region]').innerHTML = groups[tab.textContent];
      }, 200)));
    }, [dish('CHABLIS', '150 ₫'), dish('MIOPASSO', '900 ₫')]);
    const loop = await page.evaluate(`window.__diabaContentLoaded=true;window.__diabaStop={};\n${aiSource}\n${source}\nreportProgress=()=>{};
      (async () => {
        const extracted = { WHITES: 0, REDS: 0 };
        let steps = 0;
        agentLlm = async (ctx, messages) => {
          const user = messages[messages.length - 1].content;
          if (messages[0].content.includes('[Món N]')) {
            const group = /Nhóm đang hiển thị: (\\w+)/.exec(user)[1];
            extracted[group]++;
            if (group === 'REDS' && extracted.REDS <= 2) return { items: [] };
            const name = group === 'REDS' ? 'MIOPASSO' : 'CHABLIS';
            return { items: [{ index: 1, name, price: group === 'REDS' ? '900 ₫' : '150 ₫' }] };
          }
          steps++;
          const ref = label => new RegExp('\\\\[(e\\\\d+)\\\\][^\\\\n]*"' + label + '"').exec(user)[1];
          return steps > 4 ? { action: 'finish' } : { action: 'read_each', refs: [ref('WHITES'), ref('REDS')], labels: ['WHITES', 'REDS'] };
        };
        const res = await runAiAgent('menu');
        return { ok: res.ok, detail: res.detail, error: res.error, extracted, steps };
      })()`);
    assert.equal(loop.ok, true, loop.error);
    assert.deepEqual(loop.extracted, { WHITES: 1, REDS: 3 }, 'nhóm đã đủ không được đọc lại');
    console.log('PASS: AI chỉ đọc lại nhóm còn thiếu, không lặp lại cả thực đơn.');

    // Script còn tiến triển thì không bị cắt dù tổng thời gian vượt hạn; đứng yên quá hạn thì mới giao AI.
    const deadline = await page.evaluate(async () => {
      const busy = (async () => { for (let i = 0; i < 6; i++) { await wait(500); markProgress('menu'); } return { ok: true }; })();
      const progressing = await withDeadline('menu', busy, 1500, { idle: true });
      const stuck = await withDeadline('attributes', new Promise(() => {}), 1500, { idle: true });
      return { progressing, stuck };
    });
    assert.deepEqual(deadline.progressing, { ok: true });
    assert.equal(deadline.stuck.timedOut, true);
    console.log('PASS: script còn đọc thêm được thì không bị cắt giữa chừng; đứng yên quá hạn mới chuyển AI.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
