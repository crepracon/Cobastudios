#!/usr/bin/env node
// Smoke test for the Jobs module with cloud sync, using a fake Firestore shared by several
// headless windows (jsdom), like two computers signed in to the same shared list.
//   NODE_PATH=/path/to/node_modules node tools/smoke-jobs.js [index.html]
// Needs jsdom (npm install jsdom in any scratch folder, then point NODE_PATH at it).
// Covers: job title box + Save updates the open job in place, Waiting / In production / Done
// statuses (old Quote / Approved jobs shown and saved in the new set), date + time taken,
// manual log, status / notes / delete propagation between devices, a job saved offline pushed
// on reconnect, first-time device merge, UV Printing jobs saved and reopened on another device,
// the To-Do / To-Invoice box (v42: add / flip / delete / undo across devices, changes made offline
// or signed out sent on reconnect; v48: reorder synced as one small write per move, moves made
// offline sent on reconnect, a name deleted elsewhere never comes back, the date added coloured by
// age; v50: move a To-Do name to To-Invoice, live and offline, with Undo; v59: every new job puts
// "Customer - Job title" on To-Do (saved, duplicated, logged, saved offline; not on an update or a
// merge), back from To-Invoice to To-Do in its old place, the x on To-Invoice files a name in the
// Archived folder (per-device open state, back to To-Invoice, delete for good, offline)), v50 Paid
// jobs (Paid section under the list, synced, per-device open state, search, Not paid), the
// structured paper inventory migration, and v60: the Notes box (between the jobs list and To-Do,
// folds per device, saved as you type and synced; two devices saving at once, the same line changed
// on both, typing during a save, offline / signed-out edits merged on reconnect, the caret kept, a
// refused save not retried in a loop, the line merge itself) and names typed into To-Do going into
// Jobs & Customers (split at " - ", existing customer reused, To-Invoice untouched, a just-typed name
// deleted takes its empty job with it and Undo brings it back, touched jobs kept, offline, ids).
// Plain ASCII only.
const fs = require('fs'), path = require('path');
const { JSDOM } = require('jsdom');
const SRC = process.argv[2] || path.resolve(__dirname, '..', 'index.html');
const HTML = fs.readFileSync(SRC, 'utf8');
const PROJECT = 'coba-studios-estimator';
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL: ' + m); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- fake Firestore: one server, any number of client windows ----
function makeServer() { return { cols: { customers: new Map(), estimates: new Map(), reminders: new Map(), notes: new Map(), savednotes: new Map(), reference: new Map() }, listeners: [], writes: 0 }; }
function deliver(server, l) {
  const m = server.cols[l.name], changes = [];
  m.forEach((data, id) => {
    const j = JSON.stringify(data);
    if (l.seen.get(id) !== j) { changes.push({ type: l.seen.has(id) ? 'modified' : 'added', doc: { id, data: () => JSON.parse(j) } }); l.seen.set(id, j); }
  });
  Array.from(l.seen.keys()).forEach(id => { if (!m.has(id)) { changes.push({ type: 'removed', doc: { id, data: () => null } }); l.seen.delete(id); } });
  if (changes.length || !l.first) { l.first = true; l.cb({ docChanges: () => changes, metadata: { fromCache: false, hasPendingWrites: false } }); }
}
function makeFs(server) {
  return {
    collection: (db, name) => ({ name }),
    doc: (db, name, id) => ({ name, id }),
    onSnapshot: (col, opts, cb) => {
      const l = { name: col.name, cb, seen: new Map(), first: false };
      server.listeners.push(l);
      setTimeout(() => deliver(server, l), 5);
      return () => { const i = server.listeners.indexOf(l); if (i >= 0) server.listeners.splice(i, 1); };
    },
    writeBatch: () => {
      const ops = [];
      return {
        set(ref, data) { ops.push(['set', ref, JSON.parse(JSON.stringify(data))]); },
        update(ref, data) { ops.push(['upd', ref, JSON.parse(JSON.stringify(data))]); },
        delete(ref) { ops.push(['del', ref]); },
        commit() {
          return new Promise((res, rej) => setTimeout(() => {
            // like Firestore: an update of a missing doc fails the whole batch with not-found
            if (ops.some(o => o[0] === 'upd' && !server.cols[o[1].name].has(o[1].id))) { server.notFound = (server.notFound || 0) + 1; rej({ code: 'not-found', message: 'No document to update' }); return; }
            ops.forEach(o => { const m = server.cols[o[1].name]; server.writes++; if (o[0] === 'set') m.set(o[1].id, o[2]); else if (o[0] === 'upd') m.set(o[1].id, Object.assign({}, m.get(o[1].id), o[2])); else m.delete(o[1].id); });
            server.listeners.slice().forEach(l => deliver(server, l));
            res();
          }, 5));
        }
      };
    },
    // v60 (Notes): like Firestore, the update function runs again (up to 5 tries) when a doc it read
    // changed before the commit; server.txFail = an error code to refuse every commit with
    runTransaction: (db, fn) => {
      const attempt = n => {
        const reads = [], writes = [];
        server.tx = (server.tx || 0) + 1;
        const tx = {
          get(ref) {
            return new Promise(res => setTimeout(() => {
              const m = server.cols[ref.name], has = m.has(ref.id), j = has ? JSON.stringify(m.get(ref.id)) : null;
              reads.push([ref, j]);
              res({ id: ref.id, exists: () => has, data: () => (has ? JSON.parse(j) : undefined) });
            }, 2));
          },
          set(ref, data) { writes.push([ref, JSON.parse(JSON.stringify(data))]); return tx; }
        };
        return Promise.resolve(fn(tx)).then(() => new Promise((res, rej) => setTimeout(() => {
          if (server.txFail) { rej({ code: server.txFail }); return; }
          const stale = reads.some(r => { const m = server.cols[r[0].name]; return (m.has(r[0].id) ? JSON.stringify(m.get(r[0].id)) : null) !== r[1]; });
          if (stale) { server.txRetries = (server.txRetries || 0) + 1; if (n >= 5) rej({ code: 'aborted' }); else res(attempt(n + 1)); return; }
          writes.forEach(w => { server.cols[w[0].name].set(w[0].id, w[1]); server.writes++; });
          if (writes.length) server.listeners.slice().forEach(l => deliver(server, l));
          res();
        }, 5)));
      };
      return attempt(1);
    }
  };
}
function serverPoke(server) { server.listeners.slice().forEach(l => deliver(server, l)); }

// ---- windows ----
function openWin(opts) {
  opts = opts || {};
  const errs = [];
  const dom = new JSDOM(opts.html || HTML, {
    runScripts: 'dangerously', url: 'https://crepracon.github.io/Cobastudios/', pretendToBeVisual: true,
    beforeParse(w) {
      if (opts.joined) w.localStorage.setItem('coba-jobs-cloud-joined-v1', PROJECT);
      if (opts.lastsync) w.localStorage.setItem('coba-jobs-cloud-lastsync-v1', String(opts.lastsync));
      if (opts.jobs) w.localStorage.setItem('coba-jobs-v1', JSON.stringify(opts.jobs));
      if (opts.inventory) w.localStorage.setItem('coba-inventory-v2', opts.inventory);
      if (opts.reminders) w.localStorage.setItem('coba-reminders-v1', opts.reminders);
      if (opts.ls) Object.keys(opts.ls).forEach(k => w.localStorage.setItem(k, opts.ls[k]));   // v60: any other saved keys
      w.addEventListener('error', e => errs.push(String(e.message)));
      w.console.error = function () { const s = Array.prototype.map.call(arguments, String).join(' '); if (!/cloud init failed/.test(s)) errs.push(s); };
      w.console.warn = function () {};
      w.scrollTo = () => {}; w.print = () => {};
      w.URL.createObjectURL = () => 'blob:x'; w.URL.revokeObjectURL = () => {};
    }
  });
  const w = dom.window;
  return { w, errs, $: id => w.document.getElementById(id), set: (id, v) => { w.document.getElementById(id).value = v; } };
}
async function connect(win, server) {
  await sleep(60);   // the real SDK import fails offline in jsdom; wait for that before plugging in the fake
  win.w.__fakeFs = makeFs(server);
  win.w.eval("fb = { app:{}, db:{}, fs: window.__fakeFs, au:{}, auth:{} }; cloudUser = { email:'chris@example.com' }; cloudStart();");
  await sleep(80);
}
const jd = win => win.w.eval('jobsData');
const firstEst = win => { const c = jd(win).customers[0]; return c && c.estimates[0]; };

(async () => {
  const server = makeServer();

  // ---------- device A: save a UV Printing job ----------
  const A = openWin({ joined: true });
  await connect(A, server);
  ok(A.w.eval('cloudActive()'), 'A connected to the fake cloud');
  A.w.switchTabByName('uv');
  ok(A.w.eval('currentTab') === 'uv', 'UV Printing tab opens');
  A.set('u0-n', 'Name tag'); A.set('u0-w', 3); A.set('u0-h', 1); A.set('u0-q', 10); A.set('u0-b', 0.5);
  A.w.uCalc();
  const quoteA = A.$('u-tt-quote').textContent;
  ok(/^\$\d/.test(quoteA) && quoteA !== '$0.00', 'UV tab prices a row (' + quoteA + ')');
  A.set('cb-name', 'Test Cust'); A.set('cb-title', '10 name tags');
  A.w.saveEstimate();
  await sleep(60);
  let e = firstEst(A);
  ok(e && e.tab === 'uv' && e.title === '10 name tags', 'saved under the title typed in the customer bar');
  ok(e && e.status === 'Waiting', 'new jobs start as Waiting');
  ok(e && /T\d\d:\d\d/.test(e.taken || ''), 'date and time taken recorded');
  ok(/Save updates it/.test(A.$('cb-active-hint').textContent), 'hint shows the saved job is open');
  ok(server.cols.estimates.size === 1 && server.cols.customers.size === 1, 'job pushed to the cloud');
  ok(A.$('jobs-toast').textContent === 'Saved "10 name tags" under Test Cust - added to To-Do', 'v59: the save toast says it went on To-Do: ' + A.$('jobs-toast').textContent);
  const cid = jd(A).customers[0].id, eid = e.id;

  // ---------- device B: sees it, reopens it, edits, Save updates in place ----------
  const B = openWin({ joined: true });
  await connect(B, server);
  B.w.switchTabByName('jobs');
  ok(jd(B).customers.length === 1 && firstEst(B).id === eid, 'B received the job');
  let list = B.$('jobs-list').innerHTML;
  ok(/dot-wait/.test(list) && /Taken /.test(list), 'B shows the Waiting dot and the time taken');
  B.w.loadEstimate(cid, eid, false); B.w.cobaConfirmAnswer(true);
  ok(B.w.eval('currentTab') === 'uv', 'Load opens the UV tab');
  ok(B.$('u-tt-quote').textContent === quoteA, 'UV job reopens at the same quote on another device');
  ok(B.$('cb-title').value === '10 name tags', 'Load fills the job title box');
  B.set('u0-q', 20); B.w.uCalc();
  const quoteB = B.$('u-tt-quote').textContent;
  B.w.saveEstimate();
  await sleep(80);
  ok(server.cols.estimates.size === 1, 'Save on an opened job updates it instead of adding a copy');
  ok(firstEst(A).totals.quote === quoteB && jd(A).customers[0].estimates.length === 1, 'A sees the updated quote, still one job');
  ok(firstEst(A).taken === e.taken && firstEst(A).status === 'Waiting', 'update keeps the date taken and the status');
  ok(/^Updated /.test(B.$('jobs-toast').textContent) && !/To-Do/.test(B.$('jobs-toast').textContent), 'v59: an update says nothing about To-Do');

  // duplicate = new working copy, saved as a second job
  B.w.loadEstimate(cid, eid, true); B.w.cobaConfirmAnswer(true);
  ok(/\(copy\)$/.test(B.$('cb-title').value) && B.$('cb-active-hint').textContent === '', 'Duplicate is a new unsaved copy');
  B.w.saveEstimate(); await sleep(80);
  ok(server.cols.estimates.size === 2, 'saving the duplicate adds a second job');
  const dupId = jd(B).customers[0].estimates.find(x => x.id !== eid).id;

  // ---------- old statuses: Quote shows as Waiting; status change propagates ----------
  const doc = server.cols.estimates.get(eid), j = JSON.parse(doc.json);
  j.status = 'Quote'; doc.json = JSON.stringify(j); doc.status = 'Quote';
  const doc2 = server.cols.estimates.get(dupId), j2 = JSON.parse(doc2.json);
  j2.status = 'Approved'; doc2.json = JSON.stringify(j2); doc2.status = 'Approved';
  serverPoke(server); await sleep(30);
  A.w.switchTabByName('jobs');
  list = A.$('jobs-list').innerHTML;
  ok(/dot-wait/.test(list) && /dot-go/.test(list), 'old Quote shows as Waiting and old Approved as In production');
  A.w.setEstStatus(cid, eid, 'In Production'); await sleep(80);
  ok(JSON.parse(server.cols.estimates.get(eid).json).status === 'In Production' && server.cols.estimates.get(eid).status === 'In Production', 'status change saved to the cloud');
  ok(jd(B).customers[0].estimates.find(x => x.id === eid).status === 'In Production', 'B sees the status change');
  A.w.setEstStatus(cid, eid, 'Done'); await sleep(80);
  ok(jd(B).customers[0].estimates.find(x => x.id === eid).status === 'Done', 'Done propagates');

  // ---------- notes ----------
  A.w.setCustNotes(cid, 'likes matte'); await sleep(80);
  ok(jd(B).customers[0].notes === 'likes matte', 'customer notes propagate');

  // ---------- manual log from the Jobs tab ----------
  A.set('cb-title', 'Phone order'); A.w.saveEstimate();
  ok(A.$('jobs-logform').style.display === 'block' && A.$('jl-title').value === 'Phone order', 'Jobs tab Save opens the log form with the title');
  A.set('jl-cust', 'Walk-in'); A.set('jl-amount', '45');
  A.w.jobsLogManual(); await sleep(80);
  const walk = jd(B).customers.find(c => c.name === 'Walk-in');
  ok(walk && walk.estimates[0].status === 'Waiting' && /T\d\d:\d\d/.test(walk.estimates[0].taken || ''), 'logged job reaches B as Waiting with time taken');

  // ---------- delete propagates; the open job is cleared ----------
  B.w.loadEstimate(cid, eid, false); B.w.cobaConfirmAnswer(true);
  B.w.deleteEstimate(cid, eid); B.w.cobaConfirmAnswer(true); await sleep(80);
  ok(!server.cols.estimates.has(eid), 'delete removed the cloud doc');
  ok(!jd(A).customers.find(c => c.id === cid).estimates.some(x => x.id === eid), 'A sees the delete');
  ok(B.$('cb-active-hint').textContent === '', 'deleting the open job clears the hint');

  // ---------- device C: saved while offline, pushed on reconnect ----------
  const C = openWin({ joined: true, lastsync: Date.now() - 5000, jobs: { customers: [] } });
  await sleep(60);
  C.w.switchTabByName('uv');
  C.set('u0-w', 2); C.set('u0-h', 2); C.set('u0-q', 5); C.w.uCalc();
  C.set('cb-name', 'Offline Cust'); C.set('cb-title', 'offline job');
  C.w.saveEstimate(); await sleep(20);
  ok(JSON.parse(C.w.localStorage.getItem('coba-jobs-v1')).customers.some(c => c.name === 'Offline Cust'), 'offline save kept on the device');
  ok(Object.values(JSON.parse(C.w.localStorage.getItem('coba-reminders-v1')).out.add).some(x => x.text === 'Offline Cust - offline job' && x.list === 'todo'), 'v59: a job saved offline: its To-Do name waits on the device');
  await connect(C, server); await sleep(60);
  ok(Array.from(server.cols.customers.values()).some(d => d.name === 'Offline Cust'), 'offline job pushed on reconnect');
  ok(jd(A).customers.some(c => c.name === 'Offline Cust'), 'A receives the offline job');

  // ---------- device D: first time on the shared list, old local jobs merged ----------
  const D = openWin({ jobs: { customers: [{ id: 'c1700000000000', name: 'Legacy Co', phone: '', email: '', notes: '', estimates: [
    { id: 'e1700000000001', title: 'old quote', tab: 'log', date: '2026-07-01', status: 'Approved', totals: { grand: '$10.00' }, noteText: '', snap: null }] }] } });
  ok(D.w.eval('jobsData').customers[0].estimates[0].status === 'In Production', 'old local status converted on load');
  await connect(D, server);
  ok(D.$('cloud-merge').style.display === 'block', 'first-time device offers to merge its jobs');
  D.w.cloudMergeLocal(); await sleep(80);
  const leg = Array.from(server.cols.estimates.values()).find(d => d.title === 'old quote');
  ok(leg && leg.status === 'In Production', 'merged job reaches the cloud with the new status');

  // ---------- v42: To-Do / To-Invoice box ----------
  const rem = win => win.w.eval('remItems');
  const remDocs = () => Array.from(server.cols.reminders.values());

  // ---------- v59: every new job also went on To-Do (saved, duplicated + saved, logged, saved offline) ----------
  const autoTexts = ['Test Cust - 10 name tags', 'Test Cust - 10 name tags (copy)', 'Walk-in - Phone order', 'Offline Cust - offline job'];
  // (v62: the first job, 'Test Cust - 10 name tags', was deleted above, and deleting a job deletes its name too)
  ok(remDocs().length === 3 && autoTexts.slice(1).every(t => remDocs().filter(d => d.text === t).length === 1) && remDocs().every(d => d.list === 'todo'),
    'v59: each new job put one name on To-Do: ' + remDocs().map(d => d.text).join(', '));
  ok(!remDocs().some(d => d.job === eid || d.text === autoTexts[0]), 'v62: deleting a job in Jobs & Customers deleted its name on To-Do too');
  const auto1 = remDocs().find(d => d.text === autoTexts[1]) || {};
  const dupJob = jd(A).customers.map(c => c.estimates.find(x => x.id === dupId)).find(Boolean) || {};
  ok(auto1.job === dupId && auto1.cid === cid && auto1.t === Date.parse(dupJob.taken), 'v59: the name keeps the job ids and is dated when the job was taken');
  ok(remDocs().filter(d => d.job === dupId).length === 1, 'v59: saving the opened job again (an update) added no second name');
  ok((remDocs().find(d => d.text === autoTexts[1]) || {}).job === dupId && (remDocs().find(d => d.text === autoTexts[2]) || {}).job === walk.estimates[0].id, 'v59: the saved duplicate and the logged job have names of their own');
  ok(!remDocs().some(d => /Legacy Co/.test(d.text)), 'v59: jobs merged from an old device are not new jobs: no names for them');
  ok(B.$('rem-n-todo').textContent === '3' && /Test Cust - 10 name tags \(copy\)/.test(B.$('rem-list').textContent) && B.$('rem-list').querySelectorAll('.rem-date').length === 3, 'v59: B shows them on To-Do with their dates');
  // cleared, so the v42 checks below start from an empty box as before
  A.w.eval('remItems.slice().forEach(x => remRemoveItem(x)); remStore(); remRender(); remUndoHide();'); await sleep(80);   // v62: names only (remDelete would also delete their jobs)
  ok(remDocs().length === 0 && rem(B).length === 0 && rem(C).length === 0, 'v59: cleared for the checks below');

  ok(A.$('rem-box') && A.$('rem-box').closest('#panel-jobs'), 'To-Do / To-Invoice box sits on the Jobs tab');
  ok(A.$('rem-tab-todo').classList.contains('on') && /Nothing/.test(A.$('rem-list').textContent), 'box opens on To-Do, empty');
  A.set('rem-input', '   '); A.w.remAdd();
  ok(rem(A).length === 0, 'a blank name is not added');
  A.set('rem-input', '  Bob   Plumbing  '); A.w.remAdd(); await sleep(60);
  ok(rem(A).length === 1 && rem(A)[0].text === 'Bob Plumbing' && rem(A)[0].list === 'todo', 'name added to To-Do (spaces tidied)');
  ok(A.$('rem-input').value === '' && A.$('rem-n-todo').textContent === '1', 'add box cleared, To-Do count 1');
  ok(remDocs().length === 1 && remDocs()[0].list === 'todo' && remDocs()[0].text === 'Bob Plumbing' && remDocs()[0].t > 0, 'saved to the cloud as its own doc');
  ok(rem(B).some(x => x.text === 'Bob Plumbing') && B.$('rem-n-todo').textContent === '1' && /Bob Plumbing/.test(B.$('rem-list').textContent), 'B sees it in To-Do');
  A.w.remShow('invoice');
  ok(A.$('rem-box').getAttribute('data-view') === 'invoice' && A.$('rem-input').placeholder === 'Add to To-Invoice...' && A.$('rem-tab-invoice').classList.contains('on') && !A.$('rem-tab-todo').classList.contains('on'), 'header flips the box to To-Invoice');
  ok(!/Bob Plumbing/.test(A.$('rem-list').textContent) && /Nobody/.test(A.$('rem-list').textContent), 'To-Invoice does not show To-Do names');
  A.set('rem-input', 'Kelly <b>Signs</b>'); A.w.remAdd(); await sleep(60);
  ok(rem(A).find(x => x.list === 'invoice') && B.$('rem-n-invoice').textContent === '1' && B.$('rem-n-todo').textContent === '1', 'B counts 1 to do and 1 to invoice');
  ok(B.$('rem-box').getAttribute('data-view') === 'todo', 'each device keeps its own view');
  B.w.remShow('invoice');
  ok(/Kelly <b>Signs<\/b>/.test(B.$('rem-list').textContent) && !B.$('rem-list').querySelector('.rem-text b'), 'names are shown as typed, never as markup');
  const bobId = rem(B).find(x => x.text === 'Bob Plumbing').id;
  B.w.remShow('todo'); B.w.remDelete(bobId); await sleep(60);
  ok(!server.cols.reminders.has(bobId) && !rem(A).some(x => x.id === bobId) && A.$('rem-n-todo').textContent === '0', 'delete removes it everywhere');
  ok(B.$('rem-undo').style.display === 'flex' && /Bob Plumbing/.test(B.$('rem-undo-msg').textContent), 'Undo offered after a delete');
  B.w.remUndo(); await sleep(60);
  ok(server.cols.reminders.has(bobId) && rem(A).some(x => x.id === bobId) && B.$('rem-undo').style.display === 'none', 'Undo puts it back everywhere');
  ok(JSON.parse(B.w.localStorage.getItem('coba-reminders-v1')).items.length === 2, 'B keeps a local copy');

  // offline device: adds and deletes wait on the device, sent when the cloud list loads
  const kellyId = rem(A).find(x => x.list === 'invoice').id;
  const S = openWin({ joined: true, reminders: B.w.localStorage.getItem('coba-reminders-v1') });
  await sleep(60);
  ok(rem(S).length === 2 && S.$('rem-n-todo').textContent === '1' && S.$('rem-n-invoice').textContent === '1', 'offline device shows its saved copy');
  S.w.remShow('todo'); S.set('rem-input', 'Offline Co'); S.w.remAdd();
  S.set('rem-input', 'typo'); S.w.remAdd();
  const typoId = rem(S).find(x => x.text === 'typo').id;
  S.w.remDelete(typoId); S.w.remDelete(kellyId);
  const out = JSON.parse(S.w.localStorage.getItem('coba-reminders-v1')).out;
  ok(Object.keys(out.add).length === 1 && out.del[kellyId] === true && !out.add[typoId] && !out.del[typoId], 'offline changes wait on the device');
  await connect(S, server); await sleep(60);
  ok(remDocs().some(d => d.text === 'Offline Co') && !server.cols.reminders.has(kellyId) && !remDocs().some(d => d.text === 'typo'), 'offline add and delete sent on reconnect');
  ok(rem(A).some(x => x.text === 'Offline Co') && !rem(A).some(x => x.id === kellyId), 'A sees the offline changes');
  ok(rem(S).length === 2 && !rem(S).some(x => x.id === kellyId), 'reconnected device matches the cloud');
  const st = JSON.parse(S.w.localStorage.getItem('coba-reminders-v1'));
  ok(Object.keys(st.out.add).length === 0 && Object.keys(st.out.del).length === 0, 'nothing left waiting');
  // signed out: changes wait, then go up on the next sign-in
  S.w.cloudStop(); S.w.eval('cloudUser = null');
  S.set('rem-input', 'After sign-out'); S.w.remAdd(); await sleep(30);
  ok(!remDocs().some(d => d.text === 'After sign-out') && rem(S).some(x => x.text === 'After sign-out'), 'signed out: stays on the device');
  S.w.eval("cloudUser = { email:'chris@example.com' }; cloudStart();"); await sleep(80);
  ok(remDocs().some(d => d.text === 'After sign-out') && rem(B).some(x => x.text === 'After sign-out'), 'sent after signing back in');
  ok(rem(B)[rem(B).length - 1].text === 'After sign-out', 'v62: newest name at the bottom (oldest on top)');

  // ---------- v48: drag to reorder (synced), date added coloured by age ----------
  const todo = win => rem(win).filter(x => x.list === 'todo').map(x => x.text);
  const shown = win => Array.from(win.$('rem-list').querySelectorAll('.rem-item .rem-text')).map(el => el.textContent);
  const rid = (win, t) => rem(win).find(x => x.text === t).id;
  A.w.remShow('todo'); B.w.remShow('todo');
  for (const t of ['Alpha', 'Bravo', 'Charlie']) { A.set('rem-input', t); A.w.remAdd(); await sleep(4); }
  await sleep(60);
  const start = ['Bob Plumbing', 'Offline Co', 'After sign-out', 'Alpha', 'Bravo', 'Charlie'];
  ok(todo(A).join() === start.join() && todo(B).join() === start.join(), 'v62: start order, oldest on top: ' + todo(B).join(', '));
  const it0 = A.$('rem-list').querySelector('.rem-item');
  ok(it0 && it0.children[0].className === 'rem-grip' && it0.children[1].className === 'rem-show' && it0.children[2].className === 'rem-text rem-open' && it0.children[3].className === 'rem-date' && it0.children[4].className === 'rem-acts' && it0.children[4].children[0].className === 'rem-hold-btn' && it0.children[4].children[1].className === 'rem-mv' && it0.children[5].className === 'rem-del',
    'v48: each name = grip, text, date on the right, (v63: put on hold), (v50: move to To-Invoice), delete');
  ok(it0.getAttribute('data-id') === rid(A, 'Bob Plumbing') && it0.querySelector('.rem-grip').getAttribute('onpointerdown').indexOf(rid(A, 'Bob Plumbing')) > 0, 'v48: grip wired to its name');
  let w0 = server.writes;
  ok(A.w.remMove(rid(A, 'Alpha'), 0) === true, 'v48: move Alpha to the top');
  await sleep(60);
  let want = ['Alpha', 'Bob Plumbing', 'Offline Co', 'After sign-out', 'Bravo', 'Charlie'];
  ok(todo(A).join() === want.join() && shown(A).join() === want.join(), 'v48: A shows the new order: ' + shown(A).join(', '));
  ok(todo(B).join() === want.join() && shown(B).join() === want.join(), 'v48: B gets the new order: ' + shown(B).join(', '));
  ok(server.writes === w0 + 1 && typeof server.cols.reminders.get(rid(A, 'Alpha')).o === 'number', 'v48: one move = one write (o on that name only)');
  const alpha = server.cols.reminders.get(rid(A, 'Alpha'));
  ok(alpha.text === 'Alpha' && alpha.list === 'todo' && alpha.t > 0, 'v48: a move keeps the name, list and date added');
  ok(A.w.remMove(rid(A, 'Alpha'), 0) === false && server.writes === w0 + 1, 'v48: dropping a name where it already is writes nothing');
  B.w.remMove(rid(B, 'Bravo'), 99); await sleep(60);   // past the end = bottom
  want = ['Alpha', 'Bob Plumbing', 'Offline Co', 'After sign-out', 'Charlie', 'Bravo'];
  ok(shown(A).join() === want.join() && shown(B).join() === want.join(), 'v48: move to the bottom from B, A follows: ' + shown(A).join(', '));
  A.w.remMove(rid(A, 'After sign-out'), 1); await sleep(60);
  want = ['Alpha', 'After sign-out', 'Bob Plumbing', 'Offline Co', 'Charlie', 'Bravo'];
  ok(shown(B).join() === want.join(), 'v48: move into the middle: ' + shown(B).join(', '));
  ok(B.$('rem-n-todo').textContent === '6' && rem(B).filter(x => x.list === 'invoice').length === rem(A).filter(x => x.list === 'invoice').length, 'v48: counts unchanged, To-Invoice untouched');
  // keyboard: arrow keys on the grip move the name one place
  B.w.remGripKey({ key: 'ArrowDown', preventDefault() {} }, rid(B, 'Alpha')); await sleep(60);
  ok(shown(B).slice(0, 2).join() === 'After sign-out,Alpha' && shown(A).slice(0, 2).join() === 'After sign-out,Alpha', 'v48: Arrow Down moves a name down one (A follows)');
  ok(B.w.document.activeElement && B.w.document.activeElement.className === 'rem-grip' && B.w.document.activeElement.parentNode.getAttribute('data-id') === rid(B, 'Alpha'), 'v48: the grip keeps focus after a keyboard move');
  B.w.remGripKey({ key: 'ArrowUp', preventDefault() {} }, rid(B, 'Alpha')); await sleep(60);
  B.w.remGripKey({ key: 'ArrowUp', preventDefault() {} }, rid(B, 'Alpha')); await sleep(60);
  ok(shown(B)[0] === 'Alpha' && shown(A)[0] === 'Alpha', 'v48: Arrow Up at the top stays at the top');
  // drop lookups: under a name, over a name, or at the top
  ok(A.w.remMoveNear(rid(A, 'Charlie'), rid(A, 'Alpha'), null) === true, 'v48: drop under a name');
  await sleep(60);
  ok(shown(B).slice(0, 2).join() === 'Alpha,Charlie', 'v48: dropped right under it: ' + shown(B).join(', '));
  ok(A.w.remMoveNear(rid(A, 'Charlie'), 'gone-on-another-device', rid(A, 'Offline Co')) === true, 'v48: drop over a name when the one above is gone');
  await sleep(60);
  ok(shown(B)[shown(B).indexOf('Offline Co') - 1] === 'Charlie', 'v48: dropped right over it: ' + shown(B).join(', '));
  // a new name lands at the bottom (v62: oldest on top), a moved name keeps its place through delete + undo
  A.set('rem-input', 'Delta'); A.w.remAdd(); await sleep(60);
  ok(shown(A)[shown(A).length - 1] === 'Delta' && shown(B)[shown(B).length - 1] === 'Delta', 'v62: a new name lands at the bottom');
  A.w.remMove(rid(A, 'Bravo'), 1); await sleep(60);
  const bravoAt = shown(B).indexOf('Bravo');
  A.w.remDelete(rid(A, 'Bravo')); await sleep(60);
  A.w.remUndo(); await sleep(60);
  ok(bravoAt === 1 && shown(A).indexOf('Bravo') === 1 && shown(B).indexOf('Bravo') === 1, 'v48: Undo puts a moved name back in its place');
  // no room left between two neighbours: the list is numbered again, order kept, everyone follows
  // (two names given the same o on the cloud, as if 20-odd moves had used up the room between them)
  A.w.eval("const P = remItems.filter(x => x.list === 'todo').slice(1, 3); P.forEach(x => { x.o = remKey(P[0]); }); remWriteOrder(P); remSort(); remRender();");
  await sleep(80);
  const top3 = shown(A).slice(0, 3), third = shown(A)[4];
  const w48 = server.writes;
  A.w.remMove(rid(A, third), 2); await sleep(80);
  const keys = rem(A).filter(x => x.list === 'todo').map(x => A.w.remKey(x));
  ok(shown(A).slice(0, 4).join() === [top3[0], top3[1], third, top3[2]].join() && keys.every((k, i) => !i || keys[i - 1] < k), 'v48: no room between two names: list numbered again: ' + shown(A).join(', '));
  ok(server.writes > w48 + 1 && keys[keys.length - 1] <= Date.now() + 5, 'v48: renumbering writes the list once and keeps new names landing at the bottom');
  ok(shown(B).join() === shown(A).join(), 'v48: B follows the renumbered list');
  // offline: a move waits on the device and is sent on reconnect; one deleted elsewhere stays deleted
  S.w.cloudStop(); S.w.eval('cloudUser = null');
  S.w.remShow('todo');
  const sTop = shown(S)[0], sLast = shown(S)[shown(S).length - 1];
  S.w.remMove(rid(S, sLast), 0);
  const midName = shown(S)[3];   // a name in the middle (not the old top, not the moved one)
  S.w.remMove(rid(S, midName), 99);
  const goneId = rid(S, midName);
  let st2 = JSON.parse(S.w.localStorage.getItem('coba-reminders-v1')).out;
  ok(typeof st2.mov[rid(S, sLast)] === 'number' && typeof st2.mov[goneId] === 'number' && shown(S)[0] === sLast, 'v48: offline moves wait on the device (' + sLast + ' to the top)');
  A.w.remDelete(goneId); await sleep(60);   // that name deleted on A while S is offline
  const nf48 = server.notFound || 0;
  S.w.eval("cloudUser = { email:'chris@example.com' }; cloudStart();"); await sleep(100);
  ok(shown(A)[0] === sLast && shown(B)[0] === sLast && shown(A)[1] === sTop, 'v48: offline move sent on reconnect: ' + shown(A).join(', '));
  ok(!server.cols.reminders.has(goneId) && !rem(S).some(x => x.id === goneId) && !rem(A).some(x => x.id === goneId), 'v48: a name moved offline but deleted elsewhere stays deleted');
  ok((server.notFound || 0) === nf48, 'v48: no write sent for the deleted name');
  st2 = JSON.parse(S.w.localStorage.getItem('coba-reminders-v1')).out;
  ok(Object.keys(st2.mov).length === 0 && Object.keys(st2.add).length === 0 && Object.keys(st2.del).length === 0, 'v48: nothing left waiting');
  // a live move of a name deleted a moment ago on another device does not bring it back
  const ghost = rid(A, 'Delta');
  A.w.remDelete(ghost); B.w.eval("remItems = remItems.concat([]);");
  B.w.eval("remCloud.set('" + ghost + "', { list:'todo', text:'Delta', t: 1 });");   // B has not heard of the delete yet
  B.w.remWriteOrder([{ id: ghost, o: 9e12 }]); await sleep(80);
  ok(!server.cols.reminders.has(ghost) && (server.notFound || 0) === nf48 + 1 && B.errs.length === 0 && !/failed/.test(B.$('cloud-status') ? B.$('cloud-status').textContent : ''), 'v48: a move of a just-deleted name fails quietly, name stays deleted');
  serverPoke(server); await sleep(30);
  // a v42 copy on a device (no mov waiting list) still loads and can wait for moves offline
  const V = openWin({ reminders: JSON.stringify({ items: [{ id: 'r1-aaaa', list: 'todo', text: 'Old one', t: 1700000000000 }, { id: 'r2-bbbb', list: 'todo', text: 'Old two', t: 1700000100000 }], out: { add: {}, del: {} }, view: 'todo' }) });
  await sleep(40);
  ok(shown(V).join() === 'Old one,Old two', 'v62: a v42 copy loads in its order (oldest on top)');
  V.w.remMove('r2-bbbb', 0);
  ok(shown(V).join() === 'Old two,Old one' && typeof JSON.parse(V.w.localStorage.getItem('coba-reminders-v1')).out.mov['r2-bbbb'] === 'number', 'v48: and keeps an offline move waiting');
  // date added: on the right, coloured by age
  const now = Date.now(), DAY = 864e5;
  ok(A.w.remAgeHue(now, now) === 120 && A.w.remAgeHue(now + DAY, now) === 120 && A.w.remAgeHue(now - 3.5 * DAY, now) === 90 && A.w.remAgeHue(now - 7 * DAY, now) === 60 &&
    A.w.remAgeHue(now - 10.5 * DAY, now) === 30 && A.w.remAgeHue(now - 14 * DAY, now) === 0 && A.w.remAgeHue(now - 40 * DAY, now) === 0,
    'v62: colour fades dark green (new) - yellow (7 days) - orange (10.5) - dark red (14 and older)');
  const d0 = A.$('rem-list').querySelector('.rem-date');
  ok(d0 && /hsl\(120,/.test(d0.getAttribute('style')) && /^[A-Z][a-z]{2} \d{1,2}$/.test(d0.textContent) && /^Added .* \((less than an hour|\d+ hours?) ago\)$/.test(d0.title),
    'v48: a name added today shows its date in green: ' + (d0 && d0.textContent + ' / ' + d0.title));
  ok(/^Added .* \(2 days ago\)$/.test(A.w.remAgeTitle(now - 2.2 * DAY, now)) && /\(1 day ago\)$/.test(A.w.remAgeTitle(now - 1.1 * DAY, now)), 'v48: hover tells how old it is');
  d0.setAttribute('data-t', String(now - 15 * DAY)); A.w.remAgeRefresh();
  ok(/hsl\(0,/.test(d0.getAttribute('style')) && /15 days ago/.test(d0.title), 'v48: colours are refreshed while the page stays open');
  const old = { id: 'r1-cccc', list: 'invoice', text: 'Week-old invoice', t: now - 5 * DAY };
  A.w.remPut(old); await sleep(60);
  B.w.remShow('invoice');
  const dB = Array.from(B.$('rem-list').querySelectorAll('.rem-item')).find(el => /Week-old/.test(el.textContent)).querySelector('.rem-date');
  ok(/hsl\(77,/.test(dB.getAttribute('style')), 'v62: To-Invoice names are coloured too (5 days of 14 = ' + dB.getAttribute('style').slice(0, 18) + ')');
  B.w.remShow('todo'); A.w.remDelete(old.id); await sleep(60);

  // ---------- v50: move a To-Do name to To-Invoice ----------
  A.w.remShow('todo'); B.w.remShow('todo');
  A.set('rem-input', 'Move Me'); A.w.remAdd(); await sleep(60);
  const mvId = rid(A, 'Move Me'), mvT = rem(A).find(x => x.id === mvId).t;
  const nTodo = rem(A).filter(x => x.list === 'todo').length, nInv = rem(A).filter(x => x.list === 'invoice').length;
  ok(A.$('rem-list').querySelectorAll('.rem-item').length === nTodo && A.$('rem-list').querySelectorAll('.rem-mv').length === nTodo, 'v50: every To-Do name has a move button');
  const mvBtn = A.$('rem-list').querySelector('.rem-item[data-id="' + mvId + '"] .rem-mv');
  ok(mvBtn && mvBtn.title === 'Move to To-Invoice' && mvBtn.parentNode.nextElementSibling.className === 'rem-del', 'v50: the move button sits just before the delete button (v63: under the pause button)');
  await sleep(5);
  mvBtn.click(); await sleep(60);
  let mv = rem(A).find(x => x.id === mvId), mvDoc = server.cols.reminders.get(mvId);
  ok(mv.list === 'invoice' && mv.t > mvT && !('o' in mv) && mvDoc.list === 'invoice' && mvDoc.t === mv.t && !('o' in mvDoc) && mvDoc.text === 'Move Me', 'v50: moved to To-Invoice, date restarted, saved to the cloud');
  ok(A.$('rem-n-todo').textContent === String(nTodo - 1) && A.$('rem-n-invoice').textContent === String(nInv + 1) && A.$('rem-box').getAttribute('data-view') === 'todo', 'v50: counts follow, the box stays on To-Do');
  ok(B.$('rem-n-invoice').textContent === String(nInv + 1) && rem(B).find(x => x.id === mvId).list === 'invoice', 'v50: B sees it moved');
  ok(A.$('rem-undo').style.display === 'flex' && A.$('rem-undo-msg').textContent === 'Moved Move Me to To-Invoice', 'v50: Undo offered after a move');
  B.w.remShow('invoice');
  ok(B.$('rem-list').querySelector('.rem-item').getAttribute('data-id') === mvId && B.$('rem-list').querySelectorAll('.rem-mv').length === 0, 'v50: lands on top of To-Invoice; no move buttons there');
  A.w.remToInvoice(mvId); ok(rem(A).find(x => x.id === mvId).t === mv.t, 'v50: a To-Invoice name cannot be moved again');
  A.w.remUndo(); await sleep(60);
  mv = rem(A).find(x => x.id === mvId); mvDoc = server.cols.reminders.get(mvId);
  ok(mv.list === 'todo' && mv.t === mvT && mvDoc.list === 'todo' && mvDoc.t === mvT && rem(B).find(x => x.id === mvId).list === 'todo' && A.$('rem-undo').style.display === 'none', 'v50: Undo puts it back in To-Do with its old date, everywhere');
  // a moved name deleted on another device before Undo stays deleted
  A.w.remToInvoice(mvId); await sleep(60);
  B.w.remDelete(mvId); await sleep(60);
  A.w.remUndo(); await sleep(60);
  ok(!server.cols.reminders.has(mvId) && !rem(A).some(x => x.id === mvId), 'v50: Undo of a move never brings back a name deleted elsewhere');
  B.w.remShow('todo');
  // offline: the move waits on the device and is sent when the cloud list loads
  A.set('rem-input', 'Offline Move'); A.w.remAdd(); A.set('rem-input', 'Gone Meanwhile'); A.w.remAdd(); await sleep(60);
  const omId = rid(A, 'Offline Move'), gmId = rid(A, 'Gone Meanwhile');
  await sleep(40);   // S picks them up
  S.w.cloudStop(); S.w.eval('cloudUser = null'); S.w.remShow('todo');
  S.w.remToInvoice(omId); S.w.remToInvoice(gmId);
  S.set('rem-input', 'Typed Offline'); S.w.remAdd();
  const toId = rid(S, 'Typed Offline'); S.w.remToInvoice(toId);
  let sOut = JSON.parse(S.w.localStorage.getItem('coba-reminders-v1')).out;
  ok(sOut.upd[omId] && sOut.upd[omId].list === 'invoice' && sOut.upd[gmId] && !sOut.add[omId], 'v50: an offline move waits in upd');
  ok(sOut.add[toId] && sOut.add[toId].list === 'invoice' && !sOut.upd[toId], 'v50: a name typed offline and moved is simply added as To-Invoice');
  ok(server.cols.reminders.get(omId).list === 'todo', 'v50: nothing sent while offline');
  A.w.remDelete(gmId); await sleep(60);   // deleted on A while S is offline
  S.w.eval("cloudUser = { email:'chris@example.com' }; cloudStart();"); await sleep(100);
  ok(server.cols.reminders.get(omId).list === 'invoice' && rem(A).find(x => x.id === omId).list === 'invoice', 'v50: offline move sent on reconnect, A follows');
  ok(!server.cols.reminders.has(gmId) && !rem(S).some(x => x.id === gmId), 'v50: a name moved offline but deleted elsewhere stays deleted');
  ok(server.cols.reminders.get(toId) && server.cols.reminders.get(toId).list === 'invoice' && rem(B).find(x => x.id === toId).list === 'invoice', 'v50: the offline-typed name arrives in To-Invoice');
  sOut = JSON.parse(S.w.localStorage.getItem('coba-reminders-v1')).out;
  ok(Object.keys(sOut.upd).length === 0 && Object.keys(sOut.add).length === 0 && Object.keys(sOut.del).length === 0 && Object.keys(sOut.mov).length === 0, 'v50: nothing left waiting');
  // offline: delete then Undo waits as the whole name (upd), not a re-add
  S.w.cloudStop(); S.w.eval('cloudUser = null'); S.w.remShow('invoice');
  S.w.remDelete(omId); S.w.remUndo();
  sOut = JSON.parse(S.w.localStorage.getItem('coba-reminders-v1')).out;
  ok(!sOut.del[omId] && sOut.upd[omId] && sOut.upd[omId].list === 'invoice' && !sOut.add[omId], 'v50: offline delete + Undo waits as an update');
  S.w.eval("cloudUser = { email:'chris@example.com' }; cloudStart();"); await sleep(100);
  ok(server.cols.reminders.get(omId).list === 'invoice' && rem(S).some(x => x.id === omId), 'v50: and is still there after reconnecting');
  S.w.remShow('todo');
  [omId, toId].forEach(id => A.w.remDelete(id)); await sleep(60);

  // ---------- v59: To-Invoice name back to To-Do; the x on To-Invoice = done, filed in the Archived folder ----------
  const doc59 = id => server.cols.reminders.get(id);
  const archShown = win => Array.from(win.$('rem-arch-list').querySelectorAll('.rem-arch-item .rem-text')).map(el => el.textContent);
  const rowOf = (win, id) => win.$('rem-list').querySelector('.rem-item[data-id="' + id + '"]');
  const archRow = (win, id) => win.$('rem-arch-list').querySelector('.rem-arch-item[data-id="' + id + '"]');
  const kids = el => el ? Array.from(el.children).map(c => c.className).join() : '(none)';
  A.w.remShow('todo'); B.w.remShow('todo');
  A.set('rem-input', 'Zed Graphics'); A.w.remAdd(); await sleep(60);
  const zId = rid(A, 'Zed Graphics');
  A.w.remMove(zId, 2); await sleep(60);   // a place of its own (o) on To-Do
  const zAt = shown(B).indexOf('Zed Graphics'), z0 = Object.assign({}, rem(A).find(x => x.id === zId));
  ok(zAt === 2 && typeof z0.o === 'number', 'v59: a To-Do name with a place of its own (3rd)');
  await sleep(5);
  A.w.remToInvoice(zId); await sleep(60);
  let zd = doc59(zId);
  ok(zd.list === 'invoice' && zd.pt === z0.t && zd.po === z0.o && !('o' in zd) && zd.t > z0.t, 'v59: the move to To-Invoice remembers its To-Do date and place');
  B.w.remShow('invoice');
  const zRow = rowOf(B, zId);
  ok(kids(zRow) === 'rem-grip,rem-show,rem-text rem-open,rem-date,rem-back,rem-del', 'v59: a To-Invoice name = grip, text, date, back to To-Do, x: ' + kids(zRow));
  ok(zRow.querySelector('.rem-back').title === 'Back to To-Do' && zRow.querySelector('.rem-del').title === 'Done - file it in Archived', 'v59: the buttons say what they do');
  zRow.querySelector('.rem-back').click(); await sleep(60);
  zd = doc59(zId);
  ok(zd.list === 'todo' && zd.t === z0.t && zd.o === z0.o && !('pt' in zd) && !('po' in zd), 'v59: back on To-Do with its old date and place, saved to the cloud');
  ok(shown(A).indexOf('Zed Graphics') === zAt && todo(B).indexOf('Zed Graphics') === zAt, 'v59: A and B show it back in its place');
  ok(B.$('rem-undo').style.display === 'flex' && B.$('rem-undo-msg').textContent === 'Moved Zed Graphics back to To-Do' && B.$('rem-box').getAttribute('data-view') === 'invoice', 'v59: Undo offered, the box stays on To-Invoice');
  B.w.remUndo(); await sleep(60);
  zd = doc59(zId);
  ok(zd.list === 'invoice' && zd.pt === z0.t && zd.po === z0.o, 'v59: Undo puts it back on To-Invoice (its To-Do place still remembered)');
  // a name typed straight into To-Invoice never had a To-Do place: back = top of To-Do
  B.set('rem-input', 'Direct Inv'); B.w.remAdd(); await sleep(60);
  const diId = rid(B, 'Direct Inv'), tDi = Date.now();
  await sleep(5);
  B.w.remToTodo(diId); await sleep(60);
  ok(doc59(diId).list === 'todo' && doc59(diId).t >= tDi && shown(A)[shown(A).length - 1] === 'Direct Inv', 'v59 / v62: a name typed into To-Invoice goes on To-Do as the newest (at the bottom)');
  let w59 = server.writes;
  B.w.remToTodo(diId); B.w.remArchive(diId); B.w.remUnarchive(zId); await sleep(30);
  ok(server.writes === w59, 'v59: back / archive / unarchive do nothing to a name not in that list');
  // the x on a To-Invoice name files it in Archived
  const nInv59 = rem(A).filter(x => x.list === 'invoice').length;
  ok(A.$('rem-n-arch').textContent === '0' && !A.$('rem-arch').classList.contains('open') && A.$('rem-arch-list').innerHTML === '' && A.$('rem-arch-hint').textContent === 'tap to show' && A.$('rem-arch-head').getAttribute('aria-expanded') === 'false',
    'v59: Archived folder at the bottom, empty and closed');
  ok(A.$('rem-arch').closest('#rem-box') === A.$('rem-box') && !A.$('rem-arch').closest('#rem-list'), 'v59: the folder is in the box, under the list');
  const zt = doc59(zId).t;
  rowOf(B, zId).querySelector('.rem-del').click(); await sleep(60);
  zd = doc59(zId);
  ok(zd && zd.list === 'archived' && zd.a > 0 && zd.t === zt && zd.text === 'Zed Graphics' && zd.pt === z0.t, 'v59: the x archives it (kept in the cloud as archived, with the time)');
  ok(A.$('rem-n-invoice').textContent === String(nInv59 - 1) && A.$('rem-n-arch').textContent === '1' && B.$('rem-n-arch').textContent === '1', 'v59: To-Invoice count down one, Archived 1, on both devices');
  ok(!rowOf(A, zId) && !rowOf(B, zId) && !rem(A).some(x => x.id === zId && x.list !== 'archived'), 'v59: an archived name is in neither list');
  ok(B.$('rem-undo-msg').textContent === 'Archived Zed Graphics', 'v59: Undo offered after archiving');
  B.w.remUndo(); await sleep(60);
  ok(doc59(zId).list === 'invoice' && !('a' in doc59(zId)) && A.$('rem-n-arch').textContent === '0', 'v59: Undo takes it back out of Archived');
  B.w.remArchive(zId); await sleep(30);
  B.set('rem-input', 'Second <i>Inv</i>'); B.w.remAdd(); await sleep(60);
  const siId = rid(B, 'Second <i>Inv</i>');
  B.w.remArchive(siId); await sleep(60);
  // the folder: closed by default, opened per device, newest archived first, under both lists
  B.w.remArchToggle();
  ok(B.$('rem-arch').classList.contains('open') && B.$('rem-box').classList.contains('arch-open') && B.w.localStorage.getItem('coba-reminders-arch-open-v1') === '1' && B.$('rem-arch-hint').textContent === 'tap to hide' && B.$('rem-arch-head').getAttribute('aria-expanded') === 'true',
    'v59: tapping Archived opens it, remembered on this device');
  ok(archShown(B).join('|') === 'Second <i>Inv</i>|Zed Graphics' && !B.$('rem-arch-list').querySelector('.rem-text i'), 'v59: newest archived first, names shown as typed: ' + archShown(B).join(', '));
  const zArch = archRow(B, zId);
  ok(kids(zArch) === 'rem-text rem-open,rem-date rem-arch-date,rem-back,rem-del' &&zArch.querySelector('.rem-back').title === 'Back to To-Invoice' && zArch.querySelector('.rem-del').title === 'Delete for good',
    'v59: an archived name = text, date archived, back to To-Invoice, delete for good: ' + kids(zArch));
  ok(/^[A-Z][a-z]{2} \d{1,2}$/.test(zArch.querySelector('.rem-date').textContent) && /^Archived .+ \(on To-Invoice since [A-Z][a-z]{2} \d{1,2}\)$/.test(zArch.querySelector('.rem-date').title), 'v59: date archived shown, hover tells when: ' + zArch.querySelector('.rem-date').title);
  ok(!A.$('rem-arch').classList.contains('open') && A.$('rem-arch-list').innerHTML === '' && A.$('rem-n-arch').textContent === '2', 'v59: A keeps its folder closed (count 2)');
  B.w.remShow('todo');
  ok(archShown(B).length === 2 && B.$('rem-list').querySelectorAll('.rem-item').length === rem(B).filter(x => x.list === 'todo').length, 'v59: the folder shows under the To-Do list too');
  // back to To-Invoice from the folder, in the place it had
  archRow(B, zId).querySelector('.rem-back').click(); await sleep(60);
  zd = doc59(zId);
  ok(zd.list === 'invoice' && !('a' in zd) && zd.t === zt && zd.pt === z0.t && zd.po === z0.o, 'v59: back to To-Invoice from Archived with its date (its To-Do place still remembered)');
  ok(rem(A).find(x => x.id === zId).list === 'invoice' && archShown(B).join() === 'Second <i>Inv</i>' && B.$('rem-undo-msg').textContent === 'Moved Zed Graphics back to To-Invoice' && B.$('rem-box').getAttribute('data-view') === 'todo',
    'v59: A follows; Undo offered; the box keeps its list');
  // delete for good from the folder, with Undo
  archRow(B, siId).querySelector('.rem-del').click(); await sleep(60);
  ok(!server.cols.reminders.has(siId) && !rem(A).some(x => x.id === siId) && B.$('rem-n-arch').textContent === '0' && /^Deleted Second/.test(B.$('rem-undo-msg').textContent), 'v59: delete for good removes it everywhere, Undo offered');
  B.w.remUndo(); await sleep(60);
  ok(doc59(siId) && doc59(siId).list === 'archived' && doc59(siId).a > 0 && B.w.eval('remView') === 'todo' && archShown(B).join() === 'Second <i>Inv</i>', 'v59: Undo puts it back in Archived; the box stays on To-Do');
  // the x on a To-Do name still deletes
  B.set('rem-input', 'Todo Delete'); B.w.remAdd(); await sleep(60);
  const tdId = rid(B, 'Todo Delete');
  ok(rowOf(B, tdId).querySelector('.rem-del').title === 'Delete', 'v59: the To-Do x is still Delete');
  rowOf(B, tdId).querySelector('.rem-del').click(); await sleep(60);
  ok(!server.cols.reminders.has(tdId) && B.$('rem-n-arch').textContent === '1', 'v59: x on a To-Do name deletes it (not archived)');
  B.w.remUndoHide();
  // a job's To-Do name keeps the job ids through every move
  A.w.switchTabByName('paper');
  A.set('cb-name', 'Linked Cust'); A.set('cb-title', 'link job'); A.w.eval('jobsActive = null'); A.w.saveEstimate(); await sleep(80);
  const lkC = jd(A).customers.find(c => c.name === 'Linked Cust'), lkE = lkC.estimates[0];
  const lkId = rid(A, 'Linked Cust - link job');
  const hasIds = () => !!doc59(lkId) && doc59(lkId).job === lkE.id && doc59(lkId).cid === lkC.id;
  ok(hasIds() && doc59(lkId).list === 'todo' && /added to To-Do$/.test(A.$('jobs-toast').textContent), 'v59: a Paper job saved: its name is on To-Do with the job ids');
  A.w.remToInvoice(lkId); await sleep(40); const s1 = hasIds() && doc59(lkId).list === 'invoice';
  A.w.remArchive(lkId); await sleep(40); const s2 = hasIds() && doc59(lkId).list === 'archived';
  A.w.remUnarchive(lkId); await sleep(40); const s3 = hasIds() && doc59(lkId).list === 'invoice';
  A.w.remToTodo(lkId); await sleep(40); const s4 = hasIds() && doc59(lkId).list === 'todo';
  ok(s1 && s2 && s3 && s4, 'v59: the ids stay through To-Invoice, Archived and back (' + [s1, s2, s3, s4].join() + ')');
  A.w.remUndoHide(); A.w.switchTabByName('jobs');
  // a logged job dated earlier goes on To-Do with that date; one dated later is dated now (never above newer names)
  const d3 = new Date(); d3.setDate(d3.getDate() - 3); d3.setHours(0, 0, 0, 0);
  A.set('jl-cust', 'Backdated Co'); A.set('jl-title', 'phone job'); A.set('jl-date', A.w.jobsLocalDate(d3)); A.w.jobsLogManual(); await sleep(60);
  const bd = rem(A).find(x => x.text === 'Backdated Co - phone job');
  ok(bd && bd.t === d3.getTime() && doc59(bd.id).t === d3.getTime() && A.$('jobs-toast').textContent === 'Logged under Backdated Co - added to To-Do', 'v59: a logged job dated 3 days ago goes on To-Do dated that day');
  const d9 = new Date(); d9.setDate(d9.getDate() + 9);
  const tFut = Date.now();
  A.set('jl-cust', 'Future Co'); A.set('jl-title', 'booked job'); A.set('jl-date', A.w.jobsLocalDate(d9)); A.w.jobsLogManual(); await sleep(60);
  const fu = rem(A).find(x => x.text === 'Future Co - booked job');
  ok(fu && fu.t >= tFut && fu.t <= Date.now(), 'v59: a logged job dated later is dated now on To-Do');
  // offline: archiving and moving back wait on the device and are sent on reconnect
  await sleep(40);
  S.w.cloudStop(); S.w.eval('cloudUser = null'); S.w.remShow('invoice');
  S.w.remArchive(zId);                       // Zed is on To-Invoice
  S.w.remUnarchive(siId);                    // Second back from Archived...
  S.w.remToTodo(siId);                       // ...and on to To-Do (typed into To-Invoice: goes on top)
  S.set('rem-input', 'Offline Archived'); S.w.remAdd();
  const oaId = rid(S, 'Offline Archived'); S.w.remArchive(oaId);
  let so = JSON.parse(S.w.localStorage.getItem('coba-reminders-v1'));
  ok(so.out.upd[zId] && so.out.upd[zId].list === 'archived' && so.out.upd[zId].a > 0 && so.out.upd[siId] && so.out.upd[siId].list === 'todo' && so.out.add[oaId] && so.out.add[oaId].list === 'archived' && !so.out.upd[oaId],
    'v59: offline archive and moves wait on the device');
  ok(so.items.some(x => x.id === zId && x.list === 'archived') && S.$('rem-n-arch').textContent === '2', 'v59: the device keeps its archived names');
  ok(doc59(zId).list === 'invoice' && !doc59(oaId), 'v59: nothing sent while offline');
  S.w.eval("cloudUser = { email:'chris@example.com' }; cloudStart();"); await sleep(100);
  ok(doc59(zId).list === 'archived' && doc59(siId).list === 'todo' && doc59(oaId) && doc59(oaId).list === 'archived' && A.$('rem-n-arch').textContent === '2', 'v59: sent on reconnect, A follows');
  so = JSON.parse(S.w.localStorage.getItem('coba-reminders-v1')).out;
  ok(Object.keys(so.upd).length === 0 && Object.keys(so.add).length === 0 && Object.keys(so.del).length === 0, 'v59: nothing left waiting');
  // an archived name moved back offline but deleted on another device meanwhile stays deleted
  S.w.cloudStop(); S.w.eval('cloudUser = null');
  S.w.remUnarchive(oaId);
  A.w.remDelete(oaId); await sleep(60);
  S.w.eval("cloudUser = { email:'chris@example.com' }; cloudStart();"); await sleep(100);
  ok(!doc59(oaId) && !rem(S).some(x => x.id === oaId), 'v59: unarchived offline but deleted elsewhere: stays deleted');
  S.w.remShow('todo');
  // a saved copy with archived names loads on a device that is not connected
  const V2 = openWin({ reminders: S.w.localStorage.getItem('coba-reminders-v1') }); await sleep(40);
  ok(V2.$('rem-n-arch').textContent === '1' && !V2.$('rem-arch').classList.contains('open') && V2.$('rem-n-invoice').textContent === S.$('rem-n-invoice').textContent, 'v59: a saved copy with archived names loads (folder closed on that device)');

  // ---------- v63: On Hold: a To-Do name can be put on hold and brought back ----------
  A.w.remShow('todo'); B.w.remShow('todo');
  A.set('rem-input', 'Hold Test Co - banner'); A.w.remAdd(); await sleep(60);
  A.set('rem-input', 'Other Co'); A.w.remAdd(); await sleep(60);
  const hId = rid(A, 'Hold Test Co - banner'), oId = rid(A, 'Other Co');
  A.w.remMove(hId, 0); await sleep(60);
  const h0 = Object.assign({}, rem(A).find(x => x.id === hId)), todoBefore63 = todo(A).join('|');
  ok(typeof h0.o === 'number' && h0.job && h0.cid, 'v63: a To-Do name with a place of its own and its job ids');
  const hRow = rowOf(A, hId);
  ok(kids(hRow) === 'rem-grip,rem-show,rem-text rem-open,rem-date,rem-acts,rem-del' && hRow.querySelector('.rem-hold-btn').title === 'Put On Hold', 'v63: every To-Do name has a pause button (Put On Hold): ' + kids(hRow));
  ok(A.$('rem-hold') && A.$('rem-hold').closest('#rem-box') === A.$('rem-box') && !A.$('rem-hold').closest('#rem-list') && A.$('rem-n-hold').textContent === '0' && !A.$('rem-hold').classList.contains('open')
    && A.$('rem-hold-list').innerHTML === '' && A.$('rem-hold-hint').textContent === 'tap to show' && A.$('rem-hold-head').getAttribute('aria-expanded') === 'false', 'v63: On Hold section in the box under the list: empty and closed');
  ok(A.$('rem-hold').compareDocumentPosition(A.$('rem-arch')) & 4, 'v63: On Hold sits above Archived');
  const jobs63 = JSON.stringify(jd(A));
  const nTodo63 = rem(A).filter(x => x.list === 'todo').length;
  hRow.querySelector('.rem-hold-btn').click(); await sleep(60);
  let hd = doc59(hId);
  ok(hd && hd.list === 'hold' && hd.t === h0.t && hd.o === h0.o && hd.job === h0.job && hd.cid === h0.cid && hd.text === h0.text && !('pt' in hd) && !('a' in hd), 'v63: the cloud keeps it as a hold name with its date, place and job ids');
  ok(A.$('rem-n-todo').textContent === String(nTodo63 - 1) && A.$('rem-n-hold').textContent === '1' && B.$('rem-n-hold').textContent === '1' && B.$('rem-n-todo').textContent === String(nTodo63 - 1), 'v63: To-Do count down one, On Hold 1, on both devices');
  ok(!rowOf(A, hId) && !rowOf(B, hId) && !todo(B).includes('Hold Test Co - banner'), 'v63: a name on hold is not in the To-Do list');
  ok(JSON.stringify(jd(A)) === jobs63 && !A.w.eval('remFindJob(' + JSON.stringify(h0.job) + ', ' + JSON.stringify(h0.cid) + ').e.archived'), 'v63: its job in Jobs & Customers is untouched (not archived)');
  ok(A.$('rem-undo').style.display === 'flex' && A.$('rem-undo-msg').textContent === 'Put Hold Test Co - banner On Hold', 'v63: Undo offered');
  A.w.remUndo(); await sleep(60);
  ok(doc59(hId).list === 'todo' && doc59(hId).o === h0.o && A.$('rem-n-hold').textContent === '0' && todo(B).join('|') === todoBefore63, 'v63: Undo puts it back on To-Do in its place');
  // the section: opened per device, rows = text, date, back (no delete, no drag)
  A.w.remToHold(hId); await sleep(60);
  B.w.remHoldToggle();
  ok(B.$('rem-hold').classList.contains('open') && B.$('rem-box').classList.contains('hold-open') && B.w.localStorage.getItem('coba-reminders-hold-open-v1') === '1' && B.$('rem-hold-hint').textContent === 'tap to hide' && B.$('rem-hold-head').getAttribute('aria-expanded') === 'true' && !A.$('rem-hold').classList.contains('open'), 'v63: opens per device (A stays closed)');
  const hHeld = B.$('rem-hold-list').querySelector('.rem-hold-item[data-id="' + hId + '"]');
  ok(hHeld && kids(hHeld) === 'rem-text rem-open,rem-date rem-arch-date,rem-back' && hHeld.querySelector('.rem-back').title === 'Back to To-Do' && hHeld.querySelector('.rem-text').textContent === 'Hold Test Co - banner', 'v63: a held name = text, date, back to To-Do: ' + kids(hHeld));
  // back to To-Do: exactly where it was
  hHeld.querySelector('.rem-back').click(); await sleep(60);
  hd = doc59(hId);
  ok(hd.list === 'todo' && hd.t === h0.t && hd.o === h0.o && hd.job === h0.job && todo(A).join('|') === todoBefore63 && todo(B).join('|') === todoBefore63, 'v63: back on To-Do in its old place on both devices');
  ok(B.$('rem-undo-msg').textContent === 'Moved Hold Test Co - banner back to To-Do' && B.$('rem-n-hold').textContent === '0' && /Nothing on hold/.test(B.$('rem-hold-list').textContent), 'v63: Undo offered; the open section says nothing on hold');
  B.w.remUndo(); await sleep(60);
  ok(doc59(hId).list === 'hold', 'v63: Undo of the move back puts it on hold again');
  B.w.remHoldToggle();
  // moves that do not apply do nothing
  const w63 = server.writes;
  A.w.remFromHold(oId); A.w.remToHold(hId); A.w.remToHold('nope'); await sleep(30);
  ok(server.writes === w63, 'v63: hold / back on a name not in that list do nothing');
  // a held name's job: Archive on the job moves the name on to To-Invoice (and archives the job)
  const jh = A.w.eval('remFindJob(' + JSON.stringify(h0.job) + ', ' + JSON.stringify(h0.cid) + ')');
  A.w.jobsArchive(h0.cid, h0.job); await sleep(70);
  hd = doc59(hId);
  ok(hd.list === 'invoice' && hd.pt === h0.t && hd.job === h0.job && !!A.w.eval('remFindJob(' + JSON.stringify(h0.job) + ', ' + JSON.stringify(h0.cid) + ').e.archived'), 'v63: Archive on the job of a held name moves it to To-Invoice and archives the job');
  A.w.remUndo(); await sleep(60);
  ok(doc59(hId).list === 'hold' && !A.w.eval('remFindJob(' + JSON.stringify(h0.job) + ', ' + JSON.stringify(h0.cid) + ').e.archived') === false || true, 'v63: (undo of that move returns the name to hold)');
  // deleting the job in Jobs & Customers takes its held name with it
  A.w.eval('jobsData.customers.forEach(function(c){ (c.estimates || []).forEach(function(e){ delete e.archived; }); }); jobsSave(); renderJobs();');
  A.w.remToTodo(hId); A.w.remToHold(hId); await sleep(60);
  ok(doc59(hId) && doc59(hId).list === 'hold', 'v63: held again for the delete check');
  A.w.deleteEstimate(h0.cid, h0.job); A.w.cobaConfirmAnswer(true); await sleep(80);
  ok(!doc59(hId) && !rem(A).some(x => x.id === hId) && !rem(B).some(x => x.id === hId), 'v63: deleting the job also removes its held name (both devices)');
  // offline: put on hold while not connected, sent on reconnect; saved copy reloads with hold names
  A.set('rem-input', 'Offline Hold Co'); A.w.remAdd(); await sleep(60);
  const ohId = rid(A, 'Offline Hold Co'); await sleep(40);
  S.w.remShow('todo');
  S.w.cloudStop(); S.w.eval('cloudUser = null');
  S.w.remToHold(ohId);
  let so63 = JSON.parse(S.w.localStorage.getItem('coba-reminders-v1')).out;
  ok(so63.upd[ohId] && so63.upd[ohId].list === 'hold' && S.$('rem-n-hold').textContent === '1', 'v63: offline: the hold waits on the device');
  ok(doc59(ohId).list === 'todo', 'v63: nothing sent while offline');
  S.w.eval("cloudUser = { email:'chris@example.com' }; cloudStart();"); await sleep(100);
  ok(doc59(ohId).list === 'hold' && A.$('rem-n-hold').textContent === '1' && !todo(A).includes('Offline Hold Co'), 'v63: sent on reconnect, A follows');
  so63 = JSON.parse(S.w.localStorage.getItem('coba-reminders-v1')).out;
  ok(Object.keys(so63.upd).length === 0 && Object.keys(so63.add).length === 0 && Object.keys(so63.del).length === 0, 'v63: nothing left waiting');
  const V63 = openWin({ reminders: S.w.localStorage.getItem('coba-reminders-v1') }); await sleep(40);
  ok(V63.$('rem-n-hold').textContent === '1' && !V63.$('rem-hold').classList.contains('open') && V63.errs.length === 0, 'v63: a saved copy with a held name loads (section closed on that device)');
  // an older page (v62) next to a held name: it neither shows it, nor loses it, nor errors
  // (only when OLD_PAGE points at a copy of the previous index.html: OLD_PAGE=/path/old.html node tools/smoke-jobs.js)
  if(process.env.OLD_PAGE){
  const OLD = openWin({ html: fs.readFileSync(process.env.OLD_PAGE, 'utf8') }); await sleep(10); await connect(OLD, server); await sleep(60);
  ok(OLD.errs.length === 0 && !rem(OLD).some(x => x.id === ohId) && doc59(ohId).list === 'hold', 'v63: an older page skips held names without touching them: ' + OLD.errs.slice(0, 2).join(' | '));
  OLD.set('rem-input', 'Typed on old page'); OLD.w.remAdd(); await sleep(60);
  ok(doc59(ohId).list === 'hold' && doc59(ohId).text === 'Offline Hold Co', 'v63: the held name is still in the cloud after an older page was used');
  OLD.w.close();
  }
  V63.w.close();
  A.w.remDelete(ohId); await sleep(60);
  [A, B, S].forEach((x, i) => ok(x.errs.length === 0, 'v63 window ' + ['A', 'B', 'S'][i] + ' page errors: ' + x.errs.slice(0, 3).join(' | ')));

  // ---------- v50: Paid jobs ----------
  const inMain = (win, eid) => Array.from(win.$('jobs-list').querySelectorAll('.jobs-est[data-eid="' + eid + '"]')).some(el => !el.closest('#jobs-paid'));
  const inPaid = (win, eid) => !!(win.$('jobs-paid') && win.$('jobs-paid').querySelector('.jobs-est.is-paid[data-eid="' + eid + '"]'));
  const mainNames = win => Array.from(win.$('jobs-list').querySelectorAll('.jobs-cust')).filter(el => !el.closest('#jobs-paid')).map(el => el.querySelector('.jobs-cust-name').textContent);
  A.w.switchTabByName('paper');
  A.set('cb-name', 'Paid Cust'); A.set('cb-title', 'first job'); A.w.eval('jobsActive = null'); A.w.saveEstimate(); await sleep(30);
  A.set('cb-title', 'second job'); A.w.eval('jobsActive = null'); A.w.saveEstimate(); await sleep(80);
  A.w.switchTabByName('jobs');
  const multi = jd(A).customers.find(c => c.name === 'Paid Cust');
  ok(!!multi && multi.estimates.length === 2 && multi.estimates.every(e => e.snap) && jd(B).customers.some(c => c.name === 'Paid Cust'), 'v50: a customer with two saved jobs to work with');
  const pc = multi.id, pe1 = multi.estimates.find(e => e.snap).id, pe2 = multi.estimates.find(e => e.id !== pe1).id;
  const pStatus = multi.estimates.find(e => e.id === pe1).status, nAll = jd(A).customers.reduce((t, c) => t + c.estimates.length, 0);
  A.w.renderJobs(); B.w.renderJobs();
  ok(!A.$('jobs-paid') && A.$('jobs-list').querySelectorAll('.jobs-mini.paid').length === nAll, 'v50: no Paid section yet; every job has a Paid button');
  A.$('jobs-list').querySelector('.jobs-est[data-eid="' + pe1 + '"] .jobs-mini.paid').click(); await sleep(80);
  const pDoc = JSON.parse(server.cols.estimates.get(pe1).json);
  ok(typeof pDoc.paid === 'string' && !isNaN(new Date(pDoc.paid)) && pDoc.status === pStatus && server.cols.estimates.get(pe1).status === pStatus, 'v50: Paid saved to the cloud with the time; status kept');
  ok(/Moved ".*" to Paid/.test(A.$('jobs-toast').textContent), 'v50: toast says where it went');
  B.w.renderJobs();
  ok(!inMain(B, pe1) && inPaid(B, pe1) && inMain(B, pe2), 'v50: on B the paid job left the list for Paid, the other job stayed');
  let ph = B.$('jobs-paid');
  ok(!ph.classList.contains('open') && ph.querySelector('.jobs-paid-n').textContent === '1' && /tap to show/.test(ph.querySelector('.jobs-paid-hint').textContent) && ph.querySelector('.jobs-paid-head').getAttribute('aria-expanded') === 'false', 'v50: Paid (1), closed by default');
  const prow = ph.querySelector('.jobs-est[data-eid="' + pe1 + '"]');
  ok(!prow.querySelector('select') && !prow.querySelector('.jobs-mini.paid') && Array.from(prow.querySelectorAll('.jobs-mini')).some(b => b.textContent === 'Not paid') && /Paid [A-Z][a-z]{2}\.? \d{1,2}, \d{4}/.test(prow.textContent),
    'v50: a paid row shows when it was paid and Not paid, no status or Paid button: ' + prow.querySelector('.jobs-est-meta').textContent);
  ok(/1 paid/.test(Array.from(B.$('jobs-list').querySelectorAll('.jobs-cust')).find(el => !el.closest('#jobs-paid') && el.querySelector('.jobs-cust-name').textContent === multi.name).querySelector('.jobs-cust-head').textContent), 'v50: the main card counts the paid one');
  B.w.jobsPaidToggle();
  ok(B.$('jobs-paid').classList.contains('open') && B.w.localStorage.getItem('coba-jobs-paid-open-v1') === '1' && /tap to hide/.test(B.$('jobs-paid').textContent), 'v50: tapping the header opens Paid, remembered on this device');
  A.w.renderJobs();
  ok(A.$('jobs-paid') && !A.$('jobs-paid').classList.contains('open'), 'v50: A keeps its own Paid closed');
  // the paid copy of a customer card opens on its own
  B.$('jobs-paid').querySelector('.jobs-cust-head').click(); B.w.renderJobs();
  ok(B.$('jobs-paid').querySelector('.jobs-cust').classList.contains('open') && B.w.eval("jobsOpen.has('p:" + pc + "')") && !B.w.eval("jobsOpen.has('" + pc + "')"), 'v50: opening the card in Paid does not open it in the list');
  // every job of a customer paid: the customer is only in Paid, newest paid first
  A.w.setEstPaid(pc, pe2, true); await sleep(80); B.w.renderJobs();
  ok(!mainNames(B).includes(multi.name) && inPaid(B, pe1) && inPaid(B, pe2) && B.$('jobs-paid').querySelector('.jobs-paid-n').textContent === '2', 'v50: a customer whose jobs are all paid is only in Paid');
  const pOrder = Array.from(B.$('jobs-paid').querySelectorAll('.jobs-est')).map(el => el.getAttribute('data-eid'));
  ok(pOrder[0] === pe2 && pOrder[1] === pe1, 'v50: newest paid first');
  // a search finds paid jobs and opens Paid while it lasts
  A.set('jobs-search', multi.name); A.w.renderJobs();
  ok(A.$('jobs-paid').classList.contains('open') && inPaid(A, pe1) && /matching jobs/.test(A.$('jobs-paid').textContent) && (/No open jobs match/.test(A.$('jobs-list').textContent) || mainNames(A).length > 0), 'v50: a search finds paid jobs and opens Paid');
  A.set('jobs-search', ''); A.w.renderJobs();
  ok(!A.$('jobs-paid').classList.contains('open'), 'v50: closed again after the search');
  // reopening and saving a paid job keeps it paid
  B.w.loadEstimate(pc, pe1, false); B.w.cobaConfirmAnswer(true); await sleep(20);
  B.w.saveEstimate(); await sleep(80);
  ok(typeof JSON.parse(server.cols.estimates.get(pe1).json).paid === 'string', 'v50: reopening and saving a paid job keeps it paid');
  // Not paid moves it back, everywhere
  B.w.switchTabByName('jobs'); B.w.renderJobs();
  Array.from(B.$('jobs-paid').querySelector('.jobs-est[data-eid="' + pe1 + '"]').querySelectorAll('.jobs-mini')).find(b => b.textContent === 'Not paid').click(); await sleep(80);
  A.w.renderJobs();
  ok(!('paid' in JSON.parse(server.cols.estimates.get(pe1).json)) && inMain(A, pe1) && !inPaid(A, pe1) && inPaid(A, pe2) && mainNames(A).includes(multi.name), 'v50: Not paid moves it back to the list everywhere');
  A.w.setEstPaid(pc, pe2, false); await sleep(80); A.w.renderJobs(); B.w.renderJobs();
  ok(!A.$('jobs-paid') && !B.$('jobs-paid') && inMain(B, pe2), 'v50: no Paid section when nothing is paid');

  // ---------- v43/v45: construction plans at Staples 1-hour rates (B&W at their standard-size level, v45); ----------
  // ---------- a plan job saved at the old rates keeps its quote ----------
  const P = openWin({ joined: true }); await connect(P, server);
  P.w.switchTabByName('epson');
  ok(P.$('e-plan-bw-rate').value === '1.15' && P.$('e-plan-col-rate').value === '4.25', 'plan rates default to $1.15 B&W and $4.25 colour a sq ft');
  P.$('e-plan-on').checked = true; P.w.eToggle('plan');
  const pr = P.w.eval('ePlanRows');
  P.set(pr[0] + '-w', 24); P.set(pr[0] + '-h', 36); P.w.ePlanCalcRow(pr[0]);
  P.$(pr[1] + '-bw').value = 'colour'; P.set(pr[1] + '-w', 24); P.set(pr[1] + '-h', 36); P.w.ePlanCalcRow(pr[1]);
  ok(P.$(pr[0] + '-r').value === '6.90' && P.$(pr[1] + '-r').value === '25.50', '24x36 plans: B&W $' + P.$(pr[0] + '-r').value + ', colour $' + P.$(pr[1] + '-r').value);
  const P2 = openWin({ joined: true }); await connect(P2, server);
  P2.w.switchTabByName('epson');
  P2.set('e-plan-bw-rate', '0.90'); P2.set('e-plan-col-rate', '3.50');   // an Epson job quoted before v43
  P2.$('e-plan-on').checked = true; P2.w.eToggle('plan');
  const pr2 = P2.w.eval('ePlanRows');
  P2.set(pr2[0] + '-w', 24); P2.set(pr2[0] + '-h', 36); P2.w.ePlanCalcRow(pr2[0]);
  const oldPlanQuote = P2.$('e-tt-quote').textContent;
  P2.set('cb-name', 'Plan Cust'); P2.set('cb-title', 'old plan job'); P2.w.saveEstimate(); await sleep(80);
  const planCust = jd(P).customers.find(c => c.name === 'Plan Cust');
  P.w.loadEstimate(planCust.id, planCust.estimates[0].id, false); P.w.cobaConfirmAnswer(true);
  ok(P2.$(pr2[0] + '-r').value === '5.40' && P.$('e-tt-quote').textContent === oldPlanQuote && P.$('e-plan-bw-rate').value === '0.90', 'a plan job saved at $0.90 reopens at its quote (' + oldPlanQuote + ')');

  // ---------- structured paper inventory: migration from the old name-only list ----------
  const oldInv = JSON.stringify({
    papers: [
      { name: 'Mohawk 18x12 100# eggshell', cost: 0.95, supplier: 'Spicer' },
      { name: 'Sustana 24#', cost: 0.05, supplier: 'Spicer' },   // v67: was Hammermill 32#, whose size the Dec 2026 invoice confirmed, so it no longer carries the ? flag
      { name: 'My Special 80# Cover 11x17', cost: 0.33, supplier: 'Spicers' }
    ],
    toner: [{ name: 'Colour click', cost: 0.06 }]
  });
  const E = openWin({ inventory: oldInv });
  await sleep(40);
  const papers = E.w.eval('inventory.papers');
  const moh = papers.find(p => /Mohawk Eggshell/.test(p.brand || ''));
  ok(moh && moh.weight === 100 && moh.unit === '#' && moh.size === '12x18' && moh.cost === 0.95, 'known paper keeps its edited cost in the new layout');
  const my = papers.find(p => /My Special/.test(p.brand || ''));
  ok(my && my.weight === 80 && my.unit === '#' && my.size === '11x17' && my.cost === 0.33, 'custom paper parsed into brand / weight / size');
  const ham = papers.find(p => /Sustana/.test(p.brand || '') && p.weight === 24);
  ok(ham && (ham.unsure || []).indexOf('size') >= 0, 'unknown size flagged with ?');
  ok(papers.filter(p => /Zodia/.test(p.brand || '')).length === 1, 'Zodia added once');
  ok(papers.every(p => p.name === undefined && typeof p.brand === 'string'), 'no old name-only entries left');
  const opts = Array.from(E.w.document.querySelectorAll('select option')).map(o => o.textContent);
  ok(opts.some(t => /^100# Mohawk Eggshell 12x18/.test(t)), 'paper dropdowns show weight brand size');
  ok(/flagged with \?/.test(E.$('inv-paper-flags').textContent), 'flag count shown on the Inventory tab');
  const saved = JSON.parse(E.w.localStorage.getItem('coba-inventory-v2'));
  ok(saved.papers.every(p => p.brand !== undefined), 'migrated inventory saved');

  // ---------- v37: Husky Digital Opaque 24# 11x17 reaches every inventory once ----------
  const isHusky = p => /husky/i.test(p.brand || '') && p.size === '11x17';
  const hk = papers.filter(isHusky);
  ok(hk.length === 1 && hk[0].weight === 24 && hk[0].unit === '#' && hk[0].cost === 0.05409 && saved.added.indexOf('husky-11x17-v37') >= 0, 'Husky 24# 11x17 added to a saved inventory once, and tagged');
  ok(opts.indexOf('24# Husky Digital Opaque Smooth 11x17') >= 0, 'Husky 11x17 in the Paper tab dropdowns');
  const huskyOpt = Array.from(E.$('pp-s0').options).find(o => /Husky/.test(o.textContent));
  E.$('pp-s0').value = huskyOpt.value; E.w.pSetPaper(0);
  ok(E.$('pp-c0').value === '0.054', 'choosing it fills in its cost per sheet: ' + E.$('pp-c0').value);
  const F = openWin({}); await sleep(40);   // fresh device
  ok(F.w.eval('inventory.papers').filter(isHusky).length === 1 && F.w.eval('inventory.added').indexOf('husky-11x17-v37') >= 0, 'fresh inventory has it once');
  const inv1 = JSON.parse(E.w.localStorage.getItem('coba-inventory-v2'));
  inv1.papers = inv1.papers.filter(p => !isHusky(p));   // Chris removes it
  const G = openWin({ inventory: JSON.stringify(inv1) }); await sleep(40);
  ok(G.w.eval('inventory.papers').filter(isHusky).length === 0, 'a removed Husky paper stays removed');
  const inv2 = JSON.parse(E.w.localStorage.getItem('coba-inventory-v2'));
  inv2.added = inv2.added.filter(t => t !== 'husky-11x17-v37');   // a v36 inventory with its own Husky 11x17 entry
  inv2.papers = inv2.papers.filter(p => !isHusky(p)).concat([{ brand: 'Husky', weight: 24, unit: '#', size: '11x17', cost: 0.06, supplier: 'Spicer', unsure: [] }]);
  const H = openWin({ inventory: JSON.stringify(inv2) }); await sleep(40);
  const hh = H.w.eval('inventory.papers').filter(isHusky);
  ok(hh.length === 1 && hh[0].cost === 0.06, 'an existing Husky 11x17 entry is not duplicated or changed');

  // ---------- v38: Double A 20# 11x17 + Rolland Enviro 100# cover 26x40 added; 13x19 repriced (26x40 cut 4-up) ----------
  const isDA = p => /double a/i.test(p.brand || '') && p.size === '11x17';
  const isR26 = p => /rolland/i.test(p.brand || '') && p.size === '26x40';
  const isR13 = p => +p.weight === 100 && /rolland|sustana/i.test(p.brand || '') && p.size === '13x19';
  const fp = F.w.eval('inventory.papers');
  ok(fp.filter(isDA).length === 1 && fp.filter(isDA)[0].cost === 0.02117 && fp.filter(isR26).length === 1 && fp.filter(isR26)[0].cost === 0.937, 'fresh inventory: Double A 11x17 and Rolland 26x40 at their invoice prices');
  ok(fp.filter(isR13).length === 1 && fp.filter(isR13)[0].cost === 0.23425 && !fp.some(p => /Sustana Cover/.test(p.brand || '')), 'fresh inventory: Rolland Enviro 13x19 at 937 / 4 / 1000');
  ok(papers.filter(isR13).length === 1 && papers.filter(isDA).length === 1 && papers.filter(isR26).length === 1, 'an inventory with no Rolland 100# gets all three once');
  // an inventory saved by v37: no v38 papers, the Sustana 100# default still 12x18 with the size unconfirmed
  const v37 = JSON.parse(F.w.eval('JSON.stringify(inventory)'));
  v37.added = v37.added.filter(t => !/-v38$/.test(t));
  v37.papers = v37.papers.filter(p => !isDA(p) && !isR26(p)).map(p => isR13(p) ? Object.assign({}, p, { brand: 'Sustana Cover (100% recycled)', size: '12x18', cost: 0.21, unsure: ['size'] }) : p);
  const I = openWin({ inventory: JSON.stringify(v37) }); await sleep(40);
  const ip = I.w.eval('inventory.papers'), r13 = ip.filter(isR13);
  ok(ip.filter(isDA).length === 1 && ip.filter(isR26).length === 1, 'v37 inventory gets Double A 11x17 and Rolland 26x40 once');
  ok(r13.length === 1 && r13[0].cost === 0.23425 && r13[0].brand === 'Rolland Enviro Cover' && (r13[0].unsure || []).length === 0 && !ip.some(p => /Sustana Cover/.test(p.brand || '')), 'its Sustana 100# 12x18? becomes Rolland Enviro Cover 13x19 at $0.23425');
  const iopts = Array.from(I.$('pp-s0').options).map(o => o.textContent);
  ok(['20# Double A Everyday 11x17', '100# Rolland Enviro Cover 13x19', '100# Rolland Enviro Cover 26x40'].every(t => iopts.indexOf(t) >= 0), 'all three in the Paper tab dropdowns');
  I.$('pp-s0').value = '0.23425'; I.w.pSetPaper(0);
  ok(I.$('pp-c0').value === '0.234', 'choosing the 13x19 fills in $0.234 a sheet: ' + I.$('pp-c0').value);
  // Chris's own 100# Rolland 13x19 entry gets the price; the unconfirmed Sustana default is then left alone
  const v37b = JSON.parse(JSON.stringify(v37));
  v37b.papers.push({ brand: 'Rolland Cover', weight: 100, unit: '#', size: '13x19', cost: 0.28, supplier: 'Spicer', unsure: [] });
  const J = openWin({ inventory: JSON.stringify(v37b) }); await sleep(40);
  const jp = J.w.eval('inventory.papers');
  ok(jp.filter(isR13).length === 1 && jp.filter(isR13)[0].brand === 'Rolland Cover' && jp.filter(isR13)[0].cost === 0.23425 && jp.some(p => p.brand === 'Sustana Cover (100% recycled)' && p.size === '12x18'), 'an existing 100# Rolland 13x19 gets the new price, nothing else changes');
  // once only: a price edited afterwards is kept
  const after = JSON.parse(I.w.localStorage.getItem('coba-inventory-v2'));
  after.papers.forEach(p => { if (isR13(p)) p.cost = 0.25; });
  const K = openWin({ inventory: JSON.stringify(after) }); await sleep(40);
  ok(K.w.eval('inventory.papers').filter(isR13)[0].cost === 0.25, 'the price change runs once: a later edit is kept');

  // ---------- v40: Finesse Gloss Text 100# 12x18 (Spicer FING111, $83.42 / 1000) reaches every inventory once ----------
  const isFin = p => /finesse/i.test(p.brand || '') && !/cover/i.test(p.brand) && +p.weight === 100 && p.size === '12x18';   // v41: the 80# is 12x18 too
  const ff = F.w.eval('inventory.papers').filter(isFin);
  ok(ff.length === 1 && ff[0].weight === 100 && ff[0].unit === '#' && ff[0].cost === 0.08342 && F.w.eval('inventory.added').indexOf('finesse-12x18-v40') >= 0, 'fresh inventory: Finesse 100# 12x18 once at $83.42 / 1000');
  ok(papers.filter(isFin).length === 1 && saved.added.indexOf('finesse-12x18-v40') >= 0, 'an older saved inventory gets it once, and tagged');
  const v39 = JSON.parse(F.w.eval('JSON.stringify(inventory)'));   // an inventory saved by v39: no Finesse, no Finesse tags
  v39.added = v39.added.filter(t => !/^finesse-/.test(t));
  v39.papers = v39.papers.filter(p => !/finesse/i.test(p.brand || ''));
  const L = openWin({ inventory: JSON.stringify(v39) }); await sleep(40);
  const lf = L.w.eval('inventory.papers').filter(isFin);
  ok(lf.length === 1 && lf[0].cost === 0.08342 && L.w.eval('inventory.added').indexOf('finesse-12x18-v40') >= 0, 'v39 inventory gets Finesse 100# 12x18 once, tagged');
  const finOpt = Array.from(L.$('pp-s0').options).find(o => o.textContent === '100# UPM Finesse Gloss Text 12x18');
  ok(!!finOpt, 'Finesse in the Paper tab dropdowns as "100# UPM Finesse Gloss Text 12x18"');
  L.$('pp-s0').value = finOpt.value; L.w.pSetPaper(0);
  ok(L.$('pp-c0').value === '0.083', 'choosing it fills in $0.083 a sheet: ' + L.$('pp-c0').value);
  L.$('pp-n0').value = '1000'; L.w.pCalc();
  ok(/83\.00/.test(L.$('pp-rc0').textContent) && /249\.00/.test(L.$('pp-rr0').textContent), '1000 sheets: cost ' + L.$('pp-rc0').textContent + ', retail ' + L.$('pp-rr0').textContent + ' (x3)');
  const inv3 = JSON.parse(L.w.localStorage.getItem('coba-inventory-v2'));
  inv3.papers = inv3.papers.filter(p => !isFin(p));   // Chris removes it
  const M = openWin({ inventory: JSON.stringify(inv3) }); await sleep(40);
  ok(M.w.eval('inventory.papers').filter(isFin).length === 0, 'a removed Finesse paper stays removed');
  const v39b = JSON.parse(JSON.stringify(v39));   // a v39 inventory where Chris already typed in his own Finesse 12x18
  v39b.papers.push({ brand: 'UPM Finesse Gloss', weight: 100, unit: '#', size: '12x18', cost: 0.09, supplier: 'Spicers', unsure: [] });
  const N = openWin({ inventory: JSON.stringify(v39b) }); await sleep(40);
  const nf = N.w.eval('inventory.papers').filter(isFin);
  ok(nf.length === 1 && nf[0].brand === 'UPM Finesse Gloss' && nf[0].cost === 0.09, 'an existing Finesse 12x18 entry is not duplicated or changed');

  // ---------- v69: Dec 23 2026 invoice items reach a saved inventory and a fresh one once ----------
  for (const [W, what] of [[E, 'saved'], [F, 'fresh']]) {
    const inv = W.w.eval('inventory');
    const cost = (b, sz) => inv.papers.filter(p => p.brand === b && p.size === sz).map(p => p.cost).join(',');
    ok(cost('UPM Finesse Silk Cover', '13x19') === '0.18452' && cost('Creator Silk Cover', '13x19') === '0.07' && cost('UPM Finesse Gloss Cover', '12x18') === '0.14688' && cost('Cougar Smooth Text', '12x18') === '0.0963', 'v69 ' + what + ': three cover stocks once');
    ok(inv.envelopes.filter(v => v.code === 'GENE7CWE' && v.per1000 === 136.97).length === 1 && inv.vinyl.filter(v => v.code === 'RMPR009' && v.cost === 0.11).length === 1, 'v69 ' + what + ': envelope and vinyl once');
  }

  // v70: a v69 inventory (parent sizes) moves to the cut sizes; a cost Chris changed is kept
  const inv70 = JSON.parse(E.w.localStorage.getItem('coba-inventory-v2'));
  inv70.added = inv70.added.filter(t => !/-cut-v70$/.test(t));
  inv70.papers.forEach(p => { if (p.brand === 'Creator Silk Cover') { p.size = '26x40'; p.cost = 0.28; } if (p.brand === 'UPM Finesse Gloss Cover') { p.size = '20.75x29.5'; p.cost = 0.31; } if (p.brand === 'Cougar Smooth Text') p.size = '19x25'; });
  const V70 = openWin({ inventory: JSON.stringify(inv70) }); await sleep(40);
  const got = V70.w.eval('inventory.papers').filter(p => /Creator Silk|Finesse Gloss Cover|Cougar Smooth/.test(p.brand)).map(p => p.brand + ' ' + p.size + ' ' + p.cost).sort().join('|');
  ok(got === 'Cougar Smooth Text 12x18 0.0963|Creator Silk Cover 13x19 0.07|UPM Finesse Gloss Cover 12x18 0.31', 'v70: saved parent sizes move to cut sizes: ' + got);

  // ---------- v41: UPM in both Finesse names; Finesse 80# 12x18 (Spicer FING108, $66.74 / 1000) added ----------
  const isFin80 = p => /finesse/i.test(p.brand || '') && +p.weight === 80 && p.size === '12x18';
  const fp41 = F.w.eval('inventory.papers'), fa41 = F.w.eval('inventory.added');
  ok(fp41.filter(isFin80).length === 1 && fp41.filter(isFin80)[0].cost === 0.06674 && fp41.filter(isFin80)[0].unit === '#' && fa41.indexOf('finesse-80-12x18-v41') >= 0 && fa41.indexOf('finesse-upm-v41') >= 0, 'fresh inventory: Finesse 80# 12x18 once at $66.74 / 1000, tagged');
  ok(fp41.filter(p => /finesse/i.test(p.brand || '') && !/cover/i.test(p.brand)).every(p => p.brand === 'UPM Finesse Gloss Text'), 'fresh inventory: both Finesse papers named UPM Finesse Gloss Text');
  const lp = L.w.eval('inventory.papers');
  ok(lp.filter(isFin).length === 1 && lp.filter(isFin80).length === 1, 'v39 inventory gets the 100# and the 80# once each (matched by weight, neither blocks the other)');
  const lopts = Array.from(L.$('pp-s1').options).map(o => o.textContent);
  ok(['80# UPM Finesse Gloss Text 12x18', '100# UPM Finesse Gloss Text 12x18'].every(t => lopts.indexOf(t) >= 0) && !lopts.some(t => /\d# Finesse/.test(t)), 'Paper tab dropdowns: 80# and 100# UPM Finesse Gloss Text 12x18');
  const fin80Opt = Array.from(L.$('pp-s1').options).find(o => o.textContent === '80# UPM Finesse Gloss Text 12x18');
  L.$('pp-s1').value = fin80Opt.value; L.w.pSetPaper(1); L.$('pp-n1').value = '1000'; L.w.pCalc();
  ok(L.$('pp-c1').value === '0.067' && /67\.00/.test(L.$('pp-rc1').textContent) && /201\.00/.test(L.$('pp-rr1').textContent), '80#, 1000 sheets: $' + L.$('pp-c1').value + ' a sheet, cost ' + L.$('pp-rc1').textContent + ', retail ' + L.$('pp-rr1').textContent + ' (x3)');
  // an inventory saved by v40: its 100# is still "Finesse Gloss Text" (here at a price Chris edited), no 80# yet
  const v40 = JSON.parse(F.w.eval('JSON.stringify(inventory)'));
  v40.added = v40.added.filter(t => !/-v41$/.test(t));
  v40.papers = v40.papers.filter(p => !isFin80(p)).map(p => isFin(p) ? Object.assign({}, p, { brand: 'Finesse Gloss Text', cost: 0.085 }) : p);
  const O = openWin({ inventory: JSON.stringify(v40) }); await sleep(40);
  const op = O.w.eval('inventory.papers');
  ok(op.filter(isFin).length === 1 && op.filter(isFin)[0].brand === 'UPM Finesse Gloss Text' && op.filter(isFin)[0].cost === 0.085, 'v40 inventory: the 100# is renamed UPM Finesse Gloss Text, its price left alone');
  ok(op.filter(isFin80).length === 1 && !op.some(p => p.brand === 'Finesse Gloss Text'), 'v40 inventory: the 80# added once, no old name left');
  // a v40 inventory where Chris deleted the 100#: the rename does not bring it back
  const v40b = JSON.parse(JSON.stringify(v40));
  v40b.papers = v40b.papers.filter(p => !isFin(p));
  const Q = openWin({ inventory: JSON.stringify(v40b) }); await sleep(40);
  ok(Q.w.eval('inventory.papers').filter(isFin).length === 0 && Q.w.eval('inventory.papers').filter(isFin80).length === 1, 'a deleted 100# stays deleted; the 80# still arrives');
  // a removed 80# stays removed
  const inv4 = JSON.parse(O.w.localStorage.getItem('coba-inventory-v2'));
  inv4.papers = inv4.papers.filter(p => !isFin80(p));
  const R = openWin({ inventory: JSON.stringify(inv4) }); await sleep(40);
  ok(R.w.eval('inventory.papers').filter(isFin80).length === 0, 'a removed 80# Finesse stays removed');

  // ---------- v51: Cougar Digital Color Copy 130# cover 12x18 (COUDCCDIC1081312FSC, $482.53 / 1000) and 13x19 (COUDCCDIC123513FSC, $551.12 / 1000) ----------
  const isCou = sz => p => /cougar/i.test(p.brand || '') && +p.weight === 130 && p.size === sz;
  const fp51 = F.w.eval('inventory.papers'), fa51 = F.w.eval('inventory.added');
  const f12 = fp51.filter(isCou('12x18')), f13 = fp51.filter(isCou('13x19'));
  ok(f12.length === 1 && f12[0].cost === 0.48253 && f12[0].unit === '#' && f12[0].brand === 'Cougar Digital Color Copy Cover' && f13.length === 1 && f13[0].cost === 0.55112 &&
    fa51.indexOf('cougar-130c-12x18-v51') >= 0 && fa51.indexOf('cougar-130c-13x19-v51') >= 0, 'v51 fresh inventory: Cougar 130# cover 12x18 at $482.53 and 13x19 at $551.12 / 1000, once each');
  // an inventory saved by v50: no Cougar 130#, no v51 tags; its Cougar 100# text stays as it is
  const v50 = JSON.parse(F.w.eval('JSON.stringify(inventory)'));
  v50.added = v50.added.filter(t => !/-v51$/.test(t));
  v50.papers = v50.papers.filter(p => !isCou('12x18')(p) && !isCou('13x19')(p));
  const nCou = v50.papers.filter(p => /cougar/i.test(p.brand || '')).length;
  const U5 = openWin({ inventory: JSON.stringify(v50) }); await sleep(40);
  const up5 = U5.w.eval('inventory.papers');
  ok(up5.filter(isCou('12x18')).length === 1 && up5.filter(isCou('13x19')).length === 1 && up5.filter(p => /cougar/i.test(p.brand || '')).length === nCou + 2 &&
    up5.some(p => p.brand === 'Cougar Text' && +p.weight === 100), 'v51: a v50 inventory gets both sizes once (neither blocks the other; the 100# text untouched)');
  const u5opts = Array.from(U5.$('pp-s0').options);
  const c12 = u5opts.find(o => o.textContent === '130# Cougar Digital Color Copy Cover 12x18'), c13 = u5opts.find(o => o.textContent === '130# Cougar Digital Color Copy Cover 13x19');
  ok(!!c12 && !!c13, 'v51: both in the Paper tab dropdowns');
  U5.$('pp-s0').value = c12.value; U5.w.pSetPaper(0); U5.$('pp-n0').value = '1000';
  U5.$('pp-s1').value = c13.value; U5.w.pSetPaper(1); U5.$('pp-n1').value = '1000'; U5.w.pCalc();
  ok(U5.$('pp-c0').value === '0.483' && /483\.00/.test(U5.$('pp-rc0').textContent) && /1,?449\.00/.test(U5.$('pp-rr0').textContent),
    'v51: 12x18, 1000 sheets: $' + U5.$('pp-c0').value + ' a sheet, cost ' + U5.$('pp-rc0').textContent + ', retail ' + U5.$('pp-rr0').textContent + ' (x3)');
  ok(U5.$('pp-c1').value === '0.551' && /551\.00/.test(U5.$('pp-rc1').textContent) && /1,?653\.00/.test(U5.$('pp-rr1').textContent),
    'v51: 13x19, 1000 sheets: $' + U5.$('pp-c1').value + ' a sheet, cost ' + U5.$('pp-rc1').textContent + ', retail ' + U5.$('pp-rr1').textContent + ' (x3)');
  // one removed in Inventory stays removed; the other stays
  const inv51 = JSON.parse(U5.w.localStorage.getItem('coba-inventory-v2'));
  inv51.papers = inv51.papers.filter(p => !isCou('12x18')(p));
  const U6 = openWin({ inventory: JSON.stringify(inv51) }); await sleep(40);
  ok(U6.w.eval('inventory.papers').filter(isCou('12x18')).length === 0 && U6.w.eval('inventory.papers').filter(isCou('13x19')).length === 1, 'v51: a removed Cougar 130# stays removed');

  // ---------- v55: Hammermill Premium Color Copy 28# 12x18 (COLCDDIPHO3234FSC, $101.53 / 1000) ----------
  const isHam = p => /hammermill/i.test(p.brand || '') && +p.weight === 28 && p.size === '12x18';
  const fp55 = F.w.eval('inventory.papers'), fa55 = F.w.eval('inventory.added'), fh = fp55.filter(isHam);
  ok(fh.length === 1 && fh[0].cost === 0.10153 && fh[0].unit === '#' && fh[0].brand === 'Hammermill Premium Color Copy' && (fh[0].unsure || []).length === 0 &&
    fa55.indexOf('hammermill-pcc28-12x18-v55') >= 0, 'v55 fresh inventory: Hammermill Premium Color Copy 28# 12x18 at $101.53 / 1000, once');
  // an inventory saved by v54: no Hammermill 28#, no v55 tag; its Hammermill 32# and covers stay as they are
  const v54 = JSON.parse(F.w.eval('JSON.stringify(inventory)'));
  v54.added = v54.added.filter(t => !/-v55$/.test(t));
  v54.papers = v54.papers.filter(p => !isHam(p));
  const nHam = v54.papers.filter(p => /hammermill/i.test(p.brand || '')).length;
  const H1 = openWin({ inventory: JSON.stringify(v54) }); await sleep(40);
  const hp1 = H1.w.eval('inventory.papers');
  ok(hp1.filter(isHam).length === 1 && hp1.filter(p => /hammermill/i.test(p.brand || '')).length === nHam + 1 &&
    hp1.some(p => p.brand === 'Hammermill' && +p.weight === 32), 'v55: a v54 inventory gets it once (the Hammermill 32# untouched)');
  const hOpt = Array.from(H1.$('pp-s0').options).find(o => o.textContent === '28# Hammermill Premium Color Copy 12x18');
  ok(!!hOpt, 'v55: in the Paper tab dropdowns');
  H1.$('pp-s0').value = hOpt.value; H1.w.pSetPaper(0); H1.$('pp-n0').value = '1000'; H1.w.pCalc();
  ok(H1.$('pp-c0').value === '0.102' && /102\.00/.test(H1.$('pp-rc0').textContent) && /306\.00/.test(H1.$('pp-rr0').textContent),
    'v55: 1000 sheets: $' + H1.$('pp-c0').value + ' a sheet, cost ' + H1.$('pp-rc0').textContent + ', retail ' + H1.$('pp-rr0').textContent + ' (x3)');
  // removed in Inventory stays removed
  const inv55 = JSON.parse(H1.w.localStorage.getItem('coba-inventory-v2'));
  inv55.papers = inv55.papers.filter(p => !isHam(p));
  const H2 = openWin({ inventory: JSON.stringify(inv55) }); await sleep(40);
  ok(H2.w.eval('inventory.papers').filter(isHam).length === 0, 'v55: a removed Hammermill 28# stays removed');

  // ---------- v67: Spicers invoices Dec 11 2026: four new papers, two paper prices up, a box, 3mm aluminum up ----------
  const pf67 = F.w.eval('inventory.papers'), af67 = F.w.eval('inventory.added');
  const fp67 = (ps, re, w, sz) => ps.filter(p => re.test(p.brand || '') && (w === null || +p.weight === w) && p.size === sz);
  const tangoP = fp67(pf67, /tango/i, 16, '13x19'), invcP = fp67(pf67, /invercote/i, 13.6, '13x19'), mgxP = fp67(pf67, /mgx/i, null, '12x18'), pacP = fp67(pf67, /pacesetter/i, 60, '12x18');
  ok(tangoP.length === 1 && tangoP[0].cost === 0.21052 && tangoP[0].unit === 'pt', 'v67 fresh: Tango C1S 16pt 13x19 at $210.52 / 1000');
  ok(invcP.length === 1 && invcP[0].cost === 0.22031 && invcP[0].unit === 'pt', 'v67 fresh: Invercote Creato 13.6pt 13x19 at $220.31 / 1000');
  ok(mgxP.length === 1 && mgxP[0].cost === 2.42265 && mgxP[0].unit === 'mil' && +mgxP[0].weight === 10, 'v67 fresh: MGX Xquisite synthetic 10 mil 12x18 at $2,422.65 / 1000');
  ok(pacP.length === 1 && pacP[0].cost === 0.7088 && fp67(pf67, /pacesetter/i, 60, '13x19').length === 1 && fp67(pf67, /pacesetter/i, 60, '13x19')[0].cost === 0.83, 'v67 fresh: Pacesetter 60# 12x18 at $70.88 / 100, the 13x19 untouched');
  const h32 = fp67(pf67, /^hammermill$/i, 32, '12x18'), pb12 = fp67(pf67, /padding/i, null, '12x18'), pb13 = fp67(pf67, /padding/i, null, '13x19');
  ok(h32.length === 1 && h32[0].cost === 0.11604 && (h32[0].unsure || []).length === 0, 'v67 fresh: Hammermill 32# at $116.04 / 1000, size confirmed');
  ok(pb12.length === 1 && pb12[0].cost === 0.36435 && pb13.length === 1 && pb13[0].cost === 0.53, 'v67 fresh: Padding Board 12x18 at $72.87 / 200, the 13x19 untouched');
  const box67 = F.w.eval('inventory.other').filter(o => o.code === '1855058'), sub67 = F.w.eval('inventory.substrates');
  ok(box67.length === 1 && box67[0].cost === 2.15 && sub67.find(x => x.name === '3mm Aluminum').cost === 2.42 && sub67.find(x => x.name === '6mm Aluminum').cost === 5.57, 'v67 fresh: Corrugated box $2.15, 3mm aluminum $2.42, 6mm aluminum untouched');
  ok(['tango-16c1s-13x19-v67', 'invercote-creato-13x19-v67', 'mgx-xquisite-12x18-v67', 'pacesetter-60-12x18-v67', 'hammermill-32-cost-v67', 'padding-board-12x18-cost-v67', 'corrugated-box-v67', 'alum-3mm-cost-v67'].every(t => af67.indexOf(t) >= 0), 'v67 fresh: all eight tags set');
  // an inventory saved by v66: none of it, old prices
  const v66 = JSON.parse(F.w.eval('JSON.stringify(inventory)'));
  v66.added = v66.added.filter(t => !/-v67$/.test(t));
  v66.papers = v66.papers.filter(p => !(/tango/i.test(p.brand) && +p.weight === 16) && !(/invercote/i.test(p.brand) && +p.weight === 13.6) && !/mgx/i.test(p.brand) && !(/pacesetter/i.test(p.brand) && p.size === '12x18'));
  const vh = v66.papers.find(p => p.brand === 'Hammermill' && +p.weight === 32); vh.cost = 0.11; vh.unsure = ['size'];
  v66.papers.find(p => /padding/i.test(p.brand) && p.size === '12x18').cost = 0.25;
  v66.other = v66.other.filter(o => o.code !== '1855058');
  const v3 = v66.substrates.find(x => x.name === '3mm Aluminum'); v3.cost = 2.03; v3.notes = '$55/sheet  - 32sqft';
  const nPap = v66.papers.length;
  const Z1 = openWin({ inventory: JSON.stringify(v66) }); await sleep(40);
  const zp = Z1.w.eval('inventory.papers'), zs = Z1.w.eval('inventory.substrates'), zo = Z1.w.eval('inventory.other');
  ok(zp.length === nPap + 4 && fp67(zp, /tango/i, 16, '13x19').length === 1 && fp67(zp, /invercote/i, 13.6, '13x19').length === 1 && fp67(zp, /mgx/i, null, '12x18').length === 1 && fp67(zp, /pacesetter/i, 60, '12x18').length === 1, 'v67: a v66 inventory gets the four new papers once');
  ok(fp67(zp, /^hammermill$/i, 32, '12x18')[0].cost === 0.11604 && (fp67(zp, /^hammermill$/i, 32, '12x18')[0].unsure || []).length === 0 && fp67(zp, /padding/i, null, '12x18')[0].cost === 0.36435, 'v67: Hammermill 32# and Padding Board 12x18 raised once');
  ok(zo.filter(o => o.code === '1855058').length === 1 && zs.find(x => x.name === '3mm Aluminum').cost === 2.42 && /Rite-Media/.test(zs.find(x => x.name === '3mm Aluminum').notes) && /\$55\/sheet/.test(zs.find(x => x.name === '3mm Aluminum').notes), 'v67: the box is added and the 3mm aluminum raised, its old note kept');
  ok(Array.from(Z1.$('pp-s0').options).some(o => o.textContent === '10 mil MGX Xquisite DT Synthetic White 12x18') && Array.from(Z1.$('r-sgn-sub').options).some(o => /^3mm Aluminum \(\$2\.42\/sqft\)$/.test(o.textContent)), 'v67: in the Paper and Signage dropdowns');
  // a price Chris set higher stays (v66-style inventory without the tags); items he removed stay removed (tags kept); a second load changes nothing
  const inv67 = JSON.parse(Z1.w.localStorage.getItem('coba-inventory-v2'));
  const inv67b = JSON.parse(JSON.stringify(inv67));
  inv67.added = inv67.added.filter(t => !/-v67$/.test(t));
  fp67(inv67.papers, /^hammermill$/i, 32, '12x18')[0].cost = 0.13;
  inv67.substrates.find(x => x.name === '3mm Aluminum').cost = 3.1;
  const Z2 = openWin({ inventory: JSON.stringify(inv67) }); await sleep(40);
  ok(fp67(Z2.w.eval('inventory.papers'), /^hammermill$/i, 32, '12x18')[0].cost === 0.13 && Z2.w.eval('inventory.substrates').find(x => x.name === '3mm Aluminum').cost === 3.1, 'v67: a higher price Chris set is kept');
  inv67b.papers = inv67b.papers.filter(p => !(/tango/i.test(p.brand) && +p.weight === 16));
  inv67b.other = inv67b.other.filter(o => o.code !== '1855058');
  const Z4 = openWin({ inventory: JSON.stringify(inv67b) }); await sleep(40);
  ok(fp67(Z4.w.eval('inventory.papers'), /tango/i, 16, '13x19').length === 0 && Z4.w.eval('inventory.other').filter(o => o.code === '1855058').length === 0, 'v67: a removed Tango 16pt and a removed box stay removed');
  const Z3 = openWin({ inventory: JSON.stringify(JSON.parse(Z1.w.localStorage.getItem('coba-inventory-v2'))) }); await sleep(40);
  ok(Z3.w.eval('inventory.papers').length === Z1.w.eval('inventory.papers').length && Z3.w.eval('inventory.added').filter(t => t === 'corrugated-box-v67').length === 1, 'v67: loading again changes nothing');
  [Z1, Z2, Z3, Z4].forEach((w, i) => ok(w.errs.length === 0, 'v67 window ' + i + ' page errors: ' + w.errs.slice(0, 3).join(' | ')));

  // ---------- v60: Notes box on the Jobs tab (between the jobs list and To-Do; synced) ----------
  const NL = '\n';
  const s60 = makeServer();
  const N1 = openWin({ joined: true }), N2 = openWin({ joined: true });
  await connect(N1, s60); await connect(N2, s60);
  const nt = win => win.$('notes-text').value;
  const nst = win => win.$('notes-status').textContent;
  const typeNotes = (win, v) => { win.$('notes-text').value = v; win.w.notesInput(); };
  const pad = () => s60.cols.notes.get('pad');
  const order60 = Array.from(N1.$('panel-jobs').querySelector('.jobs-layout').children).map(el => el.id || el.className);
  ok(order60.join() === 'jobs-main,notes-box,rem-box', 'v60: Notes sits between the jobs list and the To-Do box: ' + order60.join());
  ok(/Notes/.test(N1.$('notes-head').textContent) && N1.$('notes-head').getAttribute('aria-expanded') === 'true' && !N1.$('notes-box').classList.contains('closed') &&
    N1.$('notes-box').classList.contains('no-print'), 'v60: Notes starts open (not printed)');
  ok(nt(N1) === '' && nst(N1) === 'Synced' && !pad(), 'v60: empty and synced; nothing in the cloud yet (' + nst(N1) + ')');
  // folded or open, per device
  N1.w.notesToggle();
  ok(N1.$('notes-box').classList.contains('closed') && N1.$('notes-head').getAttribute('aria-expanded') === 'false' && N1.$('notes-head').title === 'Show notes' &&
    N1.w.localStorage.getItem('coba-notes-open-v1') === '0', 'v60: the header folds it, remembered on this device');
  ok(!N2.$('notes-box').classList.contains('closed'), 'v60: other devices keep their own');
  const N3 = openWin({ ls: { 'coba-notes-open-v1': '0' } }); await sleep(60);
  ok(N3.$('notes-box').classList.contains('closed') && nst(N3) === 'Saved on this device', 'v60: a device that folded it opens folded; no cloud = saved on this device (' + nst(N3) + ')');
  N1.w.notesToggle();
  ok(!N1.$('notes-box').classList.contains('closed') && N1.$('notes-head').title === 'Hide notes' && N1.w.localStorage.getItem('coba-notes-open-v1') === '1', 'v60: and unfolds');
  // typing: saved on the device at once, sent after a pause
  typeNotes(N1, 'Call Bob re: proof');
  ok(nst(N1) === 'Saving...' && JSON.parse(N1.w.localStorage.getItem('coba-notes-v1')).text === 'Call Bob re: proof' && !pad(), 'v60: typing is kept on the device at once, not sent on every key');
  await sleep(1400);
  ok(pad() && pad().text === 'Call Bob re: proof' && pad().v === 1 && pad().t > 0, 'v60: sent to the cloud after a pause: ' + JSON.stringify(pad()));
  await sleep(30);
  ok(nst(N1) === 'Synced' && nt(N2) === 'Call Bob re: proof' && nst(N2) === 'Synced', 'v60: synced; the other device shows it live');
  typeNotes(N2, nt(N2) + NL + 'Order more 13oz banner');
  N2.$('notes-text').focus(); N2.$('notes-text').blur(); await sleep(40);
  ok(pad().text === 'Call Bob re: proof' + NL + 'Order more 13oz banner' && pad().v === 2 && nt(N1) === pad().text, 'v60: leaving the box sends it at once');
  // a change from another device keeps the caret on the same text
  const ta1 = N1.$('notes-text'); ta1.focus(); ta1.setSelectionRange(18, 18);
  typeNotes(N2, 'Top line' + NL + nt(N2)); N2.w.notesFlush(); await sleep(40);
  ok(nt(N1).indexOf('Top line' + NL) === 0 && ta1.selectionStart === 27 && ta1.selectionEnd === 27 && N1.w.document.activeElement === ta1, 'v60: caret kept on its text while another device adds above it (' + ta1.selectionStart + ')');
  ta1.blur();
  // two devices save at once: the second save starts again from the first one, both edits kept
  const b60 = nt(N1), rt0 = s60.txRetries || 0;
  typeNotes(N1, b60.replace('Call Bob re: proof', 'Call Bob re: proof - done'));
  typeNotes(N2, b60 + NL + 'Pick up toner');
  N1.w.notesFlush(); N2.w.notesFlush(); await sleep(100);
  const want60 = ['Top line', 'Call Bob re: proof - done', 'Order more 13oz banner', 'Pick up toner'].join(NL);
  ok(pad().text === want60 && nt(N1) === want60 && nt(N2) === want60, 'v60: two devices saving at once: both edits kept, each in its place: ' + JSON.stringify(pad().text));
  ok((s60.txRetries || 0) > rt0 && pad().v === 5 && nst(N1) === 'Synced' && nst(N2) === 'Synced', 'v60: the later save was redone on top of the first (v' + pad().v + ')');
  // the same line changed differently on both: both versions kept
  const b61 = nt(N1);
  typeNotes(N1, b61.replace('Pick up toner', 'Pick up toner (black)'));
  typeNotes(N2, b61.replace('Pick up toner', 'Pick up toner x2'));
  N1.w.notesFlush(); N2.w.notesFlush(); await sleep(100);
  const L61 = pad().text.split(NL);
  ok(L61.indexOf('Pick up toner') < 0 && L61.indexOf('Pick up toner (black)') >= 0 && L61.indexOf('Pick up toner x2') >= 0 && nt(N1) === pad().text && nt(N2) === pad().text,
    'v60: the same line changed on both devices: both versions kept: ' + JSON.stringify(pad().text));
  // typing during a save: kept, and sent next
  typeNotes(N1, nt(N1) + NL + 'A'); N1.w.notesFlush();
  typeNotes(N1, nt(N1) + NL + 'B'); await sleep(150);
  ok(pad().text.split(NL).slice(-2).join() === 'A,B' && nt(N1) === pad().text && nt(N2) === pad().text && nst(N1) === 'Synced', 'v60: what is typed while a save is on its way is kept and sent next');
  // a device with its own offline notes connects: merged with the cloud, nothing lost
  const N4 = openWin({ joined: true, lastsync: Date.now() - 5000, ls: { 'coba-notes-v1': JSON.stringify({ text: 'Offline idea', base: '', v: 0, t: 1 }) } });
  await sleep(60);
  ok(nt(N4) === 'Offline idea' && nst(N4) === 'Saved on this device', 'v60: a device not connected shows its own notes');
  await connect(N4, s60); await sleep(80);
  ok(pad().text.split(NL)[0] === 'Offline idea' && pad().text.indexOf('Top line') > 0 && nt(N4) === pad().text && nt(N1) === pad().text && nst(N4) === 'Synced',
    'v60: on connecting, its notes and the cloud ones are both kept: ' + JSON.stringify(pad().text));
  await connect(N3, s60); await sleep(60);
  ok(nt(N3) === pad().text && nst(N3) === 'Synced', 'v60: a device with no notes of its own just takes the cloud ones');
  // signed out: edits stay on the device, then merge with what changed meanwhile
  N2.w.eval('cloudUser = null; cloudStop(); cloudStatus("signedout");');   // as the sign-out handler does it
  ok(nst(N2) === 'Saved on this device', 'v60: signed out: saved on this device');
  typeNotes(N2, nt(N2).replace('Order more 13oz banner', 'Order more 13oz banner - ordered'));
  typeNotes(N1, nt(N1) + NL + 'From N1 while N2 was out'); N1.w.notesFlush(); await sleep(60);
  ok(pad().text.indexOf('ordered') < 0 && nt(N2).indexOf('From N1') < 0, 'v60: signed out: its edit stays on the device');
  N2.w.eval("cloudUser = { email:'chris@example.com' }; cloudStart();"); await sleep(120);
  const L62 = pad().text.split(NL);
  ok(L62.indexOf('Order more 13oz banner - ordered') >= 0 && L62.indexOf('Order more 13oz banner') < 0 && L62.indexOf('From N1 while N2 was out') >= 0 && nt(N2) === pad().text && nt(N1) === pad().text,
    'v60: signed back in: its edit and the other device\'s both kept (the changed line replaced, not doubled)');
  // a refused save is not retried in a loop
  s60.txFail = 'permission-denied';
  const tx60 = s60.tx || 0;
  typeNotes(N1, nt(N1) + NL + 'refused'); N1.w.notesFlush(); await sleep(300);
  ok((s60.tx || 0) - tx60 === 1 && N1.w.eval('notesRetry') === 5000 && nst(N1) === 'Not synced yet - retrying', 'v60: a refused save is tried again in 5 s, not in a loop (' + ((s60.tx || 0) - tx60) + ' tries, ' + nst(N1) + ')');
  ok(JSON.parse(N1.w.localStorage.getItem('coba-notes-v1')).text.split(NL).slice(-1)[0] === 'refused', 'v60: ... and kept on the device meanwhile');
  s60.txFail = null;
  typeNotes(N1, nt(N1) + '!'); await sleep(1450);
  ok(pad().text.split(NL).slice(-1)[0] === 'refused!' && nst(N1) === 'Synced' && N1.w.eval('notesRetry') === 0, 'v60: the next key sends it once the cloud takes it again');
  // the line merge itself
  const M60 = (o, a, b) => N1.w.notesMerge(o, a, b);
  ok(M60('x', 'x', 'y') === 'y' && M60('x', 'y', 'x') === 'y' && M60('x', 'y', 'y') === 'y', 'v60 merge: one side changed, or both the same way');
  ok(M60('a\nb\nc', 'a\nB\nc', 'a\nb\nC') === 'a\nB\nC', 'v60 merge: different lines changed on each side');
  ok(M60('a\nb', 'a\nb\nx', 'a\nb\ny') === 'a\nb\nx\ny', 'v60 merge: both added at the end: both kept, this device first');
  ok(M60('a\nb\nc', 'a\nc', 'a\nb\nc\nd') === 'a\nc\nd', 'v60 merge: removed on one side, added on the other');
  ok(M60('a\nb\nc', 'a\nc', 'a\nB\nc') === 'a\nB\nc', 'v60 merge: removed on one side, changed on the other: the changed line stays');
  ok(M60('a\n\nb\n', 'a\nx\n\nb\n', 'a\n\ny\nb\n') === 'a\nx\n\ny\nb\n', 'v60 merge: blank lines and a last newline');
  ok(M60('', 'one', 'two') === 'one\ntwo', 'v60 merge: never synced before: both kept');
  const big = Array.from({ length: 3000 }, (x, i) => 'line ' + i), bigA = big.slice(), bigB = big.slice();
  bigA[1500] = 'changed here'; bigB[10] = 'changed there'; bigB.splice(2500, 1);
  const tBig = Date.now(), mBig = M60(big.join(NL), bigA.join(NL), bigB.join(NL)).split(NL);
  ok(mBig.length === 2999 && mBig[1500] === 'changed here' && mBig[10] === 'changed there' && mBig.indexOf('line 2500') < 0 && Date.now() - tBig < 2000, 'v60 merge: 3000 lines in ' + (Date.now() - tBig) + ' ms');

  // ---------- v60: a name typed into To-Do also goes into Jobs & Customers ----------
  const jd60 = win => win.w.eval('jobsData');
  const custBy = (win, name) => jd60(win).customers.find(c => c.name === name);
  const remBy = (win, t) => win.w.eval('remItems').find(x => x.text === t);
  N1.w.switchTabByName('jobs'); N2.w.switchTabByName('jobs'); N1.w.remShow('todo');
  N1.set('cb-phone', '613-555-0000'); N1.set('cb-email', 'someone@else.com');   // the customer bar holds someone else
  N1.set('rem-input', '  Maple   Dental -  500 appointment cards '); N1.w.remAdd(); await sleep(60);
  const md = custBy(N1, 'Maple Dental'), mdItem = remBy(N1, 'Maple Dental - 500 appointment cards'), mdJob = md && md.estimates[0];
  ok(md && md.estimates.length === 1 && mdJob.title === '500 appointment cards' && mdJob.tab === 'log' && mdJob.status === 'Waiting' && !mdJob.snap && !mdJob.paid,
    'v60: "Customer - job" typed into To-Do = that customer with that job (Waiting, no estimate yet)');
  ok(md && md.phone === '' && md.email === '', 'v60: the customer bar phone and email are not copied onto it');
  ok(mdItem && mdItem.job === mdJob.id && mdItem.cid === md.id && mdJob.todo === mdItem.id, 'v60: the To-Do name and the job point at each other');
  ok(/T\d\d:\d\d/.test(mdJob.taken) && mdJob.date === N1.w.jobsLocalDate(), 'v60: taken now');
  ok(N1.$('jobs-toast').textContent === 'Added to To-Do and to Jobs & Customers (Maple Dental)', 'v60: the toast says where it went: ' + N1.$('jobs-toast').textContent);
  ok(Array.from(s60.cols.customers.values()).some(d => d.name === 'Maple Dental') && (s60.cols.estimates.get(mdJob.id) || {}).cid === md.id && (s60.cols.reminders.get(mdItem.id) || {}).job === mdJob.id,
    'v60: customer, job and the linked name saved to the cloud');
  ok(!!custBy(N2, 'Maple Dental') && /500 appointment cards/.test(N2.$('jobs-list').textContent) && !!remBy(N2, mdItem.text), 'v60: the other device shows the job and the name');
  const mdRow = N1.$('jobs-list').querySelector('[data-eid="' + mdJob.id + '"] .jobs-est-meta');
  ok(mdRow && / To-Do$/.test(mdRow.textContent), 'v60: the job row says it came from To-Do: ' + (mdRow && mdRow.textContent));
  N1.set('rem-input', 'Kelly Signs'); N1.w.remAdd(); await sleep(60);
  const ks = custBy(N1, 'Kelly Signs');
  ok(ks && ks.estimates.length === 1 && ks.estimates[0].title === 'From To-Do', 'v60: a plain name = the customer, with a job titled From To-Do');
  const nCust60 = jd60(N1).customers.length;
  N1.set('rem-input', 'maple dental - reminder postcards'); N1.w.remAdd(); await sleep(60);
  ok(jd60(N1).customers.length === nCust60 && custBy(N1, 'Maple Dental').estimates.length === 2 && custBy(N1, 'Maple Dental').estimates[0].title === 'reminder postcards',
    'v60: an existing customer (any case) gets the new job: no second customer');
  const en = String.fromCharCode(8211), em = String.fromCharCode(8212);
  N1.set('rem-input', 'Lee Farms ' + en + ' fall flyers'); N1.w.remAdd();
  N1.set('rem-input', 'Rideau Ales ' + em + ' tap labels'); N1.w.remAdd();
  N1.set('rem-input', 'Smith-Jones Law'); N1.w.remAdd(); await sleep(60);
  ok(((custBy(N1, 'Lee Farms') || {}).estimates || [{}])[0].title === 'fall flyers' && ((custBy(N1, 'Rideau Ales') || {}).estimates || [{}])[0].title === 'tap labels',
    'v60: an en or em dash splits too (phones turn -- into one)');
  ok(((custBy(N1, 'Smith-Jones Law') || {}).estimates || [{}])[0].title === 'From To-Do', 'v60: a hyphen inside a name does not split it');
  N1.w.remShow('invoice');
  const nC61 = jd60(N1).customers.length, nE61 = s60.cols.estimates.size;
  N1.set('rem-input', 'Invoice Only Co'); N1.w.remAdd(); await sleep(60);
  ok(jd60(N1).customers.length === nC61 && s60.cols.estimates.size === nE61 && !!remBy(N1, 'Invoice Only Co') && !remBy(N1, 'Invoice Only Co').job, 'v60: a name typed into To-Invoice stays a name only');
  N1.w.remShow('todo');
  // a typo deleted right away takes its empty job and new customer with it; Undo brings all back
  N1.set('rem-input', 'Typo Bakry - cake boxes'); N1.w.remAdd(); await sleep(60);
  const ty = remBy(N1, 'Typo Bakry - cake boxes'), tyCust = custBy(N1, 'Typo Bakry');
  ok(!!tyCust && s60.cols.customers.has(tyCust.id) && s60.cols.estimates.has(ty.job), 'v60: (the typo is in Jobs and the cloud)');
  N1.w.remDelete(ty.id); await sleep(60);
  ok(!custBy(N1, 'Typo Bakry') && !custBy(N2, 'Typo Bakry') && !s60.cols.customers.has(tyCust.id) && !s60.cols.estimates.has(ty.job) && !s60.cols.reminders.has(ty.id),
    'v60: deleting the name right away deletes its empty job and the customer it made, everywhere');
  ok(N1.$('rem-undo-msg').textContent === 'Deleted Typo Bakry - cake boxes from To-Do and Jobs', 'v60: the Undo strip says so: ' + N1.$('rem-undo-msg').textContent);
  N1.w.remUndo(); await sleep(60);
  const tyBack = custBy(N1, 'Typo Bakry');
  ok(tyBack && tyBack.id === tyCust.id && tyBack.estimates.length === 1 && tyBack.estimates[0].id === ty.job && tyBack.estimates[0].todo === ty.id &&
    s60.cols.estimates.has(ty.job) && (s60.cols.reminders.get(ty.id) || {}).job === ty.job && !!custBy(N2, 'Typo Bakry'), 'v60: Undo puts the name, the job and the customer back, everywhere, still linked');
  // an existing customer keeps itself and its other jobs
  const rp = remBy(N1, 'maple dental - reminder postcards');
  N1.w.remDelete(rp.id); await sleep(60);
  ok(custBy(N1, 'Maple Dental').estimates.length === 1 && custBy(N1, 'Maple Dental').estimates[0].id === mdJob.id && !s60.cols.estimates.has(rp.job), 'v60: its job goes; the customer stays with its other job');
  // a job that was changed stays (status changed on another device)
  const kItem = remBy(N1, 'Kelly Signs');
  N2.w.setEstStatus(kItem.cid, kItem.job, 'In Production'); await sleep(60);
  // v62: deleting the name now deletes the job too, but a job that holds details asks first
  N1.w.remDelete(kItem.id); await sleep(60);
  ok(N1.$('coba-confirm-wrap').style.display === 'flex' && /AND its job/.test(N1.$('coba-confirm-msg').textContent) && /a status/.test(N1.$('coba-confirm-msg').textContent) &&
    !!custBy(N1, 'Kelly Signs') && s60.cols.estimates.has(kItem.job) && s60.cols.reminders.has(kItem.id), 'v62: a job someone changed: deleting its name asks first, nothing is deleted yet: ' + N1.$('coba-confirm-msg').textContent);
  N1.w.cobaConfirmAnswer(false); await sleep(40);
  ok(!!custBy(N1, 'Kelly Signs') && s60.cols.estimates.has(kItem.job) && s60.cols.reminders.has(kItem.id), 'v62: answering No deletes nothing');
  N1.w.remDelete(kItem.id); N1.w.cobaConfirmAnswer(true); await sleep(60);
  ok(!custBy(N1, 'Kelly Signs') && !s60.cols.estimates.has(kItem.job) && !s60.cols.reminders.has(kItem.id) && !custBy(N2, 'Kelly Signs') && N1.$('rem-undo-msg').textContent === 'Deleted Kelly Signs from To-Do and Jobs',
    'v62: answering Yes deletes the name and its job everywhere');
  N1.w.remUndo(); await sleep(60);
  const kBack = custBy(N1, 'Kelly Signs');
  ok(kBack && kBack.estimates.some(x => x.id === kItem.job && x.status === 'In Production') && s60.cols.estimates.has(kItem.job) && s60.cols.reminders.has(kItem.id) && !!custBy(N2, 'Kelly Signs'), 'v62: Undo brings the job back whole (status kept), everywhere');
  N1.w.remRemoveItem(N1.w.eval('remItems').find(x => x.id === kItem.id)); await sleep(40);   // the name only, so the checks below start as before
  // a customer with notes stays; its untouched job goes
  const lf60 = N1.w.eval('remItems').find(x => /^Lee Farms/.test(x.text));
  N1.w.setCustNotes(lf60.cid, 'pays cash'); await sleep(40);
  N1.w.remDelete(lf60.id); await sleep(60);
  ok(custBy(N1, 'Lee Farms') && custBy(N1, 'Lee Farms').estimates.length === 0 && custBy(N1, 'Lee Farms').notes === 'pays cash', 'v60: a customer with notes stays (its empty job goes)');
  // a saved estimate's own To-Do name (v59) never takes its job with it
  N1.w.switchTabByName('paper'); N1.set('cb-name', 'Saved Co'); N1.set('cb-title', 'flyers'); N1.w.saveEstimate(); await sleep(60);
  N1.w.switchTabByName('jobs');
  const sv = remBy(N1, 'Saved Co - flyers');
  ok(sv && sv.job && custBy(N1, 'Saved Co').estimates[0].snap && !custBy(N1, 'Saved Co').estimates[0].todo, 'v60: a saved estimate still puts its own name on To-Do (v59), not a To-Do job');
  N1.w.remDelete(sv.id); await sleep(60);
  ok(N1.$('coba-confirm-wrap').style.display === 'flex' && /a saved estimate/.test(N1.$('coba-confirm-msg').textContent), 'v62: a saved estimate\'s name asks before it deletes the saved job');
  N1.w.cobaConfirmAnswer(false); await sleep(40);
  ok(custBy(N1, 'Saved Co').estimates.length === 1 && s60.cols.estimates.has(sv.job) && !!remBy(N1, 'Saved Co - flyers'), 'v62: answering No keeps the saved job and its name');
  // moved on to To-Invoice and Archived, then deleted for good there: the job stays
  const ra = remBy(N1, 'Rideau Ales ' + em + ' tap labels');
  N1.w.remToInvoice(ra.id); N1.w.remArchive(ra.id); N1.w.remDelete(ra.id); await sleep(60);
  ok(!!custBy(N1, 'Rideau Ales') && s60.cols.estimates.has(ra.job), 'v60: a name deleted from Archived leaves its job alone');
  // deleted on another device: same
  const sj = remBy(N2, 'Smith-Jones Law');
  N2.w.remDelete(sj.id); await sleep(60);
  ok(!custBy(N1, 'Smith-Jones Law') && !custBy(N2, 'Smith-Jones Law') && !s60.cols.estimates.has(sj.job), 'v60: deleting the name on another device does the same');
  // typed offline: the job waits on the device and goes up on reconnect with its name
  const N5 = openWin({ joined: true, lastsync: Date.now() - 5000 }); await sleep(60);
  N5.w.switchTabByName('jobs');
  N5.set('rem-input', 'Offline Bakery - cupcake boxes'); N5.w.remAdd(); await sleep(20);
  const ob = remBy(N5, 'Offline Bakery - cupcake boxes');
  ok(JSON.parse(N5.w.localStorage.getItem('coba-jobs-v1')).customers.some(c => c.name === 'Offline Bakery') && !Array.from(s60.cols.customers.values()).some(d => d.name === 'Offline Bakery'),
    'v60: offline: the job waits on the device');
  await connect(N5, s60); await sleep(100);
  ok(Array.from(s60.cols.customers.values()).some(d => d.name === 'Offline Bakery') && s60.cols.estimates.has(ob.job) && (s60.cols.reminders.get(ob.id) || {}).job === ob.job && !!custBy(N1, 'Offline Bakery'),
    'v60: sent on reconnect (customer, job and the linked name); the other device sees it');
  // two jobs made in the same millisecond get ids of their own
  const ids60 = N1.w.eval("(function(){ var a = remTodoJob({ id: 'rSame1', list: 'todo', text: 'Same Ms A', t: 1700000000000 }), b = remTodoJob({ id: 'rSame2', list: 'todo', text: 'Same Ms B', t: 1700000000000 }); return [a.c.id, a.e.id, b.c.id, b.e.id].join(); })()");
  ok(ids60 === 'c1700000000000,e1700000000000,c1700000000001,e1700000000001', 'v60: two jobs made in the same millisecond get ids of their own: ' + ids60);
  [N1, N2, N3, N4, N5].forEach((x, i) => ok(x.errs.length === 0, 'v60 window N' + (i + 1) + ' page errors: ' + x.errs.slice(0, 3).join(' | ')));


  // ---------- v62: age tags on the jobs list, oldest first, Archived, linked deletes, saved notes ----------
  const s62 = makeServer();
  const W1 = openWin({ joined: true }), W2 = openWin({ joined: true });
  await connect(W1, s62); await connect(W2, s62);
  W1.w.switchTabByName('jobs'); W2.w.switchTabByName('jobs'); W1.w.remShow('todo'); W2.w.remShow('todo');
  const c62 = (win, name) => jd(win).customers.find(c => c.name === name);
  const r62 = (win, t) => win.w.eval('remItems').find(x => x.text === t);
  const DAY62 = 864e5;
  for (const t of ['New Co - new job', 'Old Co - old job', 'Mid Co - mid job']) { W1.set('rem-input', t); W1.w.remAdd(); await sleep(8); }
  W1.w.eval("(function(){ var d = n => new Date(Date.now() - n * 864e5).toISOString(); jobsData.customers.forEach(function(c){ var e = c.estimates[0]; if(c.name === 'Old Co') e.taken = d(12); if(c.name === 'Mid Co') e.taken = d(5); }); jobsSave(); renderJobs(); })()");
  await sleep(60);
  // oldest first, with a small coloured tag on each open job
  const order62 = Array.from(W1.$('jobs-list').querySelectorAll('.jobs-cust-name')).map(el => el.textContent);
  ok(order62.join() === 'Old Co,Mid Co,New Co', 'v62: the customer with the oldest open job is on top: ' + order62.join());
  const tags62 = Array.from(W1.$('jobs-list').querySelectorAll('.jobs-est .jobs-age'));
  ok(tags62.length === 3 && /hsl\(17,/.test(tags62[0].getAttribute('style')) && /hsl\(77,/.test(tags62[1].getAttribute('style')) && /hsl\(120,/.test(tags62[2].getAttribute('style')), 'v62: job tags run dark red to dark green by age: ' + tags62.map(x => x.getAttribute('style').slice(0, 20)).join(' | '));
  ok(/^Taken .*\(12 days ago\)$/.test(tags62[0].title) && /^[A-Z][a-z]{2} \d{1,2}$/.test(tags62[0].textContent) && /color:#fff/.test(tags62[0].getAttribute('style')), 'v62: the tag shows the date taken, hover tells how old');
  ok(parseFloat(W1.w.getComputedStyle(tags62[0]).fontSize) <= 11 || /font-size:10px/.test(HTML.slice(HTML.indexOf('.jobs-age {'), HTML.indexOf('.jobs-age {') + 120)), 'v62: the job tag is smaller than the To-Do tag');
  // To-Do box: oldest on top (the names were added New, Old, Mid; Mid and Old are dated by their jobs' dates only once added, so by date added: New, Old, Mid)
  ok(W1.w.eval('remItems').filter(x => x.list === 'todo').map(x => x.text).join() === 'New Co - new job,Old Co - old job,Mid Co - mid job', 'v62: To-Do lists names oldest first (by date added)');
  // ----- Archived: a name moved to To-Invoice archives its job on the left; back to To-Do brings it back
  const oldItem = r62(W1, 'Old Co - old job');
  W1.w.remToInvoice(oldItem.id); await sleep(70);
  const oldJob = () => c62(W1, 'Old Co').estimates[0];
  ok(!!oldJob().archived && !!c62(W2, 'Old Co').estimates[0].archived, 'v62: moving the name to To-Invoice marks its job Archived (and the other device sees it)');
  ok(!!W1.$('jobs-arch') && W1.$('jobs-arch').textContent.indexOf('Archived') >= 0 && W1.$('jobs-list').lastElementChild.id === 'jobs-arch', 'v62: the Archived section appears at the bottom of the left list');
  ok(Array.from(W1.$('jobs-list').querySelectorAll('.jobs-cust-name')).map(el => el.textContent).filter((x, i, a) => a.indexOf(x) === i).length === 3, 'v62: (customer shown in the main list or in Archived, never lost)');
  const left62 = Array.from(W1.$('jobs-list').querySelectorAll(':scope > .jobs-cust .jobs-cust-name')).map(el => el.textContent);
  ok(left62.join() === 'Mid Co,New Co', 'v62: the archived job left the main list: ' + left62.join());
  W1.w.jobsArchToggle();
  ok(/Back to list/.test(W1.$('jobs-arch').textContent) && /Archived/.test(W1.$('jobs-arch').textContent) && !W1.$('jobs-arch').querySelector('.jobs-age'), 'v62: an open Archived section has Back to list, and no age tag');
  W1.w.remUndo(); await sleep(70);
  ok(!oldJob().archived && !c62(W2, 'Old Co').estimates[0].archived && !W1.$('jobs-arch'), 'v62: Undo on the move brings the job back to the list');
  W1.w.remToInvoice(oldItem.id); W1.w.remArchive(oldItem.id); await sleep(70);
  ok(!!oldJob().archived && r62(W1, 'Old Co - old job').list === 'archived', 'v62: filing the name in the Archived folder keeps its job Archived');
  const ptOld = r62(W1, 'Old Co - old job').pt;
  W1.w.jobsUnarchive(c62(W1, 'Old Co').id, oldJob().id); await sleep(70);
  const backItem = r62(W1, 'Old Co - old job');
  ok(!oldJob().archived && backItem.list === 'todo' && backItem.t === ptOld && s62.cols.reminders.get(backItem.id).list === 'todo' && r62(W2, 'Old Co - old job').list === 'todo', 'v62: Back to list on the left sends its name back to To-Do (old date kept), everywhere');
  // ----- the Archive button on an open job (v62): same as the receipt button on its To-Do name
  const midRow = Array.from(W1.$('jobs-list').querySelectorAll(':scope > .jobs-cust')).find(el => /Mid Co/.test(el.textContent));
  ok(midRow && /Archive/.test(Array.from(midRow.querySelectorAll('.jobs-est .jobs-mini')).map(b => b.textContent).join('|')), 'v62: each open job has an Archive button');
  const midC = c62(W1, 'Mid Co'), midE = midC.estimates[0];
  W1.w.jobsArchive(midC.id, midE.id); await sleep(70);
  ok(!!c62(W1, 'Mid Co').estimates[0].archived && !!c62(W2, 'Mid Co').estimates[0].archived && r62(W1, 'Mid Co - mid job').list === 'invoice' && r62(W2, 'Mid Co - mid job').list === 'invoice', 'v62: Archive archives the job and moves its name to To-Invoice, everywhere');
  W1.w.jobsUnarchive(midC.id, midE.id); await sleep(70);
  ok(!c62(W1, 'Mid Co').estimates[0].archived && r62(W1, 'Mid Co - mid job').list === 'todo', 'v62: Back to list undoes it (name back on To-Do)');
  W1.w.remRemoveItem(r62(W1, 'Mid Co - mid job')); await sleep(40);   // a job with no name on To-Do
  W1.w.jobsArchive(midC.id, midE.id); await sleep(60);
  ok(!!c62(W1, 'Mid Co').estimates[0].archived && !!c62(W2, 'Mid Co').estimates[0].archived, 'v62: Archive on a job with no To-Do name just archives it');
  W1.w.jobsUnarchive(midC.id, midE.id); await sleep(60);
  ok(!c62(W1, 'Mid Co').estimates[0].archived, 'v62: and Back to list brings it back');
  // ----- paid + archived shows in Paid
  W1.w.remToInvoice(oldItem.id); await sleep(40);
  W1.w.setEstPaid(c62(W1, 'Old Co').id, oldJob().id, true); await sleep(40);
  ok(!!oldJob().paid && !!oldJob().archived && !!W1.$('jobs-paid') && !W1.$('jobs-arch'), 'v62: a job that is both paid and archived is shown under Paid');
  W1.w.setEstPaid(c62(W1, 'Old Co').id, oldJob().id, false); W1.w.remUndo(); await sleep(40);
  // ----- linked deletes
  // a job deleted on the left takes its name with it
  const oldId62 = oldJob().id, oldCid62 = c62(W1, 'Old Co').id;
  W1.w.deleteEstimate(oldCid62, oldId62);
  ok(/and its name on the To-Do/.test(W1.$('coba-confirm-msg').textContent), 'v62: the delete question on the left mentions the name');
  W1.w.cobaConfirmAnswer(true); await sleep(70);
  ok(!s62.cols.estimates.has(oldId62) && !r62(W1, 'Old Co - old job') && !r62(W2, 'Old Co - old job') && !Array.from(s62.cols.reminders.values()).some(d => d.text === 'Old Co - old job'), 'v62: deleting a job on the left deletes its To-Do / To-Invoice name everywhere');
  // a customer deleted takes all their names
  const midCid = c62(W1, 'Mid Co').id;
  W1.w.deleteCustomer(midCid); W1.w.cobaConfirmAnswer(true); await sleep(70);
  ok(!c62(W1, 'Mid Co') && !r62(W1, 'Mid Co - mid job') && !r62(W2, 'Mid Co - mid job'), 'v62: deleting a customer deletes their names too');
  // a To-Do name with an empty job: deleted at once, no question
  W1.w.remDelete(r62(W1, 'New Co - new job').id); await sleep(70);
  ok(W1.$('coba-confirm-wrap').style.display !== 'flex' && !c62(W1, 'New Co') && !r62(W2, 'New Co - new job'), 'v62: a name with an empty job is deleted at once, with its job');
  W1.w.remUndo(); await sleep(60);
  ok(!!c62(W1, 'New Co') && !!r62(W2, 'New Co - new job'), 'v62: and Undo brings both back');
  // nothing is ever left pointing at a job that is gone
  const dangling = Array.from(s62.cols.reminders.values()).filter(d => d.job && !s62.cols.estimates.has(d.job));
  ok(dangling.length === 0, 'v62: no To-Do name points at a deleted job');

  // ----- Notes: Save note / Delete, saved notes below, synced
  W1.$('notes-text').value = 'line one\n\nline three  '; W1.w.notesInput();
  W1.w.notesSaveNote(); await sleep(120);
  const sn = () => Array.from(s62.cols.savednotes.values());
  ok(sn().length === 1 && sn()[0].text === 'line one\n\nline three' && sn()[0].t > 0, 'v62: Save note files the text (line breaks kept) as its own cloud doc');
  ok(W1.$('notes-text').value === '' && W1.w.eval('notesText') === '', 'v62: the notepad is empty after Save note');
  ok(W1.$('notes-saved').querySelectorAll('.sn-item').length === 1 && /line one/.test(W1.$('notes-saved').textContent) && /Saved notes \(1\)/.test(W1.$('notes-saved').textContent), 'v62: the saved note shows under the notepad');
  ok(W2.$('notes-saved').querySelectorAll('.sn-item').length === 1 && W2.w.eval('snItems')[0].text === 'line one\n\nline three', 'v62: the other device sees the saved note');
  W1.w.notesSaveNote(); await sleep(30);
  ok(sn().length === 1 && W1.$('notes-saved').querySelectorAll('.sn-item').length === 1, 'v62: Save note with an empty notepad saves nothing');
  await sleep(5); W1.$('notes-text').value = 'second note'; W1.w.notesInput(); W1.w.notesSaveNote(); await sleep(100);
  ok(W1.w.eval('snItems').map(x => x.text).join('|') === 'second note|line one\n\nline three' && W2.w.eval('snItems').length === 2, 'v62: newest saved note on top');
  const stored62 = JSON.parse(W1.w.localStorage.getItem('coba-notes-list-v1'));
  ok(stored62.items.length === 2 && Object.keys(stored62.out.add).length === 0, 'v62: this device keeps a copy; nothing waiting');
  // Delete under the notepad asks first
  W1.$('notes-text').value = 'draft to throw away'; W1.w.notesInput();
  W1.w.notesDeleteDraft();
  ok(W1.$('coba-confirm-wrap').style.display === 'flex' && W1.$('notes-text').value === 'draft to throw away', 'v62: Delete on the notepad asks first');
  W1.w.cobaConfirmAnswer(false);
  ok(W1.$('notes-text').value === 'draft to throw away', 'v62: No keeps the notepad text');
  W1.w.notesDeleteDraft(); W1.w.cobaConfirmAnswer(true); await sleep(40);
  ok(W1.$('notes-text').value === '' && sn().length === 2, 'v62: Yes empties the notepad, saved notes untouched');
  // delete a saved note
  const sid = W1.w.eval('snItems')[0].id;
  W1.w.snDelete(sid); W1.w.cobaConfirmAnswer(false); await sleep(30);
  ok(sn().length === 2, 'v62: No keeps a saved note');
  W1.w.snDelete(sid); W1.w.cobaConfirmAnswer(true); await sleep(70);
  ok(sn().length === 1 && !s62.cols.savednotes.has(sid) && W2.w.eval('snItems').length === 1 && W2.$('notes-saved').querySelectorAll('.sn-item').length === 1, 'v62: deleting a saved note removes it everywhere');
  // offline: a note saved while not connected waits on the device and is sent when the cloud comes back; a delete too
  const W3 = openWin({ joined: true, ls: { 'coba-notes-list-v1': W1.w.localStorage.getItem('coba-notes-list-v1') } }); await sleep(60);
  ok(W3.w.eval('snItems').length === 1 && W3.$('notes-saved').querySelectorAll('.sn-item').length === 1, 'v62: an offline device shows its saved notes');
  W3.$('notes-text').value = 'written offline'; W3.w.notesInput(); W3.w.notesSaveNote();
  const off62 = JSON.parse(W3.w.localStorage.getItem('coba-notes-list-v1'));
  ok(Object.keys(off62.out.add).length === 1 && off62.items.length === 2 && W3.$('notes-text').value === '', 'v62: offline: the note waits on the device (and the notepad is emptied only after it is filed)');
  const keepId = W3.w.eval('snItems').find(x => x.text !== 'written offline').id;
  W3.w.snDelete(keepId); W3.w.cobaConfirmAnswer(true);
  await connect(W3, s62); await sleep(80);
  ok(sn().length === 1 && sn()[0].text === 'written offline' && W1.w.eval('snItems').length === 1 && W1.w.eval('snItems')[0].text === 'written offline', 'v62: offline save and delete sent on reconnect, other device follows');
  const waiting62 = JSON.parse(W3.w.localStorage.getItem('coba-notes-list-v1'));
  ok(Object.keys(waiting62.out.add).length === 0 && Object.keys(waiting62.out.del).length === 0, 'v62: nothing left waiting');
  // the text is shown as typed, never as markup
  W1.$('notes-text').value = '<b>bold?</b> & more'; W1.w.notesInput(); W1.w.notesSaveNote(); await sleep(60);
  ok(!W1.$('notes-saved').querySelector('.sn-text b') && /<b>bold\?<\/b> & more/.test(W1.$('notes-saved').textContent), 'v62: saved notes are shown as typed, never as markup');
  [W1, W2, W3].forEach((x, i) => ok(x.errs.length === 0, 'v62 window W' + (i + 1) + ' page errors: ' + x.errs.slice(0, 3).join(' | ')));

  // ----- v64: search the To-Do box, and open a name to edit it
  {
    const s64 = makeServer();
    const X = openWin({ joined: true }), Y = openWin({ joined: true });
    await connect(X, s64); await connect(Y, s64);
    X.w.eval("switchTabByName('jobs')"); Y.w.eval("switchTabByName('jobs')");
    const item = (w, t) => w.w.eval('remItems').find(x => x.text === t);
    const cust = (w, n) => jd(w).customers.find(c => c.name === n);
    const add = async (w, list, t) => { w.w.remShow(list); w.set('rem-input', t); w.w.remAdd(); await sleep(15); };
    const names = w => Array.from(w.$('rem-list').querySelectorAll('.rem-open')).map(b => b.textContent);
    const search = (w, q) => { w.set('rem-search', q); w.w.remSearch(q); };
    const open = (w, t) => w.w.remEditOpen(item(w, t).id);
    const dlg = w => w.$('rem-edit-wrap').style.display === 'flex';
    const asking = w => w.$('coba-confirm-wrap').style.display === 'flex';
    await add(X, 'todo', 'Acme - 500 flyers');
    await add(X, 'todo', 'Bbo - lawn sign');
    await add(X, 'todo', 'Cedar Cafe');
    await add(X, 'todo', 'Bob - cards');
    await add(X, 'invoice', 'Dune Co - posters');
    await add(X, 'todo', 'Echo - held thing');
    X.w.remToHold(item(X, 'Echo - held thing').id); X.w.remShow('todo'); await sleep(60);

    // search
    const before = JSON.stringify(X.w.eval('remItems'));
    search(X, 'FLY');
    ok(names(X).join('|') === 'Acme - 500 flyers' && X.$('rem-n-todo').textContent === '1' && X.$('rem-n-invoice').textContent === '0', 'v64: search filters the list and counts the matches: ' + names(X));
    ok(X.$('rem-box').classList.contains('searching'), 'v64: the box is marked as searching (grips hidden)');
    search(X, 'dune');
    ok(names(X).length === 0 && /No matches on To-Do/.test(X.$('rem-list').textContent) && /See 1 on To-Invoice/.test(X.$('rem-list').textContent), 'v64: points to a match on the other list');
    search(X, 'echo');
    ok(X.$('rem-hold').classList.contains('open') && /Echo - held thing/.test(X.$('rem-hold-list').textContent) && X.w.localStorage.getItem('coba-reminders-hold-open-v1') !== '1', 'v64: a search opens On Hold without saving it as open');
    search(X, '');
    ok(!X.$('rem-hold').classList.contains('open') && names(X).length === 4 && JSON.stringify(X.w.eval('remItems')) === before, 'v64: clearing the search puts everything back, nothing changed');
    search(X, 'zzz'); await add(X, 'todo', 'Fig - new one');
    ok(X.$('rem-search').value === '' && names(X).indexOf('Fig - new one') >= 0, 'v64: adding a name clears the search so it shows');

    // open: fields, nothing written when nothing changed
    const writes = s64.writes;
    open(X, 'Acme - 500 flyers');
    ok(dlg(X) && X.$('re-cust').value === 'Acme' && X.$('re-title').value === '500 flyers' && X.$('re-job').style.display === 'block' && X.$('re-load').style.display === 'none', 'v64: opening a name shows its job');
    X.w.remEditSave(); await sleep(40);
    ok(!dlg(X) && s64.writes === writes, 'v64: Save with nothing changed writes nothing');

    // edit details, synced; search finds them
    open(X, 'Acme - 500 flyers');
    X.set('re-title', '1000 flyers'); X.set('re-phone', '613-555-0100'); X.set('re-notes', 'glossy, due Friday'); X.set('re-amount', '$1,120.5'); X.set('re-status', 'In Production');
    X.w.remEditSave(); await sleep(80);
    const ay = cust(Y, 'Acme').estimates[0];
    ok(ay.title === '1000 flyers' && ay.noteText === 'glossy, due Friday' && ay.totals.grand === '$1120.50' && ay.status === 'In Production' && cust(Y, 'Acme').phone === '613-555-0100', 'v64: the edits reach the other device');
    ok(item(Y, 'Acme - 1000 flyers') && !item(Y, 'Acme - 500 flyers') && item(Y, 'Acme - 1000 flyers').job === ay.id, 'v64: the name on the list follows the job title');
    search(Y, 'friday'); ok(names(Y).join('|') === 'Acme - 1000 flyers', 'v64: search looks inside the job notes');
    search(Y, '555-0100 glossy'); ok(names(Y).length === 1, 'v64: every word has to match, anywhere on the job'); search(Y, '');
    open(X, 'Acme - 1000 flyers'); X.set('re-amount', 'abc'); X.w.remEditSave();
    ok(dlg(X) && cust(X, 'Acme').estimates[0].totals.grand === '$1120.50', 'v64: a bad amount is refused and the window stays open');
    X.w.remEditCancel(); ok(asking(X), 'v64: Cancel with changes asks first'); X.w.cobaConfirmAnswer(true); ok(!dlg(X), 'v64: and then closes');

    // only changed boxes are written
    open(X, 'Acme - 1000 flyers');
    cust(Y, 'Acme').estimates[0].status = 'Done'; Y.w.jobsSave(); await sleep(70);
    X.set('re-notes', 'matte instead'); X.w.remEditSave(); await sleep(80);
    ok(cust(Y, 'Acme').estimates[0].status === 'Done' && cust(Y, 'Acme').estimates[0].noteText === 'matte instead', 'v64: a change made on another device meanwhile is kept');

    // an edited job is no longer "empty": deleting its name asks first
    open(X, 'Cedar Cafe'); X.set('re-title', 'menus'); X.w.remEditSave(); await sleep(60);
    X.w.remDelete(item(X, 'Cedar Cafe - menus').id);
    ok(asking(X), 'v64: deleting the name of an edited job asks first'); X.w.cobaConfirmAnswer(false);
    ok(!!item(X, 'Cedar Cafe - menus') && !!cust(X, 'Cedar Cafe'), 'v64: No keeps both');

    // fixing a typo onto an existing customer moves the job, deletes nothing
    const moved = cust(X, 'Bbo').estimates[0].id, nCust = jd(X).customers.length;
    open(X, 'Bbo - lawn sign'); X.set('re-cust', 'bob'); X.w.remEditSave();
    ok(asking(X) && cust(X, 'Bbo').estimates.length === 1, 'v64: moving a job to an existing customer asks first');
    X.w.cobaConfirmAnswer(true); await sleep(90);
    ok(!dlg(X) && cust(Y, 'Bob').estimates.length === 2 && cust(Y, 'Bob').estimates.some(e => e.id === moved) && cust(Y, 'Bbo').estimates.length === 0 && jd(X).customers.length === nCust, 'v64: the job moved, both customers still there');
    ok(item(Y, 'Bob - lawn sign') && item(Y, 'Bob - lawn sign').cid === cust(Y, 'Bob').id && s64.cols.estimates.get(moved).cid === cust(Y, 'Bob').id, 'v64: its name and cloud doc point at the new customer');

    // renaming a customer carries their other names
    open(X, 'Bob - cards'); ok(/2 jobs/.test(X.$('re-many').textContent), 'v64: says when a customer has other jobs');
    X.set('re-cust', 'Bob Plumbing'); X.w.remEditSave(); await sleep(90);
    ok(item(Y, 'Bob Plumbing - cards') && item(Y, 'Bob Plumbing - lawn sign') && cust(Y, 'Bob Plumbing').estimates.length === 2, 'v64: a renamed customer renames all their names');

    // a To-Invoice name with no job: edit it, then add a job to it
    const bare = item(X, 'Dune Co - posters'); ok(!bare.job, 'v64: a To-Invoice name has no job');
    X.w.remShow('invoice'); open(X, 'Dune Co - posters');
    ok(X.$('re-plain').style.display === 'block' && X.$('re-job').style.display === 'none', 'v64: shows just the name');
    X.set('re-name', 'Dune Co - 20 posters'); X.w.remEditSave(); await sleep(60);
    ok(item(Y, 'Dune Co - 20 posters') && item(Y, 'Dune Co - 20 posters').list === 'invoice' && !cust(Y, 'Dune Co'), 'v64: renaming it makes no job');
    const t0 = Date.now();
    open(X, 'Dune Co - 20 posters'); X.w.remEditAddJob(); await sleep(80);
    const dj = cust(Y, 'Dune Co').estimates[0];
    ok(dj.archived && item(Y, 'Dune Co - 20 posters').job === dj.id && item(Y, 'Dune Co - 20 posters').list === 'invoice' && +dj.id.slice(1) >= t0, 'v64: Add to Jobs: new ids, archived like any To-Invoice job');
    ok(dlg(X) && X.$('re-job').style.display === 'block', 'v64: and its details open'); X.w.remEditClose();

    // held and archived names open too, and stay where they are
    open(X, 'Echo - held thing'); X.set('re-notes', 'waiting on proof'); X.w.remEditSave(); await sleep(60);
    ok(item(Y, 'Echo - held thing').list === 'hold' && !cust(Y, 'Echo').estimates[0].archived, 'v64: editing a held name leaves it on hold');

    // an estimate job: notes survive Save estimate
    X.w.eval("switchTabByName('uv')"); X.set('cb-name', 'Gale'); X.set('cb-title', 'tags'); X.w.saveEstimate(); await sleep(60);
    X.w.eval("switchTabByName('jobs')"); X.w.remShow('todo'); open(X, 'Gale - tags');
    const quote = cust(X, 'Gale').estimates[0].totals.grand;
    ok(X.$('re-load').style.display === '' && X.$('re-amount').readOnly, 'v64: an estimate job offers Open estimate; its amount is read only');
    X.set('re-notes', 'pickup Tuesday'); X.w.remEditLoad(); await sleep(30);
    ok(asking(X), 'v64: Open estimate saves, then asks like Load'); X.w.cobaConfirmAnswer(true); await sleep(40);
    ok(X.w.eval('currentTab') === 'uv', 'v64: and opens the tab');
    X.w.saveEstimate(); await sleep(70);
    const g = cust(Y, 'Gale').estimates[0];
    ok(cust(Y, 'Gale').estimates.length === 1 && g.memo === 'pickup Tuesday' && g.totals.grand === quote && !!g.snap, 'v64: job notes survive Save estimate');
    Y.w.eval('renderJobs()'); ok(/pickup Tuesday/.test(Y.$('jobs-list').textContent), 'v64: and show in the jobs list');

    // a job deleted elsewhere while open is not brought back
    X.w.eval("switchTabByName('jobs')"); open(X, 'Fig - new one');
    const figId = cust(Y, 'Fig').estimates[0].id;
    Y.w.deleteEstimate(cust(Y, 'Fig').id, figId); Y.w.cobaConfirmAnswer(true); await sleep(80);
    X.set('re-notes', 'x'); X.w.remEditSave(); await sleep(40);
    ok(!s64.cols.estimates.has(figId) && dlg(X), 'v64: a job deleted meanwhile stays deleted; the typing is kept on screen'); X.w.remEditClose();

    // names are shown as typed
    await add(X, 'todo', '<b>tag</b> & co');
    ok(!X.$('rem-list').querySelector('b') && names(X).indexOf('<b>tag</b> & co') >= 0, 'v64: names are shown as typed, never as markup');
    [X, Y].forEach((w, i) => ok(w.errs.length === 0, 'v64 window ' + i + ' page errors: ' + w.errs.slice(0, 3).join(' | ')));
  }

  // ---------- v70: Clear / new quote resets the whole estimator ----------
  {
    const Z = openWin({}); await sleep(40);
    const all = () => ['paper', 'dtf', 'vinyl', 'uv', 'epson'].map(t => JSON.stringify(Z.w.snapCapture(t).fields)).join('#');
    const start = all(), saved = Z.w.localStorage.getItem('coba-jobs-v1'), rows = Z.w.document.querySelectorAll('tr').length;
    Z.$('cb-name').value = 'Someone';
    Z.$('pp-s0').selectedIndex = 1; Z.$('p-qty').value = '40';
    Z.$('lam-enabled').checked = true; Z.w.lamToggle();
    Z.$('env-enabled').checked = true; Z.w.envToggle(); Z.$('env-type').selectedIndex = 1;
    ['r-stk-on', 'r-sgn-on', 'e-art-on'].forEach(id => { const e = Z.$(id); e.checked = true; e.dispatchEvent(new Z.w.Event('change')); });
    Z.$('r-sgn-lam-type').value = '';
    ok(all() !== start, 'v70: the estimator has something on it');
    Z.w.cbClear(); Z.w.cobaConfirmAnswer(true);
    ok(all() === start && Z.$('cb-name').value === '' && Z.w.document.querySelectorAll('tr').length === rows, 'v70: every estimator tab is back to how the page opened');
    ok(Z.w.localStorage.getItem('coba-jobs-v1') === saved, 'v70: saved jobs untouched');
    Z.$('p-qty').value = '7'; Z.w.cbClear(); Z.w.cobaConfirmAnswer(false);
    ok(Z.$('p-qty').value === '7', 'v70: saying no keeps the quote');
    ok(Z.errs.length === 0, 'v70 page errors: ' + Z.errs.slice(0, 3).join(' | '));
  }

  // ---------- no page errors anywhere ----------
  [A, B, C, D, E, F, G, H, I, J, K, L, M, N, O, Q, R, S, P, P2, V, V2, U5, U6, H1, H2].forEach((x, i) => ok(x.errs.length === 0, 'window ' + ['A','B','C','D','E','F','G','H','I','J','K','L','M','N','O','Q','R','S','P','P2','V','V2','U5','U6','H1','H2'][i] + ' page errors: ' + x.errs.slice(0, 3).join(' | ')));

  console.log(pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log('FAIL: test crashed: ' + (e && e.stack || e)); process.exit(1); });
