/* ============================== ATTENDANCE AUDIT (read-only) ==============================
 * Run auditAttendance() from the Apps Script editor (select it in the function list, press Run).
 * It READS Punches, Employees, FaceCheckFailures and Requests and changes none of them. The only thing it
 * writes is a separate tab, "Attendance Audit", which it clears and refills on every run.
 *
 * It answers: "this person worked, why doesn't the app show it?" for every employee and day since the
 * 1st of last month, using the same IN/OUT pairing rules as admin.html / me.html (buildShifts).
 * Not part of the web app: nothing in ACTIONS calls it, so it is never reachable from the pages.
 */
const AUDIT_COUNTED_ = ['ACCEPTED', 'APPROVED', 'MANUAL'];   // must match COUNTED in admin.html / me.html
const AUDIT_MAX_SHIFT_MS_ = 24 * 3600000;                   // must match MAX_SHIFT_MS / OPEN_SHIFT_MAX_H

// Same pairing as buildShifts in admin.html / me.html.
function auditPair_(ps, statuses) {
  const now = Date.now();
  const list = ps.filter(p => statuses.indexOf(p.status) >= 0).sort((a, b) => Number(a.epoch) - Number(b.epoch));
  const shifts = [], issues = []; let open = null;
  list.forEach(p => {
    if (p.type === 'IN') { if (open) issues.push({ kind: 'Missing OUT', p: open }); open = p; }
    else if (open && Number(p.epoch) - Number(open.epoch) <= AUDIT_MAX_SHIFT_MS_) { shifts.push({ i: open, o: p, h: (Number(p.epoch) - Number(open.epoch)) / 3600000 }); open = null; }
    else issues.push({ kind: 'OUT without IN', p });
  });
  if (open) issues.push({ kind: now - Number(open.epoch) > AUDIT_MAX_SHIFT_MS_ ? 'Missing OUT' : 'On shift now', p: open });
  return { shifts, issues };
}

function auditAttendance() {
  const now = Date.now();
  const thisMonth = Utilities.formatDate(new Date(now), TZ, 'yyyy-MM');
  const fromMonth = addMonths_(thisMonth, -1);
  const from = new Date(fromMonth + '-01T00:00:00+05:30').getTime();
  const fromYmd = fromMonth + '-01';

  const emps = rows_('Employees'), empById = {};
  emps.forEach(e => { empById[e.id] = e; });
  const all = rows_('Punches');
  const out = [];   // [empId, name, branch, date, problem, detail, punches, hoursAtStake, fix]
  const add = (empId, date, problem, detail, punches, hrs, fix) => {
    const e = empById[empId] || {};
    out.push([empId, e.name || '', e.branch || '', date, problem, detail, punches || '', hrs == null ? '' : Math.round(hrs * 100) / 100, fix]);
  };
  const fmt = p => p.type + ' ' + String(p.time).slice(5, 16).replace('T', ' ') + ' ' + p.status + (p.reason ? ' (' + String(p.reason).slice(0, 90) + ')' : '');

  // ---- 1. Rows the pages can never show: bad epoch/time/type/status, unknown employee ----
  const KNOWN = AUDIT_COUNTED_.concat(['FLAGGED', 'REJECTED']);
  all.forEach(p => {
    const ep = Number(p.epoch), tEp = new Date(String(p.time)).getTime();
    const recent = (isFinite(ep) && ep >= from) || (isFinite(tEp) && tEp >= from);
    if (!recent) return;
    const date = String(p.time).slice(0, 10);
    if (!p.epoch || !isFinite(ep)) add(p.empId, date, 'BAD ROW: no epoch', 'epoch cell is empty or not a number — every page filters punches by epoch, so this one is invisible', fmt(p), null, 'Fix the epoch cell (ms since 1970) or re-add the punch with Admin → Add manual punch');
    else if (isFinite(tEp) && Math.abs(tEp - ep) > 120000) add(p.empId, date, 'BAD ROW: time ≠ epoch', 'time and epoch disagree by ' + Math.round(Math.abs(tEp - ep) / 60000) + ' min — pages pair by epoch but show the time', fmt(p), null, 'Use Admin → edit punch to set the correct time (it rewrites both)');
    if (p.type !== 'IN' && p.type !== 'OUT') add(p.empId, date, 'BAD ROW: type', 'type is "' + p.type + '" — only IN/OUT are paired', fmt(p), null, 'Set type to IN or OUT');
    if (KNOWN.indexOf(p.status) < 0) add(p.empId, date, 'BAD ROW: status', 'status "' + p.status + '" is not one the pages understand', fmt(p), null, 'Set status to ACCEPTED / FLAGGED / APPROVED / REJECTED / MANUAL');
    if (!empById[p.empId]) add(p.empId, date, 'ORPHAN PUNCH', 'no employee row has this exact ID (typo, spaces, or the ID was changed) — admin never shows it', fmt(p), null, 'Correct empId on the punch, or the ID on the Employees sheet');
  });

  // ---- 2. Per employee: pair exactly like the pages do, then again counting FLAGGED, and compare ----
  const byEmp = {};
  all.forEach(p => { const ep = Number(p.epoch); if (isFinite(ep) && ep >= from - AUDIT_MAX_SHIFT_MS_) (byEmp[p.empId] = byEmp[p.empId] || []).push(p); });
  const pair = auditPair_;
  const flagReasons = {}, suspectThen = {};
  Object.keys(byEmp).forEach(id => {
    if (isTest_(id) && !(empById[id] && empById[id].status === 'Active')) return;
    const ps = byEmp[id];
    const counted = pair(ps, AUDIT_COUNTED_);
    const ifApproved = pair(ps, AUDIT_COUNTED_.concat(['FLAGGED']));
    const key = s => s.i.punchId + '>' + s.o.punchId;
    const have = {}; counted.shifts.forEach(s => { have[key(s)] = 1; });

    // 2a. Shifts that exist only once FLAGGED punches are approved — the commonest "worked but not showing"
    ifApproved.shifts.forEach(s => {
      if (have[key(s)] || String(s.i.time).slice(0, 10) < fromYmd) return;
      const fl = [s.i, s.o].filter(p => p.status === 'FLAGGED');
      fl.forEach(p => String(p.reason || 'no reason').split(';').forEach(r => { r = r.trim().replace(/\(.*\)/, '').replace(/score [\d.]+.*/, '').trim(); flagReasons[r] = (flagReasons[r] || 0) + 1; }));
      add(id, String(s.i.time).slice(0, 10), 'NOT SHOWN: flagged punch', fl.length + ' of the 2 punches is FLAGGED, so the whole shift counts as 0 h until approved', fmt(s.i) + ' | ' + fmt(s.o), s.h,
        'Admin → Review: look at the selfie (and photo on file), Approve if genuine');
    });
    // 2b. Problems that remain even if every flagged punch is approved
    ifApproved.issues.forEach(x => {
      const p = x.p, date = String(p.time).slice(0, 10);
      if (date < fromYmd || x.kind === 'On shift now') return;
      if (p.status === 'REJECTED') return;
      if (x.kind === 'Missing OUT') add(id, date, 'NOT SHOWN: missing OUT', 'IN with no OUT — no hours are paid for this day', fmt(p), null,
        'If they did work: approve their "missed punch-out" request, or Admin → add manual OUT. If an evening IN follows a lost morning IN, the "IN" is really their OUT: edit it to OUT');
      else add(id, date, 'NOT SHOWN: OUT without IN', 'OUT with no IN before it (IN lost, rejected, or older than 24 h)', fmt(p), null, 'Admin → add manual IN for the real start time');
    });
    // 2c. Retry type-flips: an OUT minutes after the IN, usually a re-tap after an error screen
    ifApproved.shifts.forEach(s => {
      if (!(s.h * 60 < 20 && String(s.i.time).slice(0, 10) >= fromYmd)) return;
      // What follows within 24 h (any status) — says which repair, if any, fits this one.
      const oe = Number(s.o.epoch), nxt = ps.filter(p => Number(p.epoch) > oe && Number(p.epoch) <= oe + 864e5).sort((a, b) => Number(a.epoch) - Number(b.epoch));
      const live = nxt.filter(p => p.status !== 'REJECTED');
      const gapH = p => (Number(p.epoch) - Number(s.i.epoch)) / 3600000;
      const then = !live.length ? 'NOTHING within 24 h — real OUT never punched; employee must report it'
        : live[0].status === 'FLAGGED' ? 'next punch is FLAGGED — review it first'
        : live[0].status === 'MANUAL' ? 'next punch is MANUAL — HR already added it'
        : live[0].type === 'IN' && live[1] && live[1].type === 'OUT' && Number(live[1].epoch) - Number(live[0].epoch) < 20 * 60000 ? 'next IN has an OUT minutes later too — retry at both ends (repairable)'
        : live[0].type === 'IN' && live[1] && live[1].type === 'OUT' ? 'next IN has its own normal OUT — likely a real short shift'
        : live[0].type === 'IN' ? 'next is an IN with no OUT, ' + (gapH(live[0]) < 2 ? 'under 2 h after the start' : gapH(live[0]) > 18 ? 'over 18 h after the start' : '2–18 h after the start') + ' — retry flip'
        : live[0].type === 'OUT' ? 'next is the real OUT — retry flip (repairable if within 2–18 h of the start and ≤ 60 days old)'
        : 'next is ' + live[0].type;
      const tag = then.split(' — ')[0]; suspectThen[tag] = (suspectThen[tag] || 0) + 1;
      add(id, String(s.i.time).slice(0, 10), 'SUSPECT: OUT minutes after IN',
        Math.round(s.h * 60) + '-minute "shift" · THEN: ' + then,
        fmt(s.i) + ' | ' + fmt(s.o) + (nxt.length ? ' || next: ' + nxt.slice(0, 3).map(fmt).join(' | ') : ''), s.h, 'Edit the short OUT away (or to the real OUT time) and fix the following evening IN → OUT');
    });
    // 2d. Approved/accepted pairs counted but REJECTED partner
    ps.filter(p => p.status === 'REJECTED' && Number(p.epoch) >= from).forEach(p =>
      add(id, String(p.time).slice(0, 10), 'INFO: rejected punch', 'rejected punches are ignored; if its partner was genuine that shift shows nothing', fmt(p), null, 'Check whether the rejection was intended'));
  });

  // ---- 3. Tried to punch, nothing saved: face-check failures on a day with no punch at all ----
  const punchDays = {}; all.forEach(p => { punchDays[p.empId + '|' + String(p.time).slice(0, 10)] = 1; });
  const tries = {};
  rows_('FaceCheckFailures').forEach(f => { const d = String(f.ts).slice(0, 10); if (d < fromYmd) return; const k = f.empId + '|' + d; (tries[k] = tries[k] || []).push(f.kind); });
  Object.keys(tries).forEach(k => {
    if (punchDays[k]) return;
    const [id, d] = k.split('|'); const kinds = {}; tries[k].forEach(x => { kinds[x] = (kinds[x] || 0) + 1; });
    add(id, d, 'TRIED, NOTHING SAVED', tries[k].length + ' failed face/camera checks and no punch recorded that day: ' + JSON.stringify(kinds), '', null,
      'Ask the employee; add manual IN/OUT. Repeated CAMERA/BLACK_FEED = phone problem; FACE_MATCH = re-enroll their face');
  });

  // ---- 4. People the pages hide ----
  emps.forEach(e => {
    if (isTest_(e.id) && e.status === 'Active') add(e.id, '', 'HIDDEN: test-range ID', 'IDs WAFF-900 to WAFF-999 are treated as test accounts — excluded from admin, payroll and exports', '', null, 'Give this person a real WAFF ID below 900');
  });
  const pend = rows_('Requests').filter(r => r.status === 'PENDING' && (r.kind === 'MISSED_PUNCHOUT' || r.kind === 'CORRECTION'));
  pend.forEach(r => add(r.empId, String(r.createdAt).slice(0, 10), 'WAITING: ' + r.kind + ' request', 'employee already reported it; the hours appear once HR approves', String(r.data).slice(0, 150), null, 'Admin → Requests: approve or reject'));

  // ---- write the report ----
  const kinds = {}; let hrs = 0;
  out.forEach(r => { kinds[r[4]] = (kinds[r[4]] || 0) + 1; if (r[4] === 'NOT SHOWN: flagged punch') hrs += Number(r[7]) || 0; });
  const ss = ss_(); let sh = ss.getSheetByName('Attendance Audit');
  if (!sh) sh = ss.insertSheet('Attendance Audit'); else sh.clear();
  const summary = [['Attendance audit', 'run ' + iso_(new Date(now)) + ' · punches since ' + fromYmd + ' · read-only (this tab is the only thing written)', '', '', '', '', '', '', '']];
  Object.keys(kinds).sort().forEach(k => summary.push(['', k, kinds[k] + ' row(s)', '', '', '', '', '', '']));
  summary.push(['', 'Hours hidden behind flagged punches', Math.round(hrs * 10) / 10 + ' h', '', '', '', '', '', '']);
  summary.push(['', 'Why those punches were flagged (count)', JSON.stringify(flagReasons), '', '', '', '', '', '']);
  summary.push(['', '', '', '', '', '', '', '', '']);
  summary.push(['WAFF ID', 'Name', 'Branch', 'Date', 'Problem', 'Detail', 'Punches involved', 'Hours at stake', 'How to fix']);
  out.sort((a, b) => (a[4] + a[3] + a[0]).localeCompare(b[4] + b[3] + b[0]));
  const rowsOut = summary.concat(out);
  sh.getRange(1, 1, rowsOut.length, 9).setNumberFormat('@').setValues(rowsOut.map(r => r.map(v => String(v))));
  sh.getRange(summary.length, 1, 1, 9).setFontWeight('bold');
  sh.setFrozenRows(summary.length);
  Logger.log('Attendance audit: ' + out.length + ' rows. ' + JSON.stringify(kinds) + ' · hours hidden behind flags: ' + Math.round(hrs * 10) / 10 + ' · flag reasons: ' + JSON.stringify(flagReasons) + ' · suspect pairs, what follows: ' + JSON.stringify(suspectThen));
}

/* ============================== REPAIR: corrections approved before v36 ==============================
 * Before v36, approving a CORRECTION request added manual punches without removing the wrong ones, so many
 * approved days still show 0 h. These replay what approval now does: only machine punches (ACCEPTED / FLAGGED) in
 * the window are replaced, never APPROVED / MANUAL ones; corrections over 20 h are skipped (typos); and a request
 * is skipped if replacing would LOWER that day's hours — a repair only ever adds hours back. (Missed punch-outs
 * replace nothing, so they are not part of this.)
 *   previewCorrectionRepair()  — changes NOTHING; writes the "Correction Repair" tab: every approved request of
 *                                the last 60 days, the punches that would be superseded, and that day's hours
 *                                before → after.
 *   applyCorrectionRepair()    — does exactly what the preview lists: marks those punches REJECTED with a note
 *                                "Superseded by <kind> <requestId> (was <old status> <type>)". Nothing is deleted;
 *                                approving a punch in Admin → Review brings it back.
 * Requests are replayed oldest first, so where two corrections cover the same day the newer one wins.
 */
function previewCorrectionRepair() { return correctionRepair_(false); }
function applyCorrectionRepair() { return correctionRepair_(true); }

function correctionRepair_(apply) {
  const lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    const since = iso_(new Date(Date.now() - 60 * 864e5));
    const reqs = rows_('Requests').filter(r => r.status === 'APPROVED' && r.kind === 'CORRECTION' && String(r.decidedAt) >= since)
      .sort((a, b) => String(a.decidedAt).localeCompare(String(b.decidedAt)));
    const all = rows_('Punches');
    const status = all.map(r => r.status);           // simulated statuses as the replay goes
    const out = []; let changed = 0, hrsBefore = 0, hrsAfter = 0, dropped = 0;
    // The shifts the pairing makes around this request's window, given the current (simulated) statuses.
    const dayShifts = (empId, fromEp, toEp) => {
      const ps = all.map((r, i) => Object.assign({}, r, { status: status[i] })).filter(r => r.empId === empId && Number(r.epoch) >= fromEp - AUDIT_MAX_SHIFT_MS_ && Number(r.epoch) <= toEp + AUDIT_MAX_SHIFT_MS_);
      return auditPair_(ps, AUDIT_COUNTED_).shifts.filter(s => Number(s.i.epoch) >= fromEp - 3 * 3600000 && Number(s.i.epoch) <= toEp);
    };
    const hm = t => String(t).slice(11, 16), fmtShifts = sh => sh.map(s => hm(s.i.time) + '→' + (String(s.o.time).slice(0, 10) !== String(s.i.time).slice(0, 10) ? 'next day ' : '') + hm(s.o.time) + ' (' + s.h.toFixed(1) + ' h)').join(', ') || 'none';
    const sumH = sh => sh.reduce((t, s) => t + s.h, 0);
    reqs.forEach(q => {
      let w; try { w = correctionWindow_(q); } catch (e) { return; }
      if (!isFinite(w.inEp) || !isFinite(w.outEp)) { out.push([q.requestId, q.kind, q.empId, q.name, '', '', 'SKIPPED: unreadable request data', '', '', '', '', '', '']); return; }
      const mine = all.map((r, i) => i).filter(i => String(all[i].reviewNote).indexOf(q.requestId) >= 0 && status[i] !== 'REJECTED');
      if (w.long) { out.push([q.requestId, q.kind, q.empId, q.name, iso_(new Date(w.inEp)).slice(0, 10), hm(iso_(new Date(w.inEp))) + '–' + hm(iso_(new Date(w.outEp))), 'SKIPPED: over ' + CORRECTION_MAX_H + ' h — likely a typo, left as is', '', '', '', '', '', '']); return; }
      if (!mine.length) { out.push([q.requestId, q.kind, q.empId, q.name, String(q.data).slice(0, 60), '', 'SKIPPED: no manual punch from this request found', '', '', '', '', '', '']); return; }
      const keep = w.keep.concat(mine.map(i => all[i].punchId));
      const hit = all.map((r, i) => i).filter(i => all[i].empId === q.empId && SUPERSEDABLE_.indexOf(status[i]) >= 0 && keep.indexOf(all[i].punchId) < 0 && Number(all[i].epoch) >= w.from && Number(all[i].epoch) <= w.to);
      const shBefore = dayShifts(q.empId, w.inEp, w.outEp), before = sumH(shBefore);
      const was = hit.map(i => status[i]);
      hit.forEach(i => { status[i] = 'REJECTED'; });
      const shAfter = dayShifts(q.empId, w.inEp, w.outEp), after = sumH(shAfter);
      if (!hit.length) return;   // nothing in the way — this approval already worked
      if (after < before - 0.05) {   // a repair must only ever add hours back — anything else is left for HR to look at
        hit.forEach((i, k) => { status[i] = was[k]; });
        dropped++;
        out.push([q.requestId, q.kind, q.empId, q.name, iso_(new Date(w.inEp)).slice(0, 10), hm(iso_(new Date(w.inEp))) + '–' + hm(iso_(new Date(w.outEp))),
          'SKIPPED: would lose hours (' + before.toFixed(1) + ' → ' + after.toFixed(1) + ') — left as is', Math.round(before * 100) / 100, fmtShifts(shBefore), '', '', 'check by hand', '']);
        return;
      }
      changed += hit.length; hrsBefore += before; hrsAfter += after;
      out.push([q.requestId, q.kind, q.empId, q.name, iso_(new Date(w.inEp)).slice(0, 10), hm(iso_(new Date(w.inEp))) + '–' + hm(iso_(new Date(w.outEp))),
        hit.map(i => all[i].type + ' ' + String(all[i].time).slice(11, 16) + ' ' + all[i].status).join(', '),
        Math.round(before * 100) / 100, fmtShifts(shBefore), Math.round(after * 100) / 100, fmtShifts(shAfter),
        after > before + 0.05 ? 'more hours' : 'same', apply ? 'APPLIED' : 'preview']);
      if (apply) {
        const when = iso_(new Date());
        hit.forEach(i => updateObj_('Punches', i, { status: 'REJECTED', reviewedBy: 'repair', reviewedAt: when,
          reviewNote: (all[i].reviewNote ? all[i].reviewNote + '; ' : '') + 'Superseded by ' + q.kind + ' ' + q.requestId + ' (was ' + all[i].status + ' ' + all[i].type + ')' }));
      }
    });
    if (apply && changed) audit_('repair', 'applyCorrectionRepair', changed + ' punches superseded across ' + out.filter(r => r[12] === 'APPLIED').length + ' requests');
    const ss = ss_(); let sh = ss.getSheetByName('Correction Repair');
    if (!sh) sh = ss.insertSheet('Correction Repair'); else sh.clear();
    const head = [[apply ? 'APPLIED ' + iso_(new Date()) : 'PREVIEW ' + iso_(new Date()) + ' — nothing changed. Run applyCorrectionRepair to do this.', '', '', '', '', '', '', '', '', '', '', '', ''],
      ['', 'Punches to supersede: ' + changed, 'Hours on these days: ' + (Math.round(hrsBefore * 10) / 10) + ' → ' + (Math.round(hrsAfter * 10) / 10), 'Skipped because they would lose hours: ' + dropped, '', '', '', '', '', '', '', '', ''],
      ['Request', 'Kind', 'WAFF ID', 'Name', 'Day', 'Approved times', 'Punches superseded', 'Hours before', 'Shifts before', 'Hours after', 'Shifts after', 'Change', 'State']];
    const rowsOut = head.concat(out);
    sh.getRange(1, 1, rowsOut.length, 13).setNumberFormat('@').setValues(rowsOut.map(r => r.map(v => String(v))));
    sh.getRange(3, 1, 1, 13).setFontWeight('bold'); sh.setFrozenRows(3);
    Logger.log((apply ? 'APPLIED: ' : 'PREVIEW: ') + changed + ' punches across ' + out.filter(r => !String(r[6]).startsWith('SKIPPED')).length + ' requests · hours ' + hrsBefore.toFixed(1) + ' → ' + hrsAfter.toFixed(1) + ' · skipped (would lose hours): ' + dropped);
  } finally { lock.releaseLock(); }
}


/* ============================== CLEAN-UP: manual punches that duplicate saved ones ==============================
 * HR often re-added punches the app had already saved ("punched but app missed"). Two INs then two OUTs split one
 * shift into a "Missing OUT" + "OUT without IN" pair and only the inner manual pair was paid. A group is
 * consecutive same-type punches of one employee (no opposite-type punch between), each within 60 min of the
 * previous one, that includes a MANUAL punch:
 *   - if the group has a punch the app saved (ACCEPTED / APPROVED), the MANUAL ones in it are removed;
 *   - if it is all MANUAL, the most recently added one is kept;
 *   - a group with a punch still waiting in Review (FLAGGED) is left for HR.
 * "Removed" = status REJECTED with a note (approve it in Review to bring it back). Any group whose removal would
 * LOWER that employee's hours around it is skipped and listed. Last 60 days. Idempotent.
 *   previewDuplicateCleanup()  — changes nothing, fills the "Duplicate Punch Clean-up" tab
 *   applyDuplicateCleanup()    — does exactly what the preview lists
 */
function previewDuplicateCleanup() { return duplicateCleanup_(false); }
function applyDuplicateCleanup() { return duplicateCleanup_(true); }

function duplicateCleanup_(apply) {
  const lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    const since = Date.now() - 60 * 864e5, G = 60 * 60000;
    const all = rows_('Punches'), status = all.map(r => r.status);
    const byEmp = {};
    all.forEach((r, i) => { if (Number(r.epoch) >= since - 864e5 && r.status !== 'REJECTED') (byEmp[r.empId] = byEmp[r.empId] || []).push(i); });
    const hm = t => String(t).slice(5, 16).replace('T', ' ');
    const shiftsAround = (empId, lo, hi) => {
      const ps = all.map((r, i) => Object.assign({}, r, { status: status[i] })).filter(r => r.empId === empId && Number(r.epoch) >= lo - 2 * 864e5 && Number(r.epoch) <= hi + 2 * 864e5);
      return auditPair_(ps, AUDIT_COUNTED_).shifts.filter(s => Number(s.i.epoch) >= lo - 864e5 && Number(s.i.epoch) <= hi + 864e5);
    };
    const fmt = sh => sh.map(s => String(s.i.time).slice(5, 10) + ' ' + String(s.i.time).slice(11, 16) + '→' + String(s.o.time).slice(11, 16) + ' (' + s.h.toFixed(1) + ' h)').join(', ') || 'none';
    const sum = sh => sh.reduce((t, s) => t + s.h, 0);
    const out = []; let removed = 0, groups = 0, skipped = 0, gained = 0;
    Object.keys(byEmp).forEach(empId => {
      const idx = byEmp[empId].sort((a, b) => Number(all[a].epoch) - Number(all[b].epoch));
      const grp = [];
      idx.forEach(i => {
        const cur = grp[grp.length - 1], prev = cur && cur[cur.length - 1];
        if (prev !== undefined && all[prev].type === all[i].type && Number(all[i].epoch) - Number(all[prev].epoch) <= G) cur.push(i); else grp.push([i]);
      });
      grp.forEach(g => {
        if (g.length < 2 || !g.some(i => all[i].status === 'MANUAL') || Number(all[g[0]].epoch) < since) return;
        if (g.some(i => all[i].status === 'FLAGGED')) return;
        const machine = g.filter(i => all[i].status === 'ACCEPTED' || all[i].status === 'APPROVED');
        let drop = g.filter(i => all[i].status === 'MANUAL');
        if (!machine.length) { const keepM = drop.slice().sort((a, b) => String(all[a].reviewedAt).localeCompare(String(all[b].reviewedAt)) || a - b).pop(); drop = drop.filter(i => i !== keepM); }
        if (!drop.length) return;
        const lo = Number(all[g[0]].epoch), hi = Number(all[g[g.length - 1]].epoch);
        const before = shiftsAround(empId, lo, hi);
        drop.forEach(i => { status[i] = 'REJECTED'; });
        const after = shiftsAround(empId, lo, hi);
        const desc = i => all[i].type + ' ' + hm(all[i].time) + ' ' + all[i].status + (all[i].reviewNote ? ' "' + String(all[i].reviewNote).slice(0, 30) + '"' : '');
        const kept = g.filter(i => drop.indexOf(i) < 0).map(desc).join(', ');
        if (sum(after) < sum(before) - 0.05) {
          drop.forEach(i => { status[i] = all[i].status; }); skipped++;
          out.push([empId, all[g[0]].name, kept, drop.map(desc).join(', '), sum(before).toFixed(2), fmt(before), sum(after).toFixed(2), fmt(after), 'SKIPPED: would lose hours — check by hand', '']);
          return;
        }
        groups++; removed += drop.length; if (sum(after) > sum(before) + 0.05) gained++;
        out.push([empId, all[g[0]].name, kept, drop.map(desc).join(', '), sum(before).toFixed(2), fmt(before), sum(after).toFixed(2), fmt(after),
          sum(after) > sum(before) + 0.05 ? 'more hours' : 'same hours', apply ? 'APPLIED' : 'preview']);
        if (apply) {
          const when = iso_(new Date());
          drop.forEach(i => updateObj_('Punches', i, { status: 'REJECTED', reviewedBy: 'cleanup', reviewedAt: when,
            reviewNote: (all[i].reviewNote ? all[i].reviewNote + '; ' : '') + 'Duplicate of a punch already saved (was MANUAL ' + all[i].type + ')' }));
        }
      });
    });
    if (apply && removed) audit_('cleanup', 'applyDuplicateCleanup', removed + ' duplicate manual punches removed in ' + groups + ' groups');
    const ss = ss_(); let sh = ss.getSheetByName('Duplicate Punch Clean-up');
    if (!sh) sh = ss.insertSheet('Duplicate Punch Clean-up'); else sh.clear();
    const head = [[(apply ? 'APPLIED ' : 'PREVIEW ') + iso_(new Date()) + (apply ? '' : ' — nothing changed. Run applyDuplicateCleanup to do this.'), '', '', '', '', '', '', '', '', ''],
      ['', 'Duplicates to remove: ' + removed + ' in ' + groups + ' groups', 'Groups that gain hours: ' + gained + ' (the rest stay the same)', 'Skipped (would lose hours): ' + skipped, '', '', '', '', '', ''],
      ['WAFF ID', 'Name', 'Kept', 'Removed', 'Hours before', 'Shifts before', 'Hours after', 'Shifts after', 'Change', 'State']];
    const rowsOut = head.concat(out);
    sh.getRange(1, 1, rowsOut.length, 10).setNumberFormat('@').setValues(rowsOut.map(r => r.map(v => String(v))));
    sh.getRange(3, 1, 1, 10).setFontWeight('bold'); sh.setFrozenRows(3);
    Logger.log((apply ? 'APPLIED: ' : 'PREVIEW: ') + removed + ' duplicate punches in ' + groups + ' groups · ' + gained + ' gain hours · skipped (would lose hours): ' + skipped);
  } finally { lock.releaseLock(); }
}

/* ============================== REPAIR: retry flips from before v36 ==============================
 * Before v36, a false "not saved" error made staff punch again, and the retry was saved as the opposite type:
 *  A) start-of-shift retry:  IN 09:00 → OUT 09:05 (the retry) → IN 18:02 (really the OUT) → next punch is an IN
 *     (or nothing, over 24 h ago).  Fix: remove the 09:05 OUT, turn the 18:02 IN into an OUT → 09:00–18:02.
 *  C) start-of-shift retry, real OUT saved: IN 18:09 → OUT 18:14 (the retry) → OUT 02:58 (no IN between).
 *     Fix: remove the 18:14 OUT → 18:09–02:58.
 *  D) retry at both ends: IN 09:00 → OUT 09:03 (retry) → IN 18:00 (really the OUT) → OUT 18:04 (retry of it).
 *     Fix: remove both short OUTs, turn the 18:00 IN into an OUT → 09:00–18:00.
 *  B) end-of-shift retry:    … OUT 18:02 → IN 18:06 (the retry) → next punch is an IN (or nothing, over 24 h ago).
 *     Fix: remove the 18:06 IN.
 * Only the app's own punches (ACCEPTED / APPROVED) are touched — never MANUAL, never anything still FLAGGED.
 * "Remove" = status REJECTED with a note; "turn into OUT" = type changed with a note saying it was an IN.
 * Patterns A, C and D also need the resulting shift to be 2–18 h. Anything that would LOWER the employee's hours is skipped
 * and listed. Last 60 days. Idempotent.
 *   previewRetryFlipRepair()  — changes nothing, fills the "Retry Flip Repair" tab
 *   applyRetryFlipRepair()    — does exactly what the preview lists
 */
function previewRetryFlipRepair() { return retryFlipRepair_(false); }
function applyRetryFlipRepair() { return retryFlipRepair_(true); }

function retryFlipRepair_(apply) {
  const lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    const now = Date.now(), since = now - 60 * 864e5, SHORT = 20 * 60000, H = 3600000;
    const all = rows_('Punches'), status = all.map(r => r.status), type = all.map(r => r.type);
    const machine = i => status[i] === 'ACCEPTED' || status[i] === 'APPROVED';
    const byEmp = {};
    all.forEach((r, i) => { if (r.status !== 'REJECTED' && Number(r.epoch) >= since - 2 * 864e5) (byEmp[r.empId] = byEmp[r.empId] || []).push(i); });
    const ep = i => Number(all[i].epoch), hm = i => String(all[i].time).slice(5, 16).replace('T', ' ');
    const around = (empId, lo, hi) => {
      const ps = all.map((r, i) => Object.assign({}, r, { status: status[i], type: type[i] })).filter(r => r.empId === empId && Number(r.epoch) >= lo - 2 * 864e5 && Number(r.epoch) <= hi + 2 * 864e5);
      return auditPair_(ps, AUDIT_COUNTED_).shifts.filter(s => Number(s.i.epoch) >= lo - 864e5 && Number(s.i.epoch) <= hi + 864e5);
    };
    const fmt = sh => sh.map(s => String(s.i.time).slice(5, 10) + ' ' + String(s.i.time).slice(11, 16) + '→' + String(s.o.time).slice(11, 16) + ' (' + s.h.toFixed(1) + ' h)').join(', ') || 'none';
    const sum = sh => sh.reduce((t, s) => t + s.h, 0);
    const out = []; let nA = 0, nB = 0, skipped = 0, gained = 0;
    Object.keys(byEmp).forEach(empId => {
      const live = () => byEmp[empId].filter(i => status[i] !== 'REJECTED').sort((a, b) => ep(a) - ep(b));
      // the punch after position k is an IN, or there is none and it is over 24 h old → this IN never got an OUT
      const dangling = (L, k) => L[k + 1] === undefined ? now - ep(L[k]) > 24 * H : type[L[k + 1]] === 'IN';
      let L = live();
      for (let k = 0; k < L.length; k++) {
        const a = L[k], b = L[k + 1], c = L[k + 2];
        if (b === undefined || ep(a) < since) continue;
        let fix = null;
        const d = L[k + 3];
        // D) retry at both ends: IN 09:00 → OUT 09:03 (retry) → IN 18:00 (really the OUT) → OUT 18:04 (retry of it)
        if (type[a] === 'IN' && type[b] === 'OUT' && ep(b) - ep(a) < SHORT && c !== undefined && type[c] === 'IN' && d !== undefined && type[d] === 'OUT'
            && ep(d) - ep(c) < SHORT && machine(b) && machine(c) && machine(d) && status[a] !== 'FLAGGED' && ep(c) - ep(a) >= 2 * H && ep(c) - ep(a) <= 18 * H)
          fix = { kind: 'D: retry at both ends', drop: [b, d], flip: c, lo: ep(a), hi: ep(d) };
        // A) IN → OUT minutes later → IN that never got an OUT
        else if (type[a] === 'IN' && type[b] === 'OUT' && ep(b) - ep(a) < SHORT && c !== undefined && type[c] === 'IN' && dangling(L, k + 2)
            && machine(b) && machine(c) && status[a] !== 'FLAGGED' && ep(c) - ep(a) >= 2 * H && ep(c) - ep(a) <= 18 * H)
          fix = { kind: 'A: retry at start', drop: [b], flip: c, lo: ep(a), hi: ep(c) };
        // C) IN → OUT minutes later → the real OUT (two OUTs in a row, no IN between)
        else if (type[a] === 'IN' && type[b] === 'OUT' && ep(b) - ep(a) < SHORT && c !== undefined && type[c] === 'OUT'
            && machine(b) && status[a] !== 'FLAGGED' && status[c] !== 'FLAGGED' && ep(c) - ep(a) >= 2 * H && ep(c) - ep(a) <= 18 * H)
          fix = { kind: 'C: retry at start, real OUT saved', drop: [b], flip: null, lo: ep(a), hi: ep(c) };
        // B) OUT → IN minutes later that never got an OUT
        else if (type[a] === 'OUT' && type[b] === 'IN' && ep(b) - ep(a) < SHORT && machine(b) && status[a] !== 'FLAGGED' && dangling(L, k + 1))
          fix = { kind: 'B: retry at end', drop: [b], flip: null, lo: ep(a), hi: ep(b) };
        if (!fix) continue;
        const before = around(empId, fix.lo, fix.hi);
        fix.drop.forEach(i => { status[i] = 'REJECTED'; }); if (fix.flip !== null) type[fix.flip] = 'OUT';
        const after = around(empId, fix.lo, fix.hi);
        const what = fix.drop.map(i => 'remove ' + all[i].type + ' ' + hm(i)).concat(fix.flip !== null ? ['IN ' + hm(fix.flip) + ' → OUT'] : []).join(', ');
        if (sum(after) < sum(before) - 0.05) {
          fix.drop.forEach(i => { status[i] = all[i].status; }); if (fix.flip !== null) type[fix.flip] = all[fix.flip].type;
          skipped++;
          out.push([empId, all[a].name, fix.kind, what, sum(before).toFixed(2), fmt(before), '', '', 'SKIPPED: would lose hours — check by hand', '']);
          continue;
        }
        if (fix.flip !== null || fix.kind[0] === 'C') nA++; else nB++;
        if (sum(after) > sum(before) + 0.05) gained++;
        out.push([empId, all[a].name, fix.kind, what, sum(before).toFixed(2), fmt(before), sum(after).toFixed(2), fmt(after), sum(after) > sum(before) + 0.05 ? 'more hours' : 'same hours', apply ? 'APPLIED' : 'preview']);
        if (apply) {
          const when = iso_(new Date());
          fix.drop.forEach(i => updateObj_('Punches', i, { status: 'REJECTED', reviewedBy: 'repair', reviewedAt: when,
            reviewNote: (all[i].reviewNote ? all[i].reviewNote + '; ' : '') + 'Retry flip: duplicate punch minutes after the previous one (was ' + all[i].status + ' ' + all[i].type + ')' }));
          if (fix.flip !== null) updateObj_('Punches', fix.flip, { type: 'OUT', reviewedBy: 'repair', reviewedAt: when,
            reviewNote: (all[fix.flip].reviewNote ? all[fix.flip].reviewNote + '; ' : '') + 'Retry flip: was saved as IN, really the OUT' });
        }
        L = live(); k = -1;   // re-scan this employee with the fix in place
      }
    });
    if (apply && (nA + nB)) audit_('repair', 'applyRetryFlipRepair', nA + ' start-of-shift and ' + nB + ' end-of-shift retry flips fixed');
    const ss = ss_(); let sh = ss.getSheetByName('Retry Flip Repair');
    if (!sh) sh = ss.insertSheet('Retry Flip Repair'); else sh.clear();
    const head = [[(apply ? 'APPLIED ' : 'PREVIEW ') + iso_(new Date()) + (apply ? '' : ' — nothing changed. Run applyRetryFlipRepair to do this.'), '', '', '', '', '', '', '', '', ''],
      ['', 'Start-of-shift fixes: ' + nA, 'End-of-shift fixes: ' + nB, 'Fixes that gain hours: ' + gained, 'Skipped (would lose hours): ' + skipped, '', '', '', '', ''],
      ['WAFF ID', 'Name', 'Pattern', 'Change', 'Hours before', 'Shifts before', 'Hours after', 'Shifts after', 'Result', 'State']];
    const rowsOut = head.concat(out);
    sh.getRange(1, 1, rowsOut.length, 10).setNumberFormat('@').setValues(rowsOut.map(r => r.map(v => String(v))));
    sh.getRange(3, 1, 1, 10).setFontWeight('bold'); sh.setFrozenRows(3);
    Logger.log((apply ? 'APPLIED: ' : 'PREVIEW: ') + nA + ' start-of-shift + ' + nB + ' end-of-shift retry flips · ' + gained + ' gain hours · skipped (would lose hours): ' + skipped);
  } finally { lock.releaseLock(); }
}
