#!/usr/bin/env node
// v67 draft: real-browser test of Inventory > Year-end count.
//   NODE_PATH=$(npm root -g) node tools/smoke-yearcount.js [index.html] [folder for screenshots]
// The point of the page is that it NEVER changes the inventory, so the first checks compare the saved inventory
// (and the live one) before and after counting. Then: quantities save and survive a reload, blank vs 0, the Show
// box, a renamed inventory item keeps its count under "No longer on the inventory list", extra lines, CSV,
// Clear count (two clicks), print layout. Network is blocked (runs offline). Plain ASCII only.
const { chromium } = require('playwright');
const path = require('path');
const FILE = path.resolve(process.argv[2] || path.join(__dirname, '..', 'index.html')), OUT = process.argv[3] || null;
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL: ' + m); } };

(async () => {
  const browser = await chromium.launch();
  const errs = [];
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
  await ctx.route(/^https?:/, r => r.abort());
  const page = await ctx.newPage();
  page.on('pageerror', e => errs.push(String(e)));
  page.on('console', m => { if (m.type() === 'error' && !/cloud init failed|Failed to fetch|ERR_|net::/.test(m.text())) errs.push(m.text()); });
  await page.goto('file://' + FILE); await page.waitForTimeout(400);
  await page.evaluate(() => switchTabByName('inventory')); await page.waitForTimeout(150);
  // make sure the inventory is saved once so we can compare the stored copy
  await page.evaluate(() => invSave());
  const invBefore = await page.evaluate(() => localStorage.getItem('coba-inventory-v2'));
  const liveBefore = await page.evaluate(() => JSON.stringify(inventory));
  ok(!!invBefore && invBefore.length > 1000, 'inventory saved to compare against');

  // open the page
  await page.click('button:has-text("Year-end count")');
  ok(await page.$eval('body', b => b.classList.contains('yc-open')), 'the button opens the count page');
  ok(await page.$eval('.wrapper', w => getComputedStyle(w).display === 'none'), 'the rest of the app is hidden while it is open');
  const nRows = await page.$$eval('#yc-body tr[data-k]', r => r.length);
  const nInv = await page.evaluate(() => ['inks','epsonPapers','vinyl','substrates','coils','envelopes','papers','toner','other'].reduce((t, k) => t + ((inventory[k] || []).length), 0));
  ok(nRows === nInv && nRows > 20, 'one row per inventory item (' + nRows + ' rows, ' + nInv + ' items)');
  ok(await page.evaluate(() => localStorage.getItem('coba-yearcount-v1')) === null, 'just opening it saves nothing');
  const prog0 = await page.textContent('#yc-progress');
  ok(/^0 of \d+ counted$/.test(prog0), 'starts at 0 counted: ' + prog0);

  // count three items: 25, 0 (counted, none left), 7.5 with a note
  const qty = await page.$$('#yc-body td.yc-qty input');
  await qty[0].fill('25'); await qty[1].fill('0'); await qty[2].fill('7.5');
  const notes = await page.$$('#yc-body td.yc-nt input'); await notes[2].fill('half a roll');
  const prog1 = await page.textContent('#yc-progress');
  ok(/^3 of \d+ counted$/.test(prog1), '0 counts as counted, blank does not: ' + prog1);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('coba-yearcount-v1')));
  ok(Object.keys(saved.items).length === 3 && /^\d{4}-\d{2}-\d{2}$/.test(saved.date), 'saved on this device with a date: ' + JSON.stringify(saved.date));
  ok(Object.values(saved.items).some(i => i.qty === '0') && Object.values(saved.items).some(i => i.note === 'half a roll'), 'zero and note are kept');

  // inventory untouched
  const invAfter = await page.evaluate(() => localStorage.getItem('coba-inventory-v2'));
  const liveAfter = await page.evaluate(() => JSON.stringify(inventory));
  ok(invAfter === invBefore, 'the saved inventory is byte for byte unchanged after counting');
  ok(liveAfter === liveBefore, 'the live inventory is unchanged after counting');

  // Show box
  await page.selectOption('#yc-filter', 'done');
  ok(await page.$$eval('#yc-body tr[data-k]', r => r.filter(t => t.offsetParent !== null).length) === 3, 'Counted only shows just the 3 counted rows');
  await page.selectOption('#yc-filter', 'todo');
  ok(await page.$$eval('#yc-body tr[data-k]', r => r.filter(t => t.offsetParent !== null).length) === nRows - 3, 'Not counted yet hides them');
  await page.selectOption('#yc-filter', 'all');

  // survives a reload; counted by
  await page.fill('#yc-by', 'Chris');
  await page.reload(); await page.waitForTimeout(400);
  await page.evaluate(() => switchTabByName('inventory'));
  await page.click('button:has-text("Year-end count")');
  const again = await page.$$eval('#yc-body td.yc-qty input', els => els.slice(0, 4).map(e => e.value));
  ok(again.join('|') === '25|0|7.5|', 'quantities are still there after a reload: ' + again.join('|'));
  ok(await page.inputValue('#yc-by') === 'Chris', 'Counted by is kept');

  // close returns to the app and the inventory tab
  await page.click('button:has-text("Back to inventory")');
  ok(!(await page.$eval('body', b => b.classList.contains('yc-open'))) && await page.$eval('.wrapper', w => getComputedStyle(w).display !== 'none'), 'Back to inventory returns to the app');

  // rename an inventory item that was counted: its count stays under "No longer on the inventory list"
  const firstName = await page.evaluate(() => { const k = Object.keys(JSON.parse(localStorage.getItem('coba-yearcount-v1')).items)[0]; return k; });
  await page.evaluate(() => { inventory.inks[0].name = 'Renamed ink for the test'; });
  await page.click('button:has-text("Year-end count")');
  const gone = await page.$$eval('#yc-body .yc-sec h3', h => h.map(x => x.textContent).filter(t => /No longer/.test(t)));
  ok(gone.length === 1, 'a renamed item keeps its count in its own section (' + firstName.split('|')[1] + ')');
  ok(await page.$$eval('#yc-body tr[data-k]', r => r.length) === nRows + 1, 'the renamed item shows as a new, uncounted row too');

  // extra line
  await page.click('button:has-text("+ Add a line")');
  await page.fill('#yc-extra-sec .yc-nm input', 'Box of zip ties');
  await page.fill('#yc-extra-sec .yc-qty input', '12');
  ok(/\+ 1 extra/.test(await page.textContent('#yc-progress')), 'an extra line is counted: ' + await page.textContent('#yc-progress'));

  // CSV
  const dl = page.waitForEvent('download');
  await page.click('button:has-text("Download CSV")');
  const d = await dl; const fs = require('fs'); const p2 = await d.path(); const csv = fs.readFileSync(p2, 'utf8');
  ok(/\.csv$/.test(d.suggestedFilename()) && /"Section","Item","Details","Code","Supplier","Counted","Note"/.test(csv) && /Box of zip ties/.test(csv) && /half a roll/.test(csv), 'CSV has the header, counted rows and the extra line');

  // screenshots (screen + print)
  if (OUT) {
    await page.screenshot({ path: path.join(OUT, 'yearcount-screen.png'), fullPage: false });
    await page.emulateMedia({ media: 'print' });
    await page.pdf({ path: path.join(OUT, 'yearcount-print.pdf'), format: 'Letter', printBackground: true });
    await page.emulateMedia({ media: 'screen' });
  }

  // Clear count takes two clicks
  await page.click('#yc-clear');
  ok(await page.evaluate(() => !!JSON.parse(localStorage.getItem('coba-yearcount-v1')).extra.length), 'one click on Clear count erases nothing');
  await page.click('#yc-clear');
  const cleared = await page.evaluate(() => JSON.parse(localStorage.getItem('coba-yearcount-v1')));
  ok(Object.keys(cleared.items).length === 0 && cleared.extra.length === 0, 'the second click erases the count');
  ok(await page.evaluate(() => localStorage.getItem('coba-inventory-v2')) !== null, 'Clear count leaves the inventory alone');

  ok(errs.length === 0, 'no page errors: ' + errs.join(' | '));
  await browser.close();
  console.log(pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
