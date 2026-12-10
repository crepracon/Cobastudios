#!/usr/bin/env node
// Smoke test for the Walk-ins tab (v44) in a headless window (jsdom).
//   NODE_PATH=/path/to/node_modules node tools/smoke-walkin.js [index.html]
// Needs jsdom (npm install jsdom in any scratch folder, then point NODE_PATH at it).
// Covers: menu built from the price tables, tap to add / tap again for one more, quantity breaks,
// 2-sided = double, a typed price survives quantity changes, custom item, HST totals, remove,
// receipt print (v49: laid out like the Coba Studios invoice, logo, Sold to, totals, tax summary;
// receipt-only layout on, then off; never reused by another tab's print), receipt
// details saved on the device, copy as text (clipboard and fallback), New sale, and a sale saved with
// Save estimate reopening at its rung-up prices. v48: every price is 3 x the market-based one. Plain ASCII only.
const fs = require('fs'), path = require('path');
const { JSDOM } = require('jsdom');
const SRC = process.argv[2] || path.resolve(__dirname, '..', 'index.html');
const HTML = fs.readFileSync(SRC, 'utf8');
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL: ' + m); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function openWin() {
  const errs = [], prints = [];
  const dom = new JSDOM(HTML, {
    runScripts: 'dangerously', url: 'https://crepracon.github.io/Cobastudios/', pretendToBeVisual: true,
    beforeParse(w) {
      w.addEventListener('error', e => errs.push(String(e.message)));
      w.console.error = function () { const s = Array.prototype.map.call(arguments, String).join(' '); if (!/cloud init failed/.test(s)) errs.push(s); };
      w.console.warn = function () {};
      w.scrollTo = () => {};
      w.print = () => { prints.push(w.document.body.classList.contains('w-printing')); };
      w.URL.createObjectURL = () => 'blob:x'; w.URL.revokeObjectURL = () => {};
    }
  });
  const w = dom.window;
  return { w, errs, prints, $: id => w.document.getElementById(id), set: (id, v) => { w.document.getElementById(id).value = v; } };
}
const lines = X => X.w.eval('wLines.slice()');
const val = (X, id, f) => X.$(id + '-' + f).value;
const typeQty = (X, id, q) => { X.set(id + '-q', q); X.w.wQty(id); };

(async () => {
  const A = openWin();
  await sleep(80);
  const tabs = Array.from(A.w.document.querySelectorAll('.tab-btn')).map(b => b.textContent.trim());
  ok(tabs.length === 8 && /Walk-ins/.test(tabs[0]) && /Paper/.test(tabs[1]) && /Inventory/.test(tabs[6]) && /Jobs/.test(tabs[7]), 'v48: Walk-ins first, Jobs last: ' + tabs.join(' | '));
  ok(A.w.eval('currentTab') === 'paper' && /Paper/.test(A.w.document.querySelector('.tab-btn.active').textContent) && A.w.document.querySelectorAll('.tab-btn.active').length === 1 && A.$('panel-paper').classList.contains('active'), 'the app still opens on Paper');
  A.w.switchTabByName('walkin');
  ok(A.w.eval('currentTab') === 'walkin' && /Walk-ins/.test(A.w.document.querySelector('.tab-btn.active').textContent), 'Walk-ins tab opens');
  A.w.switchTabByName('jobs');
  ok(A.w.eval('currentTab') === 'jobs' && A.$('panel-jobs').classList.contains('active') && /Jobs/.test(A.w.document.querySelector('.tab-btn.active').textContent), 'Jobs tab (last) opens');
  A.w.switchTabByName('walkin');

  // ---------- menu ----------
  const pb = Array.from(A.w.document.querySelectorAll('#w-copy-body .w-pbtn')).map(b => b.textContent);
  ok(pb.length === 12, '12 copy buttons (3 sizes x B&W/colour x 1/2-sided): ' + pb.length);
  ok(pb.slice(0, 4).join(' ') === '$0.35 $0.70 $0.95 $1.90', 'letter row: ' + pb.slice(0, 4).join(' '));
  ok(pb.slice(8, 12).join(' ') === '$0.45 $0.90 $1.50 $3.00', '11x17 row: ' + pb.slice(8, 12).join(' '));
  // v61: the Tabloid row also covers 12x18 and 13x19, at the same prices
  const rowHeads = Array.from(A.w.document.querySelectorAll('#w-copy-body th.w-row')).map(th => th.textContent.replace(/\s+/g, ' ').trim());
  ok(rowHeads.join(' | ') === 'Letter 8.5x11 | Legal 8.5x14 | Tabloid 11x17 / 12x18 / 13x19', 'v61: the Tabloid row says 11x17 / 12x18 / 13x19: ' + rowHeads.join(' | '));
  ok(A.w.wItem('col-tab-2').name === 'Colour 11x17 / 12x18 / 13x19, 2-sided' && A.w.wUnit('col-tab-2', 1) === 3 && A.w.wUnit('bw-tab-1', 1) === 0.45,
    'v61: a tabloid sale line reads "' + A.w.wItem('col-tab-2').name + '", same price as before');
  // v65: File handling / setup fee: flat $10.00 (not 1.5 x), added as a line whose price box can be edited
  ok(A.w.wItem('fee') && A.w.wItem('fee').price === 10 && A.w.wUnit('fee', 1) === 10, 'v65: the File handling / setup fee is a flat $10.00');
  A.w.wAdd('fee');
  const feeId = A.w.eval('wLines[wLines.length - 1]');
  ok(A.w.document.getElementById(feeId + '-p').value === '10.00' && A.w.document.getElementById(feeId + '-d').value === 'File handling / setup fee', 'v65: the fee line starts at 10.00');
  A.w.document.getElementById(feeId + '-p').value = '15'; A.w.wPrice(feeId);
  ok(A.w.wTotals().lines.find(x => x.id === feeId).t === 15, 'v65: the fee price can be edited on the sale');
  A.w.wRemove(feeId);
  ok(A.w.document.querySelectorAll('#w-btns-photo .w-ibtn').length === 6 && A.w.document.querySelectorAll('#w-btns-other .w-ibtn').length === 4, 'photo / poster and other buttons (v65: + File handling / setup fee)');
  ok(A.w.document.querySelectorAll('#w-src-body tbody tr').length === A.w.eval('W_SRC.length'), 'sources table has a row per price');
  ok(/500\+ sides \$0\.20/.test(A.$('w-breaks').textContent), 'quantity breaks shown under the copy table');
  // v47: Staples Canada's real copy prices (per printed side, tiers by sides in the order), as captured Nov 13 2026.
  // v63: Chris: "reflect Staples pricing ... even 0.5 x higher on all of their prices": every copy price = Staples Canada x 1.5, to the cent.
  const STP = { 'bw-let': [[1, .23], [500, .13], [1000, .11], [10000, .09], [20000, .07]], 'bw-leg': [[1, .26], [500, .14], [1000, .09], [20000, .08]],
    'bw-tab': [[1, .30], [500, .18], [1000, .13], [10000, .10], [20000, .08]], 'col-let': [[1, .63], [500, .51], [1000, .45], [3000, .36], [5000, .31], [8000, .23]],
    'col-leg': [[1, .90], [500, .65], [1000, .60], [3000, .42], [5000, .32], [8000, .26]], 'col-tab': [[1, 1.00], [500, .96], [1000, .91], [3000, .73], [5000, .64], [8000, .58]] };
  const at = (L, q) => L.reduce((p, b) => q >= b[0] ? b[1] : p, L[0][1]);
  const W = A.w.eval('JSON.parse(JSON.stringify(W_BREAKS))'), off63 = [];
  Object.keys(STP).forEach(k => {
    [1, 2, 11, 12, 100, 499, 500, 501, 999, 1000, 2999, 3000, 4999, 5000, 7999, 8000, 9999, 10000, 19999, 20000, 50000].forEach(q => {
      if (Math.abs(at(W[k], q) - Math.round(at(STP[k], q) * 150 + 1e-6) / 100) > 1e-9) off63.push(k + ' at ' + q + ' sides: ' + at(W[k], q));
    });
  });
  ok(off63.length === 0, 'v63: every copy price is Staples Canada x 1.5 at every quantity step: ' + off63.join(', '));
  ok(A.w.wUnit('bw-let-1', 1) === 0.35 && A.w.wUnit('col-let-1', 1) === 0.95 && A.w.wUnit('col-leg-1', 1) === 1.35 && A.w.wUnit('col-tab-1', 1) === 1.5 && A.w.wUnit('bw-tab-1', 1) === 0.45 && A.w.wUnit('bw-leg-1', 1) === 0.39,
    'v63: first-step copy prices = Staples Canada x 1.5');
  // the break is by printed sides: 250 two-sided sheets = 500 sides = the cheaper step, 250 one-sided sheets are not
  ok(A.w.wUnit('bw-let-1', 250) === 0.35 && A.w.wUnit('bw-let-1', 500) === 0.2 && A.w.wUnit('bw-let-2', 249) === 0.7 && A.w.wUnit('bw-let-2', 250) === 0.4 && A.w.wUnit('col-let-2', 250) === 1.54,
    'v63: quantity steps count printed sides (2-sided sheet = 2 sides)');
  // the example Chris raised: 20 one-sided letter prints were $24 B&W / $48 colour; now Staples $4.60 / $12.60 x 1.5 to the cent
  ok(Math.round(A.w.wUnit('bw-let-1', 20) * 20 * 100) / 100 === 7 && Math.round(A.w.wUnit('col-let-1', 20) * 20 * 100) / 100 === 19, 'v63: 20 letter prints, 1 side: $7.00 B&W, $19.00 colour');
  // v48: the market-based tables are the v47 prices; what is charged is exactly 3 x those, to the cent
  const BB = A.w.eval('JSON.parse(JSON.stringify(W_BASE_BREAKS))'), BO = A.w.eval('JSON.parse(JSON.stringify(W_BASE_OTHER))'), WO = A.w.eval('JSON.parse(JSON.stringify(W_OTHER))');
  ok(A.w.eval('W_X') === 1.5 && JSON.stringify(BB['bw-let']) === '[[1,0.23],[500,0.13],[1000,0.11],[10000,0.09],[20000,0.07]]' && BB['col-tab'][0][1] === 1 && BO.find(x => x.k === 'po-24x36').price === 31.99,
    'v63: the base tables are Staples Canada\'s own prices');
  const off = [];
  Object.keys(BB).forEach(k => BB[k].forEach((b, i) => { if (W[k][i][0] !== b[0] || Math.abs(W[k][i][1] - Math.round(b[1] * 150 + 1e-6) / 100) > 1e-9) off.push(k + ' ' + b[0]); }));
  BO.forEach((x, i) => { const want = x.fixed ? x.price : Math.round(x.price * 150 + 1e-6) / 100; if (WO[i].k !== x.k || Math.abs(WO[i].price - want) > 1e-9) off.push(x.k); });   // v65: the flat file handling fee is not times 1.5
  ok(off.length === 0 && Object.keys(W).length === Object.keys(BB).length && WO.length === BO.length, 'v63: every walk-in price is 1.5 x its base price: ' + off.join(', '));
  ok(A.w.wUnit('ph-4x6', 1) === 0.54 && A.w.wUnit('ph-8x10', 1) === 7.28 && A.w.wUnit('po-24x36', 1) === 47.99 && A.w.wUnit('scan', 1) === 1.5 && A.w.wUnit('file', 1) === 3 && A.w.wUnit('custom', 1) === 0,
    'v63: photo prints, posters (Staples Canada same-day x 1.5), scan and file fee; custom item still typed');
  ok(/1\.5 times Staples Canada/.test(A.$('w-src-body').textContent) && /1\.5 times what Staples Canada charges/.test(A.$('panel-walkin').textContent), 'v63: the tab says prices are 1.5 times Staples Canada');
  const srcTxt = A.$('w-src-body').textContent;
  ok(/\$0\.23 a side; \$0\.13 from 500 sides/.test(srcTxt) && /\$1\.00 a side/.test(srcTxt) && /\$2\.99 per same-day order/.test(srcTxt) && !/from&quot; prices|treat those as rough/.test(srcTxt),
    'v47: sources table shows Staples Canada per-side prices and the same-day fee');
  ok(A.$('w-empty').style.display !== 'none' && A.$('w-lines-table').style.display === 'none' && A.$('w-grand').textContent === '$0.00', 'empty sale to start');

  // ---------- tap to add, quantity breaks ----------
  A.w.wAdd('bw-let-1');
  let L = lines(A);
  ok(L.length === 1 && val(A, L[0], 'q') === '1' && val(A, L[0], 'p') === '0.35' && /^B&W 8\.5x11, 1-sided$/.test(val(A, L[0], 'd')), 'B&W letter added at $0.35');
  A.w.wAdd('bw-let-1');
  ok(lines(A).length === 1 && val(A, L[0], 'q') === '2', 'tapping again adds one more on the same line');
  typeQty(A, L[0], 60);  ok(val(A, L[0], 'p') === '0.35', '60 sheets: $' + val(A, L[0], 'p'));
  typeQty(A, L[0], 600); ok(val(A, L[0], 'p') === '0.20', '600 sheets (600 sides): $' + val(A, L[0], 'p'));
  typeQty(A, L[0], 1500); ok(val(A, L[0], 'p') === '0.17' && A.$(L[0] + '-t').textContent === '$255.00', '1500 sheets: $0.17 = ' + A.$(L[0] + '-t').textContent);
  typeQty(A, L[0], 10); ok(val(A, L[0], 'p') === '0.35' && A.$(L[0] + '-t').textContent === '$3.50', 'back to 10: $0.35');
  A.w.wAdd('bw-let-2'); L = lines(A);
  typeQty(A, L[1], 60); ok(val(A, L[1], 'p') === '0.70', '2-sided is double: 60 sheets $' + val(A, L[1], 'p'));
  A.w.wAdd('col-let-1'); L = lines(A);
  typeQty(A, L[2], 12); ok(val(A, L[2], 'p') === '0.95', 'colour letter 12: $' + val(A, L[2], 'p'));
  typeQty(A, L[2], 600); ok(val(A, L[2], 'p') === '0.77', 'colour letter 600: $' + val(A, L[2], 'p'));
  // a typed price is kept when the quantity changes
  A.set(L[2] + '-p', '0.55'); A.w.wPrice(L[2]);
  typeQty(A, L[2], 5); ok(val(A, L[2], 'p') === '0.55' && A.$(L[2] + '-t').textContent === '$2.75', 'typed price kept: 5 x $0.55 = ' + A.$(L[2] + '-t').textContent);
  // photo print, custom item
  A.w.wAdd('ph-5x7'); A.w.wAdd('ph-5x7'); A.w.wAdd('ph-5x7'); L = lines(A);
  ok(val(A, L[3], 'q') === '3' && val(A, L[3], 'p') === '1.94', 'three 5x7 prints at $1.94');
  A.w.wAdd('custom'); L = lines(A);
  ok(L.length === 5 && val(A, L[4], 'd') === '' && val(A, L[4], 'p') === '0.00' && A.w.document.activeElement.id === L[4] + '-d', 'custom item: blank line, cursor in the description');
  A.set(L[4] + '-d', 'Laminate <b>menu</b>'); A.set(L[4] + '-p', '3'); A.w.wPrice(L[4]);
  A.w.wAdd('custom'); ok(lines(A).length === 6, 'a second custom item is its own line');
  A.w.wRemove(lines(A)[5]); ok(lines(A).length === 5, 'remove a line');

  // ---------- totals ----------
  // 10 x 0.35 + 60 x 0.70 + 5 x 0.55 + 3 x 1.94 + 1 x 3.00 = 3.50 + 42 + 2.75 + 5.82 + 3 = 57.07; HST 7.42; total 64.49
  ok(A.$('w-sub').textContent === '$57.07' && A.$('w-hst').textContent === '$7.42' && A.$('w-grand').textContent === '$64.49', 'totals: ' + [A.$('w-sub'), A.$('w-hst'), A.$('w-grand')].map(e => e.textContent).join(' / '));
  ok(A.$('w-count').textContent === '5 items' && A.$('w-lines-table').style.display === '', 'sale header counts 5 items');

  // ---------- receipt: print ----------
  A.set('cb-name', 'Riverfront Dental');
  A.w.wPrint();
  ok(A.prints.length === 1 && A.prints[0] === true, 'Print receipt prints with the receipt-only layout on');
  const rc = A.$('w-receipt');
  // v49: laid out like the Coba Studios invoice
  const cells = sel => Array.from(rc.querySelectorAll(sel)).map(e => e.textContent);
  const from = cells('.r-from div');
  ok(from.join('|') === 'Coba Studios & Print House|406 Read St|Merrickville ON  K0G 1N0|+16132692022|info@cobastudios.com|www.cobastudios.com|HST (ON) Registration No.: 822863999RT0001',
    'v49: top left = the invoice lines and HST number: ' + from.join(' / '));
  ok(rc.querySelector('.r-title').textContent === 'Receipt', 'v49: titled Receipt');
  const logo = rc.querySelector('.r-logo svg');
  ok(logo && logo.querySelector('circle[fill="#91cc4c"]') && logo.querySelector('path[fill="#fff"]').getAttribute('d').length > 1000 && /^data:image\/png;base64,/.test(logo.querySelector('image').getAttribute('href')),
    'v49: Coba logo (green circle, traced lettering, small text picture)');
  ok(A.w.document.getElementById('w-logo').tagName === 'TEMPLATE' && !A.w.document.querySelector('.wrapper svg[aria-label^="Coba Studios"]'), 'v49: logo kept in a template, not shown on the page');
  ok(rc.querySelector('.r-to .r-h').textContent === 'Sold to' && rc.querySelector('.r-to .r-b').textContent === 'Riverfront Dental', 'v49: Sold to box with the name from the customer bar');
  const info = cells('.r-info td'), now = new Date(), p2 = n => (n < 10 ? '0' : '') + n;
  ok(cells('.r-info th').join('|') === 'Date|Time|Total' && info[0] === p2(now.getDate()) + '/' + p2(now.getMonth() + 1) + '/' + now.getFullYear() && /\d:\d\d/.test(info[1]) && info[2] === 'CAD 64.49',
    'v49: date (dd/mm/yyyy like the invoice), time, total: ' + info.join(' / '));
  ok(!rc.querySelector('.r-info').classList.contains('r-gap'), 'v49: no extra gap under a Sold to box');
  ok(cells('.r-items th').join('|') === 'Description|Tax|Qty|Rate|Amount' && rc.querySelectorAll('.r-items tbody tr').length === 5, 'v49: one row per line under the invoice headings');
  const rows = Array.from(rc.querySelectorAll('.r-items tbody tr')).map(tr => Array.from(tr.children).map(td => td.textContent).join('|'));
  ok(rows[0] === 'B&W 8.5x11, 1-sided|H|10|0.35|3.50' && rows[1] === 'B&W 8.5x11, 2-sided|H|60|0.70|42.00' && rows[3] === 'Photo print 5x7|H|3|1.94|5.82', 'v49: rows = description, H, qty, rate, amount: ' + rows.slice(0, 2).join(' / '));
  ok(/Laminate <b>menu<\/b>/.test(rc.textContent) && !rc.querySelector('td b'), 'typed text printed as text, never as markup');
  const sums = Array.from(rc.querySelectorAll('.r-sums tr')).map(tr => tr.textContent);
  ok(sums.join('|') === 'Subtotal57.07|HST (ON) @ 13%7.42|TotalCAD 64.49' && rc.querySelector('.r-sums .r-big').textContent === 'CAD 64.49', 'v49: receipt totals: ' + sums.join(' / '));
  ok(rc.querySelector('.r-taxh').textContent === 'Tax summary' && cells('.r-tax td').join('|') === 'HST (ON) @ 13%|7.42|57.07', 'v49: tax summary: ' + cells('.r-tax td').join(' / '));
  ok(/Thank you!/.test(rc.querySelector('.r-thanks').textContent), 'still says thank you');
  ok(A.w.wNum(1234.5) === '1,234.50' && A.w.wNum(0) === '0.00' && A.w.wNum(1234567.891) === '1,234,567.89' && A.w.wNum(999.999) === '1,000.00', 'v49: amounts written 1,234.50');
  ok(/print-color-adjust:exact/.test(HTML.match(/#w-receipt \{[^}]*\}/)[0]), 'v49: the green headers print even with background graphics off');
  A.w.dispatchEvent(new A.w.Event('afterprint'));
  ok(!A.w.document.body.classList.contains('w-printing'), 'receipt layout off after printing');
  A.w.document.body.classList.add('w-printing'); A.w.eval('wPrintAt = Date.now() - 60000');
  A.w.dispatchEvent(new A.w.Event('beforeprint'));
  ok(!A.w.document.body.classList.contains('w-printing'), 'a left-over receipt layout is never used by another print');
  const css = HTML.match(/body\.w-printing \.wrapper \{ display:none !important; \}/) && HTML.indexOf('<div id="w-receipt"></div>') > HTML.indexOf('</div><!-- /wrapper -->');
  ok(!!css, 'print CSS hides the page and the receipt sits outside it');

  // no name in the customer bar: no Sold to box
  A.set('cb-name', ''); A.w.wPrint();
  ok(!A.$('w-receipt').querySelector('.r-to') && A.$('w-receipt').querySelector('.r-info').classList.contains('r-gap'), 'v49: no Sold to box without a customer name');
  A.w.dispatchEvent(new A.w.Event('afterprint'));
  A.set('cb-name', 'Riverfront Dental');
  // v49: a device that saved the old built-in details gets the invoice's; typed details are kept
  A.w.localStorage.setItem('coba-walkin-v1', JSON.stringify({ biz: 'Coba Studios' + String.fromCharCode(13, 10) + 'Brockville, ON ' + String.fromCharCode(10) + 'cobastudios.com' + String.fromCharCode(10), hst: '822863999 RT0001' }));
  let st = A.w.wSettings();
  ok(st.biz === A.w.eval('W_BIZ_DEFAULT') && st.hst === '822863999RT0001', 'v49: old built-in details saved on a device count as unchanged');
  A.w.localStorage.setItem('coba-walkin-v1', JSON.stringify({ biz: 'Coba Studios' + String.fromCharCode(10) + 'Pop-up booth', hst: '' }));
  st = A.w.wSettings();
  ok(st.biz === 'Coba Studios' + String.fromCharCode(10) + 'Pop-up booth' && st.hst === '822863999RT0001', 'v49: typed top lines kept; a blank HST number still prints the built-in one');
  A.w.localStorage.removeItem('coba-walkin-v1');
  // ---------- receipt details ----------
  A.w.wDetailsOpen();
  ok(A.$('w-det-hst').value === '822863999RT0001', 'Receipt details shows the built-in HST number');
  ok(A.$('w-det-biz').value.split(String.fromCharCode(10)).length === 6 && A.$('w-det-biz').getAttribute('rows') === '6', 'v49: Receipt details shows the six invoice lines');
  ok(A.$('w-details-wrap').style.display === 'flex' && /Coba Studios/.test(A.$('w-det-biz').value), 'Receipt details opens with the default top lines');
  A.set('w-det-hst', ' 123456789 RT0001 '); A.w.wDetailsClose(true);
  ok(JSON.parse(A.w.localStorage.getItem('coba-walkin-v1')).hst === '123456789 RT0001' && A.$('w-details-wrap').style.display === 'none', 'HST number saved on the device');
  A.w.wPrint();
  ok(A.$('w-receipt').querySelector('.r-from div:last-child').textContent === 'HST (ON) Registration No.: 123456789 RT0001', 'HST number on the receipt');

  // ---------- receipt: copy ----------
  let copied = null;
  Object.defineProperty(A.w.navigator, 'clipboard', { configurable: true, value: { writeText: t => { copied = t; return Promise.resolve(); } } });
  A.w.wCopy(); await sleep(20);
  ok(copied && /^Coba Studios/.test(copied) && /HST # 123456789 RT0001/.test(copied) && /Total +\$64\.49/.test(copied) && /60 x \$0\.70 +\$42\.00/.test(copied), 'Copy receipt puts a plain-text receipt on the clipboard');
  ok(/[^\x00-\x7F]/.test(copied) === false, 'copied receipt is plain ASCII');
  Object.defineProperty(A.w.navigator, 'clipboard', { configurable: true, value: undefined });
  let execd = false; A.w.document.execCommand = cmd => { execd = cmd === 'copy'; return true; };
  A.w.wCopy();
  ok(execd && /copied/.test(A.$('jobs-toast').textContent), 'no clipboard API: falls back to copy command');

  // ---------- save the sale as a job, start a new sale, reopen it ----------
  const quote = A.$('w-grand').textContent;
  A.set('cb-title', 'Counter copies');
  A.w.saveEstimate(); await sleep(20);
  const cust = A.w.eval('jobsData').customers.find(c => c.name === 'Riverfront Dental');
  const est = cust && cust.estimates[0];
  ok(est && est.tab === 'walkin' && est.totals.grand === quote, 'Save estimate keeps the sale under the customer (' + (est && est.totals.grand) + ')');
  A.w.resetWalkin(); A.w.cobaConfirmAnswer(true);
  ok(lines(A).length === 0 && A.$('w-grand').textContent === '$0.00' && A.$('w-empty').style.display === '', 'New sale clears it');
  A.w.wPrint();
  ok(A.prints.length === 3, 'an empty sale does not print');   // 3 = the receipts printed above (v49 added the no-customer one)
  A.w.loadEstimate(cust.id, est.id, false); A.w.cobaConfirmAnswer(true);
  L = lines(A);
  ok(A.w.eval('currentTab') === 'walkin' && L.length === 5 && A.$('w-grand').textContent === quote, 'Load reopens the sale at its prices (' + A.$('w-grand').textContent + ')');
  ok(val(A, L[2], 'p') === '0.55' && val(A, L[2], 'm') === '1' && val(A, L[4], 'd') === 'Laminate <b>menu</b>', 'typed prices and custom text come back');
  typeQty(A, L[2], 300); ok(val(A, L[2], 'p') === '0.55', 'a reopened typed price is still kept');
  typeQty(A, L[0], 600); ok(val(A, L[0], 'p') === '0.20', 'a reopened menu line still re-prices by quantity');
  A.w.wAdd('ph-5x7'); ok(lines(A).length === 5 && val(A, L[3], 'q') === '4', 'tapping an item already on a reopened sale adds one more');
  ok(A.w.document.querySelectorAll('#w-copy-body .w-pbtn').length === 12, 'menu rebuilt after reopening');

  // ---------- phone width: one row of tabs ----------
  ok(/@media \(max-width:680px\)\{\s*\.tab-bar \{ overflow-x:auto;/.test(HTML), 'phone tab bar scrolls sideways');

  ok(A.errs.length === 0, 'page errors: ' + A.errs.slice(0, 3).join(' | '));
  console.log(pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log('FAIL: test crashed: ' + (e && e.stack || e)); process.exit(1); });
