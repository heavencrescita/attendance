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
  const flagReasons = {};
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
      if (s.h * 60 < 20 && String(s.i.time).slice(0, 10) >= fromYmd) add(id, String(s.i.time).slice(0, 10), 'SUSPECT: OUT minutes after IN',
        Math.round(s.h * 60) + '-minute "shift" — usually a punch that WAS saved, then retried after an error, so the retry was stored as OUT and the real OUT later became a new IN',
        fmt(s.i) + ' | ' + fmt(s.o), s.h, 'Edit the short OUT away (or to the real OUT time) and fix the following evening IN → OUT');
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
  Logger.log('Attendance audit: ' + out.length + ' rows. ' + JSON.stringify(kinds) + ' · hours hidden behind flags: ' + Math.round(hrs * 10) / 10 + ' · flag reasons: ' + JSON.stringify(flagReasons));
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
