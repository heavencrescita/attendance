/**
 * The Belgian Waffle Cafe — Attendance backend (Google Apps Script)
 * Owner: heavencrescita@gmail.com · Data: "BWC Attendance" Google Sheet · Selfies: Drive folder "BWC Attendance Selfies"
 *
 * Front-ends (GitHub Pages) call doPost with a plain-text JSON body: { action, ...params }.
 *   Staff  : staffStatus, punch                       (WAFF ID + PIN on every call; punch needs the liveness nonce from staffStatus)
 *   Manager: managerStatus, storeCapture         (one-time store geotag + outside/inside photos)
 *   Admin  : login, logout, bootstrap, saveEmployee, resetPin, bulkPins, saveStore, unlockStore, reviewPunch,
 *            addManualPunch, addReg, delReg, setWeekOff, getSelfie, saveUser, changePassword, importMonth, enrollFace
 *  * Run setup() once from the editor to create the sheets and seed employees + stores.
 */
const SHEET_ID = '1RLcNQg5PrgxRt51lyeF_U8HPcYOGvDnJb4RQii0qzH4';
const TZ = 'Asia/Kolkata';
const SELFIE_ROOT = 'BWC Attendance Selfies';
const CAPTURE_ROOT = 'BWC Store Captures';
const PETTYCASH_ROOT = 'BWC Petty Cash Invoices';
const CHALLENGE_SECONDS = 1800;          // liveness challenge must be used within 30 min (retries + photo fallback happen on one challenge)
const GESTURES = ['BLINK', 'SMILE', 'OPEN_MOUTH', 'TURN_HEAD'];
const VIRTUAL_CAM = /virtual|obs|manycam|droidcam|snap camera|epoccam|iriun|xsplit|splitcam|camtwist|ivcam|e2esoft/i;
const OPEN_SHIFT_MAX_H = 24;         // an IN older than this can no longer be closed by an OUT (June data has 21 h double shifts)
const PUNCHOUT_CUTOFF_HM = '04:00';  // self-service punch-out stays open until 4am IST — past that a shift can no longer be closed that way, only a missed-punchout request + Sarah's approval can fix it. Hours worked still stop counting at 3am regardless (see payroll-engine.js capOutEpoch_).
const DUP_PUNCH_MIN = 2;             // ignore a second punch within 2 minutes
// An OUT this soon after the IN is almost always a retry after a false "not saved" error, which used to close the
// shift at 0.1 h and turn the real end-of-day punch into a fresh IN. The punch page asks "Are you leaving now?"
// first and sends confirmShort; without it the server refuses (older cached pages).
const SHORT_SHIFT_MIN = 20;
const PIN_MAX_FAILS = 5;             // lock a WAFF ID for 15 min after 5 wrong PINs
const SESSION_SECONDS = 6 * 60 * 60; // admin session length
const FACE_DESC_LEN = 128;           // face-api.js faceRecognitionNet descriptor length
const FACE_MATCH_THRESHOLD = 0.5;    // Euclidean distance below this = same person (face-api.js docs recommend ~0.5-0.6)
const FACE_ENROLL_ROOT = 'BWC Face Enrollments';
// Like a phone's face unlock, each person keeps several reference faces (up to FACE_MAX_TEMPLATES) and a punch
// is matched against the closest one. The first reference (from enrollment) is kept forever as an anchor; the
// rest are learned from punches that passed everything (live check + face + GPS) with a confident match
// (≤ FACE_LEARN_MAX). That keeps up with beards, glasses, lighting and different phones without letting
// a weak match slowly drift the template towards someone else.
const FACE_MAX_TEMPLATES = 5;
const FACE_LEARN_MAX = 0.42;         // only learn from a confident match (stricter than FACE_MATCH_THRESHOLD)
const FACE_LEARN_MIN = 0.15;         // closer than this to an existing reference adds nothing new — skip it
// A live-checked punch whose face did NOT match keeps its descriptor in FaceSamples; when HR approves that punch the
// face is learned as a new reference (HR has looked at it). Only near misses are kept — past this score it is more
// likely a different person or an unusable photo, and approving it must not teach the system that face.
const FACE_SAMPLE_MAX = 0.65;
// Work days (since WORKDAY_FROM): a day runs 04:00 → 04:00 IST (the punch-out cutoff) and counts as ONE shift, first
// IN to last OUT; gaps over 30 min between an OUT and the next IN are unpaid breaks (payroll, client side). A lone IN within STRAY_MIN
// after the day's last OUT (or an OUT within STRAY_MIN before its first IN) is a retry tap and ignored. Mirrors
// buildShifts in admin.html / me.html.
const WORKDAY_FROM = '2026-12-01';
const STRAY_MIN = 30;
const REVIEW_OVERDUE_H = 48;         // a punch waiting for HR longer than this is called out to the employee and to HR
const ALERT_DAYS = 14;               // login reminders look back this far

const SHEETS = {
  Stores:    ['code', 'name', 'lat', 'lng', 'radiusM', 'active', 'updatedAt', 'updatedBy', 'capturedBy', 'capturedAt', 'outsideId', 'insideId', 'locked'],
  Employees: ['id', 'name', 'branch', 'payType', 'plan', 'duty', 'status', 'woEligible', 'roaming', 'pinHash', 'pinSalt', 'pinSetAt', 'updatedAt', 'updatedBy', 'woDays', 'dailyRate', 'mgrStores',
    'phone', 'altPhone', 'email', 'address', 'emergencyName', 'emergencyPhone', 'bankAcct', 'ifsc', 'acctName', 'doj', 'faceDescriptor', 'faceEnrolledAt', 'faceEnrolledBy', 'faceSelfieId'],
  Requests:  ['requestId', 'empId', 'name', 'kind', 'data', 'status', 'createdAt', 'decidedBy', 'decidedAt', 'decisionNote'],
  Punches:   ['punchId', 'empId', 'name', 'type', 'time', 'epoch', 'lat', 'lng', 'accuracyM', 'store', 'distanceM', 'status', 'reason', 'selfieId', 'pairedIn', 'device', 'reviewedBy', 'reviewedAt', 'reviewNote', 'liveness', 'selfieHash'],
  ImportedShifts: ['empId', 'name', 'month', 'date', 'inT', 'outT', 'hours', 'branch', 'source'],
  V9Ref:     ['empId', 'month', 'net', 'base', 'ot', 'ded', 'add', 'days', 'hrs', 'name', 'branch', 'payType', 'plan', 'duty', 'status', 'woEligible', 'woDays', 'dailyRate', 'source'],
  Releases:  ['month', 'releasedBy', 'releasedAt', 'note'],
  StoreCaptures: ['captureId', 'store', 'empId', 'name', 'time', 'lat', 'lng', 'accuracyM', 'selfieId', 'outsideId', 'insideId', 'hashes', 'checks', 'status'],
  Shifts:    ['shiftId', 'store', 'empId', 'name', 'date', 'type', 'start', 'end', 'hours', 'note', 'status', 'feedback', 'plannedBy', 'plannedAt', 'respondedAt', 'updatedAt', 'notifiedAt'],
  Complaints: ['complaintId', 'empId', 'name', 'createdAt', 'category', 'urgency', 'summary', 'peopleInvolved', 'desiredOutcome', 'transcript', 'status', 'resolvedAt', 'resolvedBy', 'resolutionNote'],
  Deductions:['rowId', 'empId', 'month', 'category', 'amount', 'note', 'addedBy', 'addedAt'],
  Additions: ['rowId', 'empId', 'month', 'category', 'amount', 'note', 'addedBy', 'addedAt'],
  WeekOff:   ['empId', 'month', 'days', 'setBy', 'setAt'],
  Users:     ['user', 'role', 'pwHash', 'pwSalt', 'active', 'createdAt'],
  Config:    ['key', 'value'],
  Audit:     ['time', 'user', 'action', 'detail'],
  FaceSamples: ['punchId', 'empId', 'descriptor', 'createdAt'],
  FaceCheckFailures: ['ts', 'empId', 'name', 'store', 'kind', 'message', 'maxFaces', 'durationMs', 'steps', 'cameraLabel', 'ua'],
  // Every punch try and how it ended (SAVED / DUPLICATE / NOT_SAVED, or NO_ANSWER when the phone never heard back and
  // reported it at the next login). `at` is the epoch of the try itself. This is what answers "I punched but it isn't there".
  PunchAttempts: ['ts', 'at', 'attemptId', 'empId', 'outcome', 'type', 'punchId', 'status', 'error', 'ua'],
  // Pay terms by effective date. A row holds the terms from `effective` (YYYY-MM-DD) until the next row's date; the first
  // row (effective blank) is what the person was on before the first recorded revision. No rows = Employees terms apply always.
  PayHistory: ['empId', 'effective', 'payType', 'plan', 'duty', 'woEligible', 'woDays', 'dailyRate', 'note', 'at', 'by'],
  // Draft payslips shared with staff to check before the final release: one row per person (the figures admin showed when
  // it was shared; `detail` is JSON with the breakdown), and one DraftShares row per month. Sharing again replaces both.
  PayDrafts: ['month', 'empId', 'name', 'net', 'base', 'ot', 'ded', 'add', 'days', 'hrs', 'detail', 'sharedAt'],
  DraftShares: ['month', 'sharedAt', 'sharedBy', 'checkBy', 'count', 'note'],
  // Complaint talks. ComplaintTalks is written ONLY by the Stock recon app (ComplaintTalksServer.gs): one row per person who
  // was on shift (kind 'new', round 0), and one more each time the manager says they spoke ('spoke') or closed it ('closed'). TalkReplies is written ONLY here, from My BWC.
  ComplaintTalks: ['talkId', 'empId', 'round', 'store', 'workDay', 'manager', 'toldAt', 'items', 'fix', 'refund', 'kind', 'message'],
  TalkReplies: ['talkId', 'empId', 'round', 'answer', 'note', 'at']
};
const DEFAULT_CONFIG = { goodAccuracyM: 50, defaultRadiusM: 50, halfDayHrs: 4, weekOffsPerMonth: 4, otMultiplier: 1, maxCaptureAccM: 30 };

/* ============================== HTTP ============================== */
function doGet() {
  return ContentService.createTextOutput('BWC Attendance API is running.');
}

function doPost(e) {
  let out; resetRowCache_();
  try {
    const p = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const fn = ACTIONS[p.action];
    if (!fn) throw new Error('Unknown action');
    out = fn(p);
  } catch (err) {
    out = { ok: false, error: String(err && err.message || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

const ACTIONS = {
  staffStatus: staffStatus_, punch: punch_, tracePunches: tracePunches_,
  login: login_, logout: logout_, bootstrap: bootstrap_,
  saveEmployee: saveEmployee_, delPayRevision: delPayRevision_, importMissing: importMissing_, shareDraft: shareDraft_, resetPin: resetPin_, bulkPins: bulkPins_,
  saveStore: saveStore_, reviewPunch: reviewPunch_, addManualPunch: addManualPunch_, editPunch: editPunch_,
  addReg: addReg_, delReg: delReg_, setWeekOff: setWeekOff_, getSelfie: getSelfie_,
  saveUser: saveUser_, changePassword: changePassword_, enrollFace: enrollFace_,
  managerStatus: managerStatus_, storeCapture: storeCapture_, unlockStore: unlockStore_, importMonth: importMonth_,
  planWeek: planWeek_, planSave: planSave_, planCancel: planCancel_, planNotify: planNotify_,
  staffShifts: staffShifts_, staffRespond: staffRespond_,
  portal: portal_, staffRequest: staffRequest_, staffPin: staffPin_, talkReply: talkReply_, reviewRequest: reviewRequest_, setBank: setBank_, testAccount: testAccount_, releaseMonth: releaseMonth_,
  forceFaceReenroll: forceFaceReenroll_, bulkApproveFaceResets: bulkApproveFaceResets_,
    complaintTurn: complaintTurn_, complaintSubmit: complaintSubmit_, complaints: complaints_, resolveComplaint: resolveComplaint_, analyzeComplaints: analyzeComplaints_, cleanupDuplicatePunches: cleanupDuplicatePunches_, flagPunchesReview: flagPunchesReview_, faceCheckFailure: faceCheckFailure_, faceFailures: faceFailures_, approvePunches: approvePunches_
};

/* ============================== STAFF ============================== */
function staffStatus_(p) {
  const emp = checkPin_(p.id, p.pin);
  const open = openShift_(emp.id, Date.now());
  const last = lastPunch_(emp.id);
  // Tries the phone sent but never got an answer for (dropped connection, app closed while saving). The server may
  // have saved them anyway — log only the ones it has no record of, so the trace and the reminders can see them.
  if (Array.isArray(p.unsent) && p.unsent.length) {
    try {
      const known = {}; rows_('PunchAttempts').forEach(a => { if (a.attemptId) known[a.attemptId] = 1; });
      p.unsent.slice(0, 5).forEach(u => {
        const at = Number(u && u.at), id = String(u && u.attemptId || '').slice(0, 40);
        if (!id || known[id] || !(at > Date.now() - ALERT_DAYS * 864e5 && at <= Date.now())) return;
        appendObj_('PunchAttempts', { ts: iso_(new Date()), at, attemptId: id, empId: emp.id, outcome: 'NO_ANSWER', type: String(u.type || '').slice(0, 3),
          error: String(u.error || 'No answer from the server').slice(0, 300), ua: String(p.ua || '').slice(0, 180) });
      });
    } catch (e) { /* diagnostics only — never block a login */ }
  }
  return { ok: true, id: emp.id, name: emp.name, branch: emp.branch, roaming: emp.roaming === 'Yes',
           next: open ? 'OUT' : 'IN', openSince: open ? open.time : null, openStore: open ? open.store : null,
           lastPunch: last ? { punchId: last.punchId, type: last.type, time: last.time, epoch: Number(last.epoch), status: last.status, reason: last.reason, store: last.store } : null,
           shortShiftMin: SHORT_SHIFT_MIN,
           missedPunch: missedPunch_(emp.id), hasFace: !!emp.faceDescriptor,
           alerts: p.alerts ? alerts_(emp.id) : undefined,
           challenge: issueChallenge_(emp.id, 'punch') };
}

// Every punch try is logged with how it ended, so "I punched but it's not there" can be traced: a refused punch used
// to leave no record anywhere (the phone showed "Not saved" and that was it).
function punch_(p) {
  let r;
  try { r = punchCore_(p); }
  catch (err) { logAttempt_(p, 'NOT_SAVED', null, err); throw err; }
  logAttempt_(p, r.duplicate ? 'DUPLICATE' : 'SAVED', r);
  return r;
}
function logAttempt_(p, outcome, r, err) {
  try {
    appendObj_('PunchAttempts', { ts: iso_(new Date()), at: Date.now(), attemptId: String(p.attemptId || '').slice(0, 40), empId: normId_(p.id), outcome,
      type: r ? r.type : '', punchId: r ? r.punchId || '' : '', status: r ? r.status : '', error: err ? String(err && err.message || err).slice(0, 300) : '', ua: String(p.ua || '').slice(0, 180) });
  } catch (e) { /* the log must never change the punch's own outcome */ }
}
function normId_(id) {
  id = String(id || '').trim().toUpperCase();
  return /^\d+$/.test(id) ? 'WAFF-' + (id.length < 3 ? ('000' + id).slice(-3) : id) : id;
}

function punchCore_(p) {
  const emp = checkPin_(p.id, p.pin);
  if (!p.selfie || String(p.selfie).indexOf('data:image/jpeg;base64,') !== 0) throw new Error('A selfie is required');
  const ch = consumeChallenge_(p.nonce, emp.id, 'punch');
  const live = judgeLiveness_(p.liveness, ch);
  if (live.hardBlock) throw new Error(live.reason);   // model failed to load / virtual camera — refuse outright, never silently record
  // Face identity: must match the one reference photo enrolled for this WAFF ID (not just "a live face").
  // No reference yet → this live, liveness-checked face becomes the reference (self-enroll on first punch),
  // and the punch is still flagged below so an admin can spot-check the enrollment in the review queue.
  // A failed face match used to throw here, so nothing was recorded and the employee could retry for 30+
  // minutes. Now it never blocks: the punch is recorded at the real time and FLAGGED with the match score,
  // and HR compares the selfie with the photo on file in the Review tab.
  let faceReason = '', autoEnrollDescriptor = null, learnDescriptor = null, sampleDescriptor = null;
  const fd = p.faceDescriptor;
  const fdValid = Array.isArray(fd) && fd.length === FACE_DESC_LEN && fd.every(x => typeof x === 'number' && isFinite(x));
  if (emp.faceDescriptor) {
    if (!fdValid) faceReason = 'Face not checked — compare selfie with photo on file';
    else {
      const tpl = faceTemplates_(emp.faceDescriptor);
      const dist = tpl.length ? Math.min.apply(null, tpl.map(t => euclid_(t, fd))) : Infinity;
      // Learn only from a confident match that is ALSO close to the original enrollment (tpl[0]) — stops a chain
      // of small steps from slowly drifting the references away from the real person.
      if (dist >= FACE_LEARN_MIN && dist <= FACE_LEARN_MAX && live.ok && euclid_(tpl[0], fd) <= FACE_MATCH_THRESHOLD) learnDescriptor = fd;
      if (!tpl.length) faceReason = 'Face not checked — stored face data unreadable, re-enroll this employee';
      else if (dist > FACE_MATCH_THRESHOLD) {
        faceReason = 'Face did not match photo on file (score ' + dist.toFixed(2) + ', needs ≤ ' + FACE_MATCH_THRESHOLD + ')';
        if (live.ok && dist <= FACE_SAMPLE_MAX) sampleDescriptor = fd;   // learned only if HR approves this punch
      }
      else if (!live.ok) faceReason = 'Face matches photo on file (score ' + dist.toFixed(2) + ')';
    }
  } else if (fdValid && live.ok) {
    autoEnrollDescriptor = fd;   // only a punch that passed the live check may become the reference photo
    faceReason = 'Face auto-enrolled on first punch — review photo';
  } else {
    faceReason = 'No reference photo enrolled for this employee yet';
  }
  const selfieBytes = Utilities.base64Decode(p.selfie.split(',')[1]);
  const selfieHash = bytesHash_(selfieBytes);
  if (rows_('Punches').some(r => r.empId === emp.id && r.selfieHash === selfieHash)) throw new Error('This photo was already used before. Take a new live selfie.');
  const lock = LockService.getScriptLock();
  // was 20000 — fail fast and ask the phone to retry rather than piling up queued executions. A timeout here
  // happens BEFORE anything is written (no row, no auto-enroll), so it's always safe to retry with the same
  // selfie — tagged LOCK_BUSY so the client can retry automatically instead of the employee just seeing an
  // error and possibly walking away with their punch never recorded.
  try { waitLock_(lock, 10000); } catch (e) { throw new Error('LOCK_BUSY: The server was busy for a moment — please tap Punch again.'); }
  let rowNum, type, when, result, punchId, forgot = null;
  try {
    const now = Date.now();
    const cfg = config_();
    const last = lastPunch_(emp.id);
    if (last && now - Number(last.epoch) < DUP_PUNCH_MIN * 60000) {
      return { ok: true, duplicate: true, punchId: last.punchId, type: last.type, time: last.time, status: last.status, store: last.store, distanceM: last.distanceM };
    }
    const open = openShift_(emp.id, now);
    type = open ? 'OUT' : 'IN';
    // "Leaving now, but forgot to punch IN": record a real OUT and send the reported start to HR as a CORRECTION
    // request. Before this the end-of-shift punch became an IN and the whole shift was lost.
    if (!open && p.forgotIn) {
      if (!/^\d{2}:\d{2}$/.test(String(p.startT || ''))) throw new Error('Enter the time you started work');
      const today = Utilities.formatDate(new Date(now), TZ, 'yyyy-MM-dd');
      let stEp = new Date(today + 'T' + p.startT + ':00+05:30').getTime();
      if (stEp >= now) stEp -= 864e5;
      if (now - stEp > CORRECTION_MAX_H * 3600000) throw new Error('That start time is more than ' + CORRECTION_MAX_H + ' hours ago — check it and log in again');
      if (last && last.status !== 'REJECTED' && Number(last.epoch) >= stEp)
        throw new Error('Your last punch was at ' + Utilities.formatDate(new Date(Number(last.epoch)), TZ, 'dd MMM HH:mm') + ' — your start time must be after that. Log in again.');
      type = 'OUT'; forgot = { stEp, startT: p.startT };
    }
    if (open && now - Number(open.epoch) < SHORT_SHIFT_MIN * 60000 && !p.confirmShort) {
      throw new Error('Your punch IN at ' + Utilities.formatDate(new Date(Number(open.epoch)), TZ, 'HH:mm') + ' is already saved — nothing more to do. ' +
        'If you really are leaving now, log in again and confirm. · உங்கள் IN ஏற்கனவே பதிவாகியுள்ளது');
    }

    // Geofence — computed here, never trusted from the phone
    const stores = rows_('Stores').filter(s => truthy_(s.active));
    const allowed = emp.roaming === 'Yes' ? stores : stores.filter(s => s.code === emp.branch);
    const lat = num_(p.lat), lng = num_(p.lng), acc = num_(p.acc);
    let best = null;
    if (lat !== null && lng !== null) {
      allowed.concat(stores).forEach(s => {
        if (s.lat === '' || s.lng === '') return;
        const d = haversine_(lat, lng, Number(s.lat), Number(s.lng));
        const own = allowed.indexOf(s) >= 0;
        if (!best || (own && !best.own) || (own === best.own && d < best.d)) best = { s, d, own };
      });
    }
    const ownReady = allowed.some(s => s.lat !== '' && s.lng !== '');
    let status = 'ACCEPTED', reason = '';
    if (lat === null) { status = 'FLAGGED'; reason = 'No GPS: ' + (p.gpsError || 'not shared'); }
    else if (!ownReady || !best) { status = 'FLAGGED'; reason = 'Store coordinates not set yet'; }
    else if (!best.own || best.d > Number(best.s.radiusM || cfg.defaultRadiusM)) {
      status = 'FLAGGED'; reason = 'Outside fence';
      stores.forEach(s => {   // tell the reviewer if they were actually at a different store
        if (s.lat === '' || allowed.indexOf(s) >= 0) return;
        if (haversine_(lat, lng, Number(s.lat), Number(s.lng)) <= Number(s.radiusM || cfg.defaultRadiusM)) reason = 'At another store (' + s.name + ')';
      });
    }
    else if (acc === null || acc > Number(cfg.goodAccuracyM)) { status = 'FLAGGED'; reason = 'Weak GPS'; }
    if (!live.ok) { reason = reason ? reason + '; ' + live.reason : live.reason; status = 'FLAGGED'; }
    if (faceReason) { reason = reason ? reason + '; ' + faceReason : faceReason; status = 'FLAGGED'; }
    if (forgot) forgot.why = reason;   // everything wrong with the punch itself, before the forgot-IN note
    if (forgot) reason = (reason ? reason + '; ' : '') + 'Forgot to punch IN — start ' + forgot.startT + ' sent to HR';

    when = new Date(now);
    punchId = 'P' + now.toString(36).toUpperCase() + Math.floor(Math.random() * 1296).toString(36).toUpperCase();
    // selfieId is left blank here on purpose — the Drive upload is the slow part of a punch (often 1-5s+,
    // sometimes much worse) and used to run INSIDE this lock, so every punch serialized behind whichever
    // one was mid-upload. That's what was driving simultaneous-execution count up at busy moments. The
    // upload now happens after the lock is released (below) and fills this cell in a moment later.
    const sh = sheet_('Punches');
    sh.appendRow([punchId, emp.id, emp.name, type, iso_(when), now, lat === null ? '' : lat, lng === null ? '' : lng,
      acc === null ? '' : Math.round(acc), best ? best.s.code : (allowed[0] ? allowed[0].code : emp.branch), best ? Math.round(best.d) : '',
      status, reason, '', open ? open.punchId : '', String(p.ua || '').slice(0, 180), '', '', '', live.summary, selfieHash]);
    rowNum = sh.getLastRow();
    result = { ok: true, punchId, type, time: iso_(when), status, reason, store: best ? best.s.name : '', distanceM: best ? Math.round(best.d) : null };
  } finally { lock.releaseLock(); }
  let selfieId = '';
  try {
    selfieId = saveSelfie_(p.selfie, emp, type, when);
    sheet_('Punches').getRange(rowNum, SHEETS.Punches.indexOf('selfieId') + 1).setValue(selfieId);
  } catch (err) {
    // Punch itself is already safely recorded (above) — a selfie-save hiccup shouldn't fail the punch.
    // But silently losing the photo with no trace was its own bug: write a real, HR-visible comment and
    // flag the row for review instead of leaving it blank with no explanation.
    try {
      const note = 'Selfie not saved: ' + (err && err.message || err);
      const reasonCol = SHEETS.Punches.indexOf('reason') + 1, statusCol = SHEETS.Punches.indexOf('status') + 1;
      const sh = sheet_('Punches');
      sh.getRange(rowNum, reasonCol).setValue(result.reason ? result.reason + '; ' + note : note);
      if (result.status === 'ACCEPTED') sh.getRange(rowNum, statusCol).setValue('FLAGGED');
    } catch (err2) { /* note-writing itself failed — punch row is still safe, just without the extra comment */ }
  }
  if (autoEnrollDescriptor) {
    try {
      const emps = rows_('Employees'); const ei = emps.findIndex(r => r.id === emp.id);
      // re-check faceDescriptor is still empty: guards against two near-simultaneous first punches both enrolling
      if (ei >= 0 && !emps[ei].faceDescriptor) {
        updateObj_('Employees', ei, { faceDescriptor: JSON.stringify([roundDesc_(autoEnrollDescriptor)]), faceEnrolledAt: iso_(when), faceEnrolledBy: emp.id + ' (self, first punch)', faceSelfieId: selfieId });
        audit_(emp.id, 'enrollFace', emp.id + ' ' + emp.name + ' (auto-enrolled on first punch)');
      }
    } catch (err) { /* if this fails, faceDescriptor stays empty and the next punch retries the enrollment */ }
  }
  if (learnDescriptor && result.status === 'ACCEPTED') {
    try { learnFace_(emp.id, learnDescriptor); } catch (err) { /* learning is a bonus — never let it affect the punch */ }
  }
  if (forgot) {
    // Approving it (Requests tab) supersedes this app OUT and adds manual IN + OUT, like any correction.
    const outT = Utilities.formatDate(when, TZ, 'HH:mm');
    const note = 'Forgot to punch IN — punched OUT with the app at ' + outT + ' (' + punchId + (result.status !== 'ACCEPTED' ? ', ' + result.status + ': ' + forgot.why : '') + ')';
    try {
      const requestId = 'Q' + Date.now().toString(36).toUpperCase() + Math.floor(Math.random() * 1296).toString(36).toUpperCase();
      appendObj_('Requests', { requestId, empId: emp.id, name: emp.name, kind: 'CORRECTION', status: 'PENDING', createdAt: iso_(when),
        data: JSON.stringify({ date: Utilities.formatDate(new Date(forgot.stEp), TZ, 'yyyy-MM-dd'), inT: forgot.startT, outT, reason: note.slice(0, 300), forgotIn: punchId }) });
      audit_(emp.id, 'staffRequest', 'CORRECTION (forgot IN) ' + forgot.startT + '–' + outT + ' ' + punchId);
      result.forgotRequest = forgot.startT;
    } catch (err) { result.forgotRequest = ''; result.reason = (result.reason || '') + ' · start time not sent — use "Fix my attendance"'; }
  }
  if (sampleDescriptor) {
    try { appendObj_('FaceSamples', { punchId, empId: emp.id, descriptor: JSON.stringify(roundDesc_(sampleDescriptor)), createdAt: iso_(when) }); } catch (err) { /* same */ }
  }
  return result;
}

function checkPin_(id, pin) {
  id = normId_(id);
  const cache = CacheService.getScriptCache();
  const fails = Number(cache.get('fail_' + id) || 0);
  if (fails >= PIN_MAX_FAILS) throw new Error('Too many wrong PINs. Try again in 15 minutes or ask your manager.');
  const emp = rows_('Employees').filter(r => r.id === id)[0];
  if (!emp || emp.status !== 'Active') throw new Error('WAFF ID not found or not active');
  if (!emp.pinHash) throw new Error('PIN not set yet. Ask your manager for your PIN.');
  if (hash_(String(pin || ''), emp.pinSalt) !== emp.pinHash) {
    cache.put('fail_' + id, String(fails + 1), 900);
    throw new Error('Wrong PIN (' + (PIN_MAX_FAILS - fails - 1) + ' tries left)');
  }
  cache.remove('fail_' + id);
  return emp;
}

// The next 4:00am IST strictly after `epoch` — every shift (even the latest overnight one) is closed by then.
function nextCutoff_(epoch) {
  const ymd = Utilities.formatDate(new Date(epoch), TZ, 'yyyy-MM-dd');
  let c = new Date(ymd + 'T' + PUNCHOUT_CUTOFF_HM + ':00+05:30').getTime();
  if (c <= epoch) c += 86400000;
  return c;
}
function openShift_(empId, now) {
  const mine = rows_('Punches').filter(r => r.empId === empId && r.status !== 'REJECTED')
    .sort((a, b) => Number(a.epoch) - Number(b.epoch));
  const last = mine[mine.length - 1];
  if (last && last.type === 'IN' && now - Number(last.epoch) < OPEN_SHIFT_MAX_H * 3600000 && now < nextCutoff_(Number(last.epoch))) return last;
  return null;
}
// Any IN punch that never got an OUT — either because a later IN was punched over it (always a miss, whenever
// it happened), or because it's still the dangling last punch and its own 4:00am cutoff has passed (still mid-shift
// otherwise). Returns the oldest one that isn't already waiting on a pending request, so staff clear them in order.
function missedPunch_(empId) {
  const mine = rows_('Punches').filter(r => r.empId === empId && r.status !== 'REJECTED').sort((a, b) => Number(a.epoch) - Number(b.epoch));
  const pendingIds = {};
  rows_('Requests').filter(r => r.empId === empId && r.kind === 'MISSED_PUNCHOUT' && r.status === 'PENDING').forEach(r => { pendingIds[JSON.parse(r.data || '{}').punchId] = true; });
  const missed = [], now = Date.now(); let open = null;
  // Before WORKDAY_FROM: strict IN/OUT pairing, as those months were paid.
  mine.filter(r => workDay_(r.epoch) < WORKDAY_FROM).forEach(r => { if (r.type === 'IN') { if (open) missed.push(open); open = r; } else open = null; });
  if (open && now >= nextCutoff_(Number(open.epoch))) missed.push(open);
  // Since then: one shift per work day — only a day with no OUT after its last IN (and not a stray retry tap) is missing one.
  const groups = workDayGroups_(mine.filter(r => workDay_(r.epoch) >= WORKDAY_FROM));
  Object.keys(groups).sort().forEach(wd => { const c = dayCheck_(wd, groups[wd], now); if (c.missingOut) missed.push(c.missingOut); });
  const unresolved = missed.filter(m => !pendingIds[m.punchId]);
  if (!unresolved.length) return null;
  const next = unresolved[0];
  return { punchId: next.punchId, time: next.time, store: next.store, count: unresolved.length };
}
function lastPunch_(empId) {
  const mine = rows_('Punches').filter(r => r.empId === empId).sort((a, b) => Number(a.epoch) - Number(b.epoch));
  return mine[mine.length - 1] || null;
}

/* ---------- work days, open issues and login reminders ---------- */
function workDay_(ep) { return Utilities.formatDate(new Date(Number(ep) - 4 * 3600000), TZ, 'yyyy-MM-dd'); }
function workDayEnd_(wd) { return new Date(addDays_(wd, 1) + 'T04:00:00+05:30').getTime(); }
function workDayGroups_(sorted) { const g = {}; sorted.forEach(r => { const wd = workDay_(r.epoch); (g[wd] = g[wd] || []).push(r); }); return g; }
// One work day's punches (sorted, not rejected) → what is still open about it. Mirrors dayShift_ in admin.html / me.html.
function dayCheck_(wd, ps, now) {
  const r = { missingOut: null, onShift: null, outNoIn: [], stray: [] };
  const i0 = ps.findIndex(p => p.type === 'IN');
  ps.slice(0, i0 < 0 ? ps.length : i0).forEach(p => {
    if (i0 >= 0 && Number(ps[i0].epoch) - Number(p.epoch) <= STRAY_MIN * 60000) r.stray.push(p); else r.outNoIn.push(p);
  });
  if (i0 < 0) return r;
  let j = -1; for (let k = ps.length - 1; k > i0; k--) if (ps[k].type === 'OUT') { j = k; break; }
  const over = now >= workDayEnd_(wd);
  if (j < 0) { if (over) r.missingOut = ps[i0]; else r.onShift = ps[i0]; ps.slice(i0 + 1).forEach(p => r.stray.push(p)); return r; }
  const tail = ps.slice(j + 1);   // INs after the day's last OUT
  if (tail.length) {
    if (!over) r.onShift = Number(tail[0].epoch) - Number(ps[j].epoch) <= STRAY_MIN * 60000 ? ps[i0] : tail[0];
    else if (Number(tail[0].epoch) - Number(ps[j].epoch) <= STRAY_MIN * 60000) tail.forEach(p => r.stray.push(p));
    else { r.missingOut = tail[0]; tail.slice(1).forEach(p => r.stray.push(p)); }
  }
  return r;
}
// Punches the system itself set aside (a correction replaced them, or a duplicate clean-up) — not HR turning them down.
function systemNote_(n) { return /Superseded by|Replaced by|Duplicate of a punch|Retry flip/.test(String(n || '')); }
function whyRejected_(r) {
  const n = String(r.reviewNote || '');
  if (/Superseded by/.test(n)) return 'Replaced by your approved correction';
  if (/Replaced by/.test(n)) return 'Replaced by HR\'s attendance entry for this shift';
  if (/Duplicate of a punch|Retry flip/.test(n)) return 'Removed — it was a duplicate tap';
  return 'Not accepted by HR' + (n ? ': ' + n.slice(0, 160) : r.reason ? ' (' + String(r.reason).slice(0, 120) + ')' : '');
}
const REQ_LABEL_ = { CORRECTION: 'attendance correction', MISSED_PUNCHOUT: 'missed punch-out', FACE_RESET: 'face photo reset', PROFILE: 'details change', PETTY_CASH: 'petty cash', PAY_QUERY: 'pay query' };
const PAY_TOPICS_ = { DAYS: 'days or hours', DEDUCTION: 'a deduction', RATE: 'pay rate', OTHER: 'something else' };
const monthName_ = m => Utilities.formatDate(new Date(m + '-15T12:00:00+05:30'), TZ, 'MMMM yyyy');
// What a staff member should know about at login: tries that did not save, punches waiting on (or turned down by) HR,
// days with a missing IN/OUT, and requests. Shown on the punch page and in My BWC. Never blocks anything.
// Complaint talks of one person: the newest row of each, waiting ones first, then those answered in the last TALK_DAYS days.
// kind: 'new' = complaints of a shift, not talked about yet (the person can write their side, up to TALK_SAYS times), 'spoke', 'closed'.
const TALK_DAYS = 30, TALK_SAYS = 5;
function talksFor_(empId) {
  const since = addDays_(today_(), -TALK_DAYS), by = {}, rep = {};
  rows_('ComplaintTalks').filter(r => r.empId === empId && String(r.toldAt).slice(0, 10) >= since).forEach(r => { const o = by[r.talkId]; if (!o || (Number(r.round) || 0) >= (Number(o.round) || 0)) by[r.talkId] = r; });
  if (!Object.keys(by).length) return [];
  const said = {};
  rows_('TalkReplies').filter(r => r.empId === empId).forEach(r => { if (r.answer === 'SAY') (said[r.talkId] = said[r.talkId] || []).push(String(r.note).replace(/^'/, '')); else rep[r.talkId + '|' + r.round] = r; });
  return Object.keys(by).map(k => {
    const r = by[k], a = rep[k + '|' + r.round]; let items = []; try { items = JSON.parse(r.items); } catch (e) {}
    const kind = r.kind || 'spoke';
    return { talkId: r.talkId, kind, message: r.message || '', said: said[k] || [], round: Number(r.round) || (kind === 'new' ? 0 : 1), store: r.store, workDay: String(r.workDay).slice(0, 10), manager: r.manager, toldAt: r.toldAt, items, fix: r.fix, refund: Number(r.refund) || 0, answer: a ? a.answer : '', note: a ? a.note : '' };
  }).sort((a, b) => (a.answer ? 1 : 0) - (b.answer ? 1 : 0) || (a.workDay < b.workDay ? 1 : -1));
}
// p = {talkId, round, answer: YES | NO | DISAGREE, note}. One answer per round; a new talk by the manager is a new round.
// answer SAY = the person's own words before the manager has talked to them.
function talkReply_(p) {
  const emp = checkPin_(p.id, p.pin), answer = String(p.answer || ''), note = String(p.note || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 300);
  if (['YES', 'NO', 'DISAGREE', 'SAY'].indexOf(answer) < 0) throw new Error('Pick an answer');
  if (answer === 'DISAGREE' && note.length < 5) throw new Error('Write what you do not agree with, in a few words.');
  if (answer === 'SAY' && note.length < 3) throw new Error('Write your message first.');
  const lock = LockService.getScriptLock(); waitLock_(lock, 20000);
  try {
    const t = talksFor_(emp.id).filter(x => x.talkId === String(p.talkId) && x.round === Number(p.round))[0];
    if (!t) throw new Error('That talk is no longer on your list. Close My BWC and sign in again.');
    if ((answer === 'SAY') !== (t.kind === 'new') || t.kind === 'closed') throw new Error('This talk has changed. Close My BWC and sign in again.');
    if (answer === 'SAY' && t.said.indexOf(note) >= 0) return { ok: true, talks: talksFor_(emp.id) };   // a second tap adds nothing
    if (answer === 'SAY' && t.said.length >= TALK_SAYS) throw new Error('You have sent ' + TALK_SAYS + ' messages about this. Please speak to your manager.');
    if (t.answer && t.answer !== answer) throw new Error('You have already answered this one.');
    if (!t.answer) appendObj_('TalkReplies', { talkId: t.talkId, empId: emp.id, round: String(t.round), answer, note: /^[=+\-@]/.test(note) ? "'" + note : note, at: iso_(new Date()).slice(0, 16).replace('T', ' ') });
  } finally { lock.releaseLock(); }
  return { ok: true, talks: talksFor_(emp.id) };
}
function alerts_(empId) {
  const now = Date.now(), since = now - ALERT_DAYS * 864e5, out = [];
  const when = ep => Utilities.formatDate(new Date(Number(ep)), TZ, 'dd MMM, HH:mm'), wdOf = ep => workDay_(ep);
  const mine = rows_('Punches').filter(r => r.empId === empId).sort((a, b) => Number(a.epoch) - Number(b.epoch));
  const reqs = rows_('Requests').filter(r => r.empId === empId);
  // Days the employee has already sent a correction for — no need to nag about them.
  const fixing = {}; reqs.forEach(q => { if (q.kind === 'CORRECTION' && q.status !== 'REJECTED') { const d = JSON.parse(q.data || '{}'); fixing[d.date] = 1; if (d.forgotIn) fixing[d.forgotIn] = 1; } });
  // 1. Tries that did not save and were not redone (no punch saved in the 30 min after). A wrong PIN or the
  //    "your IN is already saved" refusal is not a lost punch.
  const tries = rows_('PunchAttempts').filter(a => a.empId === empId && (a.outcome === 'NOT_SAVED' || a.outcome === 'NO_ANSWER') && Number(a.at) >= since &&
      !/PIN|not found or not active|already saved/.test(String(a.error)) &&
      !mine.some(r => Number(r.epoch) >= Number(a.at) - 3 * 60000 && Number(r.epoch) <= Number(a.at) + STRAY_MIN * 60000))
    .sort((a, b) => Number(a.at) - Number(b.at));
  let lastAt = -Infinity;
  tries.forEach(a => {
    if (Number(a.at) - lastAt <= STRAY_MIN * 60000) return;   // retries a few minutes apart are one lost punch
    lastAt = Number(a.at);
    const err = String(a.error || '').replace(/^LOCK_BUSY:\s*/, '').split(' · ')[0].slice(0, 110);
    out.push({ level: 'bad', kind: 'NOT_SAVED', date: wdOf(a.at), text: 'Your punch on ' + when(a.at) + ' was NOT saved' + (err ? ' (' + err + ')' : '') + '. If you were working then, report the time.' });
  });
  // 2. Saved, waiting for HR. Called out harder once it has waited more than REVIEW_OVERDUE_H.
  const fl = mine.filter(r => r.status === 'FLAGGED' && Number(r.epoch) >= now - 45 * 864e5);
  if (fl.length) {
    const age = (now - Number(fl[0].epoch)) / 3600000, late = age > REVIEW_OVERDUE_H;
    out.push({ level: late ? 'bad' : 'wait', kind: 'WAITING', date: wdOf(fl[0].epoch), overdue: late,
      text: (fl.length > 1 ? fl.length + ' punches are' : 'Your ' + fl[0].type + ' on ' + when(fl[0].epoch) + ' is') + ' saved but waiting for HR approval' +
        (fl.length > 1 ? ' (oldest: ' + fl[0].type + ' ' + when(fl[0].epoch) + ')' : '') + ' — not counted in your hours yet.' +
        (late ? ' Waiting more than ' + Math.floor(age / 24) + ' days — please remind your manager or Sarah.' : '') });
  }
  // 3. Turned down by HR in the last 7 days.
  mine.filter(r => r.status === 'REJECTED' && !systemNote_(r.reviewNote) && Date.parse(r.reviewedAt) >= now - 7 * 864e5 && !fixing[workDay_(r.epoch)]).forEach(r => {
    out.push({ level: 'bad', kind: 'REJECTED', date: wdOf(r.epoch), text: 'HR did not accept your ' + r.type + ' on ' + when(r.epoch) + (r.reviewNote ? ': “' + String(r.reviewNote).slice(0, 120) + '”' : '') + '. If you were working, report the correct time.' });
  });
  // 4. Missing OUT (same rule as the punch page's "missed punch-out" card).
  const mp = missedPunch_(empId);
  if (mp) out.push({ level: 'bad', kind: 'MISSING_OUT', date: wdOf(Date.parse(mp.time)), text: 'Your IN on ' + when(Date.parse(mp.time)) + ' has no punch OUT' + (mp.count > 1 ? ' (and ' + (mp.count - 1) + ' more)' : '') + ' — report the time you left.' });
  // 5. OUT without IN on a recent work day, unless a correction for that day is already in.
  const recent = mine.filter(r => r.status !== 'REJECTED' && Number(r.epoch) >= since && workDay_(r.epoch) >= WORKDAY_FROM), groups = workDayGroups_(recent);
  Object.keys(groups).sort().forEach(wd => dayCheck_(wd, groups[wd], now).outNoIn.forEach(p => {
    if (fixing[wd] || fixing[p.punchId]) return;
    out.push({ level: 'bad', kind: 'OUT_NO_IN', date: wd, text: 'Your OUT on ' + when(p.epoch) + ' has no punch IN — report the time you started.' });
  }));
  // 6. Requests: still waiting, or turned down in the last 7 days.
  const pend = reqs.filter(q => q.status === 'PENDING');
  if (pend.length) out.push({ level: 'info', kind: 'REQ_PENDING', text: pend.length + ' request' + (pend.length > 1 ? 's are' : ' is') + ' waiting for your manager (' + pend.map(q => REQ_LABEL_[q.kind] || q.kind.toLowerCase()).filter((x, i, a) => a.indexOf(x) === i).join(', ') + ').' });
  reqs.filter(q => q.kind === 'PAY_QUERY' && q.status !== 'PENDING' && Date.parse(q.decidedAt) >= now - 7 * 864e5).forEach(q => {
    const d = JSON.parse(q.data || '{}');
    out.push({ level: 'info', kind: 'PAY_ANSWER', month: d.month, text: 'HR answered your pay query for ' + monthName_(d.month) + (q.decisionNote ? ': “' + String(q.decisionNote).slice(0, 160) + '”' : '.') });
  });
  // 7. A draft payslip waiting to be checked (until its check-by date).
  const rel = released_(), today = today_();
  rows_('DraftShares').filter(sh => !rel[sh.month] && String(sh.checkBy) >= today).forEach(sh => {
    if (!rows_('PayDrafts').some(r => r.month === sh.month && r.empId === empId)) return;
    const asked = reqs.some(q => q.kind === 'PAY_QUERY' && JSON.parse(q.data || '{}').month === sh.month && String(q.createdAt) >= String(sh.sharedAt));
    if (asked) return;
    out.push({ level: 'wait', kind: 'DRAFT', month: sh.month, text: 'Your ' + monthName_(sh.month) + ' draft payslip is ready — check it by ' +
      Utilities.formatDate(new Date(sh.checkBy + 'T12:00:00+05:30'), TZ, 'dd MMM') + ' and tell HR if anything is wrong.' });
  });
  reqs.filter(q => q.kind !== 'PAY_QUERY' && q.status === 'REJECTED' && Date.parse(q.decidedAt) >= now - 7 * 864e5).forEach(q => {
    const d = JSON.parse(q.data || '{}');
    out.push({ level: 'bad', kind: 'REQ_REJECTED', date: d.date || '', text: 'Your ' + (REQ_LABEL_[q.kind] || q.kind.toLowerCase()) + ' request' + (d.date ? ' for ' + Utilities.formatDate(new Date(d.date + 'T12:00:00+05:30'), TZ, 'dd MMM') : '') + ' was turned down' + (q.decisionNote ? ': “' + String(q.decisionNote).slice(0, 120) + '”' : '') + '.' });
  });
  // 8. A complaint talk to confirm. Never allowed to stop a sign-in or a punch.
  try {
    const all = talksFor_(empId), tk = all.filter(t => t.kind === 'spoke' && !t.answer), fresh = all.filter(t => t.kind === 'new' && !t.said.length && String(t.toldAt).slice(0, 10) >= addDays_(today_(), -3));
    if (tk.length) out.push({ level: 'wait', kind: 'TALK', text: 'Did your manager talk to you about the customer complaints of ' + tk.slice(0, 2).map(t => Utilities.formatDate(new Date(t.workDay + 'T12:00:00+05:30'), TZ, 'dd MMM')).join(' and ') + (tk.length > 2 ? ' and ' + (tk.length - 2) + ' more' : '') + '? Please answer in My BWC.' });
    if (fresh.length) out.push({ level: 'info', kind: 'TALK_NEW', text: 'There ' + (fresh.length === 1 ? 'is a day' : 'are ' + fresh.length + ' days') + ' with customer complaints from your shift. See them in My BWC.' });
  } catch (e) { console.warn('complaint talks: ' + e.message); }
  const rank = { bad: 0, wait: 1, info: 2 };
  return out.sort((a, b) => rank[a.level] - rank[b.level] || String(a.date || '').localeCompare(String(b.date || ''))).slice(0, 10);
}

// Admin: everything the system knows about one employee's work day — every punch whatever its status (and who changed
// it), every punch try and how it ended, face-check failures, requests and audit entries. Answers "I punched but it
// isn't there" without opening the sheets.
function tracePunches_(p) {
  auth_(p, true);
  const empId = normId_(p.empId), wd = String(p.date || '');
  if (!/^WAFF-\d{3,}$/.test(empId)) throw new Error('Enter a WAFF number');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(wd)) throw new Error('Pick a date');
  const from = new Date(wd + 'T04:00:00+05:30').getTime() - 6 * 3600000, to = workDayEnd_(wd) + 2 * 3600000;
  const inWin = ep => ep >= from && ep < to;
  const emp = rows_('Employees').find(e => e.id === empId);
  const punches = rows_('Punches').filter(r => r.empId === empId && inWin(Number(r.epoch))).sort((a, b) => Number(a.epoch) - Number(b.epoch))
    .map(r => ({ punchId: r.punchId, type: r.type, time: r.time, epoch: Number(r.epoch), store: r.store, distanceM: r.distanceM, accuracyM: r.accuracyM, status: r.status, reason: r.reason,
      liveness: r.liveness, selfieId: r.selfieId, device: r.device, reviewedBy: r.reviewedBy, reviewedAt: r.reviewedAt, reviewNote: r.reviewNote, workDay: workDay_(r.epoch) }));
  const ids = punches.map(r => r.punchId);
  const attempts = rows_('PunchAttempts').filter(a => a.empId === empId && inWin(Number(a.at))).sort((a, b) => Number(a.at) - Number(b.at))
    .map(a => ({ at: Number(a.at), time: iso_(new Date(Number(a.at))), outcome: a.outcome, type: a.type, punchId: a.punchId, status: a.status, error: a.error, ua: a.ua }));
  const face = rows_('FaceCheckFailures').filter(f => f.empId === empId && inWin(Date.parse(f.ts)))
    .map(f => ({ ts: f.ts, kind: f.kind, message: f.message, store: f.store, cameraLabel: f.cameraLabel }));
  const requests = rows_('Requests').filter(q => q.empId === empId).map(q => Object.assign({}, q, { d: JSON.parse(q.data || '{}') }))
    .filter(q => q.d.date === wd || q.d.date === addDays_(wd, 1) || ids.indexOf(q.d.punchId) >= 0 || ids.indexOf(q.d.forgotIn) >= 0 || inWin(Date.parse(q.createdAt)))
    .map(q => ({ requestId: q.requestId, kind: q.kind, status: q.status, createdAt: q.createdAt, decidedBy: q.decidedBy, decidedAt: q.decidedAt, decisionNote: q.decisionNote,
      date: q.d.date || '', inT: q.d.inT || '', outT: q.d.outT || '', reason: q.d.reason || '' }));
  const reqIds = requests.map(q => q.requestId);
  const audit = rows_('Audit').filter(a => Date.parse(a.time) >= from && Date.parse(a.time) < from + 60 * 864e5 &&
      (String(a.detail).indexOf(empId) >= 0 || ids.concat(reqIds).some(id => String(a.detail).indexOf(id) >= 0)))
    .map(a => ({ time: a.time, user: a.user, action: a.action, detail: String(a.detail).slice(0, 400) }));
  return { ok: true, empId, name: emp ? emp.name : '', date: wd, from: iso_(new Date(from)), to: iso_(new Date(to)),
    logSince: (rows_('PunchAttempts')[0] || {}).ts || '', punches, attempts, face, requests, audit };
}

function saveSelfie_(dataUrl, emp, type, when) {
  const bytes = Utilities.base64Decode(dataUrl.split(',')[1]);   // (decoded twice — small cost, keeps the function self-contained)
  if (bytes.length > 400 * 1024) throw new Error('Selfie too large');
  const month = Utilities.formatDate(when, TZ, 'yyyy-MM');
  const root = folder_(DriveApp.getRootFolder(), SELFIE_ROOT);
  const f = folder_(root, month);
  const name = emp.id + '_' + Utilities.formatDate(when, TZ, 'yyyyMMdd_HHmmss') + '_' + type + '.jpg';
  return f.createFile(Utilities.newBlob(bytes, 'image/jpeg', name)).getId();
}
// Looking a folder up by name every call (getFoldersByName) is itself a few hundred ms of Drive latency,
// on top of the file write — and we do it twice per punch (root selfie folder, then the month subfolder).
// Cache the resolved folder id so repeat calls skip straight to getFolderById; folders don't move, so a
// stale cache entry just means one extra lookup the next time it's asked for, not a wrong answer.
function folder_(parent, name) {
  const cache = CacheService.getScriptCache();
  const key = 'fid_' + parent.getId() + '_' + name;
  const cached = cache.get(key);
  if (cached) { try { return DriveApp.getFolderById(cached); } catch (e) { /* folder moved/deleted — resolve fresh below */ } }
  const it = parent.getFoldersByName(name);
  const f = it.hasNext() ? it.next() : parent.createFolder(name);
  cache.put(key, f.getId(), 21600);   // 6h, the CacheService max
  return f;
}

/* ============================== LIVENESS (random gestures) ============================== */
// The server picks 2 random gestures in a random order and remembers them for 10 minutes. The phone must perform them on the
// live camera (face-landmark detection in the browser) and send back what it saw. A printed photo, a photo of a screen or an
// uploaded picture cannot blink / smile / turn on demand in the requested order, and each challenge can be used only once.
// Staff punches ask for ONE easy gesture (turn your head to either side): smile and open-mouth were
// missed for many people, and two steps doubled the chance of failing. Store captures keep 2 random gestures.
function issueChallenge_(empId, purpose) {
  const pool = GESTURES.slice(); const steps = [];
  if (purpose === 'punch') steps.push('TURN_HEAD');
  else while (steps.length < 2) steps.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
  const nonce = Utilities.getUuid();
  CacheService.getScriptCache().put('ch_' + nonce, JSON.stringify({ empId, purpose, steps, t: Date.now() }), CHALLENGE_SECONDS);
  return { nonce, steps };
}
function consumeChallenge_(nonce, empId, purpose) {
  const cache = CacheService.getScriptCache(); const raw = nonce && cache.get('ch_' + nonce);
  if (!raw) throw new Error('Liveness check expired — please start again');
  cache.remove('ch_' + nonce);                                  // one use only
  const ch = JSON.parse(raw);
  if (ch.empId !== empId || ch.purpose !== purpose) throw new Error('Liveness check does not match this login — start again');
  return ch;
}
function judgeLiveness_(l, ch) {
  l = l || {};
  const done = (l.steps || []).filter(s => s && s.passed).map(s => s.gesture);
  const summary = JSON.stringify({ method: l.method || 'none', asked: ch.steps, done, faces: l.maxFaces, cam: String(l.cameraLabel || '').slice(0, 60), ms: l.durationMs }).slice(0, 500);
  if (VIRTUAL_CAM.test(String(l.cameraLabel || ''))) return { ok: false, hardBlock: true, reason: 'Virtual camera software is not allowed', summary };
  // 'fallback' = the employee could not pass the live check after 2 tries (or the face model would not load) and
  // punched with a time + GPS-stamped photo instead. Recorded and FLAGGED for HR, never refused.
  if (l.method === 'fallback') return { ok: false, reason: 'Photo punch — live face check not passed (' + String(l.error || 'gesture not detected').slice(0, 80) + ')', summary };
  if (l.method !== 'facemesh') return { ok: false, reason: 'Face check could not run on this phone (model did not load)', summary };
  if (Number(l.maxFaces) > 1) return { ok: false, reason: 'More than one face in view', summary };
  if (done.join() !== ch.steps.join()) return { ok: false, reason: 'Liveness gestures not completed', summary };
  return { ok: true, reason: '', summary };
}
// Stored face data is either one descriptor (older rows, manager/admin enrollment) or a list of them.
function faceTemplates_(raw) {
  let t; try { t = JSON.parse(raw); } catch (e) { return []; }
  if (!Array.isArray(t) || !t.length) return [];
  if (typeof t[0] === 'number') t = [t];
  return t.filter(d => Array.isArray(d) && d.length === FACE_DESC_LEN && d.every(x => typeof x === 'number' && isFinite(x)));
}
function roundDesc_(d) { return d.map(x => Math.round(x * 1e5) / 1e5); }   // keeps 5 references well inside a sheet cell
// Adds a reference face: the original enrollment (index 0) always stays, the oldest learned one drops off past the cap.
// Re-reads the row, since references may have been reset or re-enrolled meanwhile. Returns true if it was added.
function learnFace_(empId, desc) {
  const emps = rows_('Employees'); const ei = emps.findIndex(r => r.id === empId);
  const cur = ei >= 0 ? faceTemplates_(emps[ei].faceDescriptor) : [];
  if (!cur.length || Math.min.apply(null, cur.map(t => euclid_(t, desc))) < FACE_LEARN_MIN) return false;
  const next = [cur[0]].concat(cur.slice(1).concat([roundDesc_(desc)]).slice(-(FACE_MAX_TEMPLATES - 1)));
  updateObj_('Employees', ei, { faceDescriptor: JSON.stringify(next) });
  return true;
}
// The punches an approved request replaces.
//  CORRECTION (worked inT–outT on date): the machine punches (ACCEPTED / FLAGGED) from 30 min before the start to
//    30 min after the end — e.g. a lost morning IN whose evening OUT was saved as IN, or an IN + a retry "OUT".
//  MISSED_PUNCHOUT only adds the OUT; it replaces nothing (from > to).
// `long`: the shift works out over CORRECTION_MAX_H — almost always a typo (an OUT before the IN wraps to the next
// day), so approval refuses it rather than touching the next day's punches.
const CORRECTION_MAX_H = 20;
const SUPERSEDABLE_ = ['ACCEPTED', 'FLAGGED'];   // never undo what HR already decided (APPROVED / MANUAL)
function correctionWindow_(q) {
  const d = JSON.parse(q.data || '{}'), M = 30 * 60000;
  const inEp = q.kind === 'CORRECTION' ? new Date(d.date + 'T' + d.inT + ':00+05:30').getTime() : new Date(d.inTime).getTime();
  let outEp = new Date(d.date + 'T' + d.outT + ':00+05:30').getTime();
  if (outEp <= inEp) outEp += 864e5;   // finished after midnight
  const long = outEp - inEp > CORRECTION_MAX_H * 3600000;
  if (q.kind === 'CORRECTION') return { inEp, outEp, long, from: inEp - M, to: outEp + M, keep: [] };
  return { inEp, outEp, long, from: Infinity, to: -Infinity, keep: [String(d.punchId || '')] };
}
// Marks an employee's non-rejected punches in [fromEp, toEp] as REJECTED, noting why and their old status so
// HR can see (and undo by approving) them. Returns the punchIds changed. Caller holds the script lock.
function supersedePunches_(empId, fromEp, toEp, keepIds, note, user) {
  const all = rows_('Punches'), hit = [];
  all.forEach((r, i) => { const ep = Number(r.epoch); if (r.empId === empId && SUPERSEDABLE_.indexOf(r.status) >= 0 && keepIds.indexOf(r.punchId) < 0 && ep >= fromEp && ep <= toEp) hit.push(i); });
  const when = iso_(new Date());
  hit.forEach(i => updateObj_('Punches', i, { status: 'REJECTED', reviewedBy: user, reviewedAt: when,
    reviewNote: (all[i].reviewNote ? all[i].reviewNote + '; ' : '') + note + ' (was ' + all[i].status + ' ' + all[i].type + ')' }));
  if (hit.length) audit_(user, 'supersedePunches', empId + ' ' + hit.map(i => all[i].punchId + ' ' + all[i].type + ' ' + all[i].time).join(', ') + ' — ' + note);
  return hit.map(i => all[i].punchId);
}
function bytesHash_(bytes) {
  return 'x' + Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes).map(b => ('0' + (b & 255).toString(16)).slice(-2)).join('').slice(0, 40);
}

/* ============================== MANAGER: ONE-TIME STORE CAPTURE ============================== */
function requireManager_(p) {
  const emp = checkPin_(p.id, p.pin);
  if (emp.roaming !== 'Yes') throw new Error('Only managers can capture store locations');
  return emp;
}
function managerStatus_(p) {
  const emp = requireManager_(p);
  const stores = rows_('Stores').filter(s => truthy_(s.active)).map(s => ({ code: s.code, name: s.name, locked: s.locked === 'Yes',
    capturedBy: s.capturedBy, capturedAt: s.capturedAt, hasCoords: s.lat !== '' && s.lng !== '' }));
  const planStores = mgrStores_(emp);
  const pettyCash = rows_('Requests').filter(r => r.empId === emp.id && r.kind === 'PETTY_CASH').slice(-30).reverse()
    .map(r => Object.assign({ requestId: r.requestId, status: r.status, createdAt: r.createdAt, decisionNote: r.decisionNote }, JSON.parse(r.data || '{}')));
  return { ok: true, id: emp.id, name: emp.name, stores, challenge: issueChallenge_(emp.id, 'store'), maxAccM: config_().maxCaptureAccM,
    planStores: stores.filter(s => planStores.indexOf(s.code) >= 0).map(s => ({ code: s.code, name: s.name })), pettyCash };
}
function storeCapture_(p) {
  const emp = requireManager_(p);
  const ch = consumeChallenge_(p.nonce, emp.id, 'store');
  const cfg = config_();
  const all = rows_('Stores'); const i = all.findIndex(s => s.code === p.store);
  if (i < 0 || !truthy_(all[i].active)) throw new Error('Store not found');
  const s = all[i];
  if (s.locked === 'Yes') throw new Error(s.name + ' was already captured by ' + s.capturedBy + ' on ' + String(s.capturedAt).slice(0, 10) + '. Ask the admin to unlock it.');
  const lat = num_(p.lat), lng = num_(p.lng), acc = num_(p.acc);
  if (lat === null || lng === null || lat < 8 || lat > 37 || lng < 68 || lng > 98) throw new Error('No valid GPS location');
  if (acc === null || acc > Number(cfg.maxCaptureAccM)) throw new Error('GPS accuracy is ±' + Math.round(acc) + ' m — wait for ±' + cfg.maxCaptureAccM + ' m or better');
  const live = judgeLiveness_(p.liveness, ch);
  if (!live.ok && !/unavailable/.test(live.reason)) throw new Error(live.reason + ' — please try again');
  const imgs = { selfie: p.selfie, outside: p.outside, inside: p.inside };
  const bytes = {}, hashes = {};
  Object.keys(imgs).forEach(k => {
    if (!imgs[k] || String(imgs[k]).indexOf('data:image/jpeg;base64,') !== 0) throw new Error('Missing ' + k + ' photo');
    bytes[k] = Utilities.base64Decode(imgs[k].split(',')[1]);
    if (bytes[k].length > 600 * 1024) throw new Error(k + ' photo too large');
    hashes[k] = bytesHash_(bytes[k]);
  });
  if (new Set(Object.values(hashes)).size < 3) throw new Error('The photos must all be different');
  const used = rows_('StoreCaptures').map(r => String(r.hashes)).join('|');
  Object.keys(hashes).forEach(k => { if (used.indexOf(hashes[k]) >= 0) throw new Error('The ' + k + ' photo was already used before — take a new one'); });
  const c = p.checks || {};
  if (c.outsideStill === true || c.insideStill === true) throw new Error('Camera feed looked frozen — hold the phone and capture again');
  if (Number(c.similarity) > 0.97) throw new Error('Outside and inside photos look the same — take them at the right spots');
  const when = new Date(); const folder = folder_(folder_(DriveApp.getRootFolder(), CAPTURE_ROOT), s.code);
  const stamp = Utilities.formatDate(when, TZ, 'yyyyMMdd_HHmmss');
  const ids = {};
  Object.keys(bytes).forEach(k => { ids[k] = folder.createFile(Utilities.newBlob(bytes[k], 'image/jpeg', s.code + '_' + stamp + '_' + k + '.jpg')).getId(); });
  const status = live.ok ? 'VERIFIED' : 'NEEDS REVIEW (' + live.reason + ')';
  updateObj_('Stores', i, { lat, lng, capturedBy: emp.id + ' ' + emp.name, capturedAt: iso_(when), outsideId: ids.outside, insideId: ids.inside, locked: 'Yes', updatedAt: iso_(when), updatedBy: emp.id });
  appendObj_('StoreCaptures', { captureId: 'C' + Date.now().toString(36).toUpperCase(), store: s.code, empId: emp.id, name: emp.name, time: iso_(when), lat, lng, accuracyM: Math.round(acc),
    selfieId: ids.selfie, outsideId: ids.outside, insideId: ids.inside, hashes: JSON.stringify(hashes), checks: JSON.stringify(c).slice(0, 400) + ' ' + live.summary, status });
  audit_(emp.id, 'storeCapture', s.code + ' ' + lat + ',' + lng + ' ±' + Math.round(acc) + 'm ' + status);
  return { ok: true, store: s.name, lat, lng, accuracyM: Math.round(acc), status };
}
function unlockStore_(p) {
  const who = auth_(p, true);
  const all = rows_('Stores'); const i = all.findIndex(s => s.code === p.code);
  if (i < 0) throw new Error('Store not found');
  updateObj_('Stores', i, { locked: 'No', updatedAt: iso_(new Date()), updatedBy: who.user });
  audit_(who.user, 'unlockStore', p.code);
  return { ok: true };
}

/* ============================== ADMIN AUTH ============================== */
function login_(p) {
  const u = rows_('Users').filter(r => r.user === String(p.user || '').trim().toLowerCase() && truthy_(r.active))[0];
  const cache = CacheService.getScriptCache();
  const key = 'afail_' + String(p.user || '').toLowerCase();
  const fails = Number(cache.get(key) || 0);
  if (fails >= 8) throw new Error('Too many attempts. Wait 15 minutes.');
  if (!u || hash_(String(p.password || ''), u.pwSalt) !== u.pwHash) {
    cache.put(key, String(fails + 1), 900);
    throw new Error('Wrong user name or password');
  }
  cache.remove(key);
  const token = Utilities.getUuid() + Utilities.getUuid();
  cache.put('tok_' + token, JSON.stringify({ user: u.user, role: u.role }), SESSION_SECONDS);
  audit_(u.user, 'login', '');
  return { ok: true, token, user: u.user, role: u.role };
}
function logout_(p) { CacheService.getScriptCache().remove('tok_' + p.token); return { ok: true }; }
// need: undefined (any logged-in user), true (admin or hr — hr is admin-level everywhere except the reverse),
// 'hr' (hr only — the handful of things reserved for Sarah: adding employees, PINs, approving missed punch-outs)
function auth_(p, need) {
  const s = CacheService.getScriptCache().get('tok_' + (p.token || ''));
  if (!s) throw new Error('SESSION_EXPIRED');
  const who = JSON.parse(s);
  if (need === 'hr' && who.role !== 'hr') throw new Error('Only Sarah (HR admin) can do this');
  if (need === true && who.role !== 'admin' && who.role !== 'hr') throw new Error('Only an admin can do this');
  return who;
}

/* ============================== ADMIN DATA ============================== */
function bootstrap_(p) {
  const who = auth_(p, true);
  const month = /^\d{4}-\d{2}$/.test(p.month || '') ? p.month : periodOf_(today_());
  const y = Number(month.slice(0, 4)), m = Number(month.slice(5, 7));
  const pb = periodBounds_(month);
  // widen by a day on each side so an overnight shift that straddles the period boundary is still caught
  const start = pb.start - 24 * 3600000, end = pb.end + 24 * 3600000;
  const real = r => !isTest_(r.empId);   // test accounts (WAFF-9xx) never reach payroll, dashboards or exports
  const emps = rows_('Employees').filter(e => !isTest_(e.id)).map(e => { const o = Object.assign({}, e); o.hasPin = !!e.pinHash; delete o.pinHash; delete o.pinSalt; o.faceDescriptor = o.faceDescriptor ? 'Yes' : ''; return o; });
  const allPunches = rows_('Punches').filter(real), punches = allPunches.filter(r => Number(r.epoch) >= start && Number(r.epoch) < end);
  const v9All = rows_('V9Ref').filter(real);
  const months = [...new Set(v9All.map(r => r.month).concat(allPunches.map(r => periodOf_(String(r.time).slice(0, 10)))))].filter(x => /^\d{4}-\d{2}$/.test(x)).sort();
  const monthLabel = Utilities.formatDate(new Date(y, m - 1, 15), TZ, 'MMMM yyyy');
  return {
    ok: true, user: who.user, role: who.role, month, monthLabel, periodStart: pb.startDate, periodEnd: pb.endDate, calDays: payrollCalDays_(month), now: iso_(new Date()),
    config: config_(), stores: rows_('Stores'), employees: emps, punches,
    deductions: rows_('Deductions').filter(r => r.month === month && real(r)),
    additions: rows_('Additions').filter(r => r.month === month && real(r)),
    weekOff: rows_('WeekOff').filter(r => r.month === month && real(r)),
    importedShifts: rows_('ImportedShifts').filter(r => r.month === month && real(r)),
    payHistory: rows_('PayHistory').filter(real),
    draft: rows_('DraftShares').filter(r => r.month === month)[0] || null,
    draftNets: rows_('PayDrafts').filter(r => r.month === month).map(r => [r.empId, Number(r.net)]),
    v9Ref: v9All.filter(r => r.month === month),
    requests: rows_('Requests').filter(r => r.status === 'PENDING' || String(r.decidedAt) >= iso_(new Date(Date.now() - 45 * 864e5))).map(r => Object.assign(r, { test: isTest_(r.empId) })),
    history: { months, clk: clockByMonth_(), v9: v9All.map(r => ({ empId: r.empId, month: r.month, net: r.net, base: r.base, ot: r.ot, ded: r.ded, add: r.add, days: r.days, hrs: r.hrs, branch: r.branch, status: r.status })) },
    shifts: rows_('Shifts').filter(r => periodOf_(r.date) === month && real(r)),
    releases: rows_('Releases'),
    captures: rows_('StoreCaptures').map(c => ({ captureId: c.captureId, store: c.store, empId: c.empId, name: c.name, time: c.time, accuracyM: c.accuracyM, selfieId: c.selfieId, outsideId: c.outsideId, insideId: c.insideId, status: c.status })),
    users: (who.role === 'admin' || who.role === 'hr') ? rows_('Users').map(u => ({ user: u.user, role: u.role, active: u.active })) : []
  };
}

// Clocked hours per person per imported month (from the attendance rows), for month-on-month trends
function clockByMonth_() {
  const m = {}; rows_('ImportedShifts').forEach(r => { if (!r.empId || isTest_(r.empId)) return; const k = r.month + '|' + r.empId; m[k] = (m[k] || 0) + (Number(r.hours) || 0); });
  return Object.keys(m).map(k => { const [month, empId] = k.split('|'); return [month, empId, Math.round(m[k] * 100) / 100]; });
}

function saveEmployee_(p) {
  const who = auth_(p, true);
  const e = p.employee || {};
  const id = String(e.id || '').trim().toUpperCase();
  if (!/^WAFF-\d{3,}$/.test(id)) throw new Error('WAFF ID must look like WAFF-063');
  const fields = { name: String(e.name || '').trim(), branch: e.branch, payType: e.payType === 'FIXED' ? 'FIXED' : 'HOURLY',
    plan: Number(e.plan) || 0, duty: Number(e.duty) || 9, status: e.status === 'Active' ? 'Active' : 'Inactive',
    woEligible: e.woEligible === 'No' ? 'No' : 'Yes', roaming: e.roaming === 'Yes' ? 'Yes' : 'No',
    woDays: e.woDays === '' || e.woDays == null ? 4 : Number(e.woDays), dailyRate: Number(e.dailyRate) || 0 };
  if (e.mgrStores !== undefined) {   // stores this manager may plan shifts for
    const codes = rows_('Stores').map(s => s.code);
    fields.mgrStores = String(Array.isArray(e.mgrStores) ? e.mgrStores.join(',') : e.mgrStores || '').split(',').map(x => x.trim().toUpperCase()).filter((x, i, a) => x && codes.indexOf(x) >= 0 && a.indexOf(x) === i).join(',');
  }
  if (e.doj !== undefined) { const doj = String(e.doj || '').trim(); if (doj && !/^\d{4}-\d{2}-\d{2}$/.test(doj)) throw new Error('Date of joining must be YYYY-MM-DD'); fields.doj = doj; }
  if (!fields.name) throw new Error('Name is required');
  const sh = sheet_('Employees'); const all = rows_('Employees'); const i = all.findIndex(r => r.id === id);
  // A pay change on an existing employee needs the date it takes effect; payroll applies each set of terms from its date.
  let payRev = null;
  if (i >= 0 && PAY_FIELDS_.some(k => String(normPay_(all[i])[k]) !== String(normPay_(fields)[k]))) {
    const eff = String(e.payEffective || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(eff)) throw new Error('Pay changed — enter the date the new pay takes effect');
    payRev = { eff, note: String(e.payNote || '').slice(0, 200) };
  }
  const stamp = { updatedAt: iso_(new Date()), updatedBy: who.user };
  if (i < 0) {
    if (!p.isNew) throw new Error('Employee not found');
    if (who.role !== 'hr') throw new Error('Only Sarah (HR admin) can add a new employee');
    appendObj_('Employees', Object.assign({ id }, fields, { pinHash: '', pinSalt: '', pinSetAt: '' }, stamp));
    audit_(who.user, 'addEmployee', JSON.stringify(Object.assign({ id }, fields)));
  } else {
    if (p.isNew) throw new Error(id + ' already exists');
    const before = all[i];
    const changes = Object.keys(fields).filter(k => String(before[k]) !== String(fields[k])).map(k => k + ': ' + before[k] + ' → ' + fields[k]);
    if (payRev) {
      const hist = rows_('PayHistory').filter(r => r.empId === id);
      const add = [];
      if (!hist.length) add.push(Object.assign({ empId: id, effective: '', note: 'Pay before the first recorded revision', at: stamp.updatedAt, by: who.user }, payTerms_(before)));
      const same = hist.filter(r => String(r.effective) === payRev.eff);
      if (same.length) dropRows_('PayHistory', r => !(r.empId === id && String(r.effective) === payRev.eff));   // re-entering a date replaces it
      add.push(Object.assign({ empId: id, effective: payRev.eff, note: payRev.note, at: stamp.updatedAt, by: who.user }, payTerms_(fields)));
      appendMany_('PayHistory', add);
      Object.assign(fields, payTerms_(latestPay_(id) || fields));   // the Employees row shows the latest revision
      changes.push('effective ' + payRev.eff + (payRev.note ? ' (' + payRev.note + ')' : ''));
    }
    updateObj_('Employees', i, Object.assign({}, fields, stamp));
    audit_(who.user, 'editEmployee', id + ' ' + changes.join('; '));
  }
  return { ok: true };
}

const PAY_FIELDS_ = ['payType', 'plan', 'duty', 'woEligible', 'woDays', 'dailyRate'];
function payTerms_(r) { const o = {}; PAY_FIELDS_.forEach(k => { o[k] = r[k]; }); return o; }
// Same defaults saveEmployee_ applies, so a blank cell and its default don't count as a pay change.
function normPay_(r) {
  return { payType: r.payType === 'FIXED' ? 'FIXED' : 'HOURLY', plan: Number(r.plan) || 0, duty: Number(r.duty) || 9, woEligible: r.woEligible === 'No' ? 'No' : 'Yes',
    woDays: r.woDays === '' || r.woDays == null ? 4 : Number(r.woDays), dailyRate: Math.round((Number(r.dailyRate) || 0) * 100) / 100 };
}
function latestPay_(empId) {
  const h = rows_('PayHistory').filter(r => r.empId === empId).sort((a, b) => String(a.effective).localeCompare(String(b.effective)));
  return h.length ? h[h.length - 1] : null;
}
// Remove a wrongly entered pay revision (by empId + effective date). The Employees row falls back to the latest one left;
// when only the "before" row is left, the history is cleared and the Employees terms apply again everywhere.
function delPayRevision_(p) {
  const who = auth_(p, true);
  const id = normId_(p.empId), eff = String(p.effective || '');
  if (!eff) throw new Error('Pick a dated revision — the starting pay can only change by adding a revision');
  const lock = LockService.getScriptLock(); waitLock_(lock, 30000);
  try {
    const all = rows_('Employees'), i = all.findIndex(r => r.id === id);
    if (i < 0) throw new Error('Employee not found');
    const gone = rows_('PayHistory').filter(r => r.empId === id && String(r.effective) === eff);
    if (!gone.length) throw new Error('No revision on ' + eff);
    dropRows_('PayHistory', r => !(r.empId === id && String(r.effective) === eff));
    let left = rows_('PayHistory').filter(r => r.empId === id);
    if (left.length === 1 && !left[0].effective) { dropRows_('PayHistory', r => r.empId !== id); }
    const last = left.sort((a, b) => String(a.effective).localeCompare(String(b.effective))).pop();
    if (last) updateObj_('Employees', i, Object.assign(payTerms_(last), { updatedAt: iso_(new Date()), updatedBy: who.user }));
    audit_(who.user, 'delPayRevision', id + ' effective ' + eff + ' → now ' + (last ? JSON.stringify(payTerms_(last)) : 'unchanged'));
    return { ok: true };
  } finally { lock.releaseLock(); }
}

// Manager/admin enrolls the one reference face for a WAFF ID. The descriptor is a 128-float face-api.js
// embedding computed in the browser from a live, supervised capture (manager is physically present).
// Re-enrolling overwrites the old descriptor — use when a photo was clearly wrong or the person's look changed a lot.
function enrollFace_(p) {
  const who = auth_(p, true);
  const all = rows_('Employees'); const i = all.findIndex(r => r.id === String(p.empId || '').trim().toUpperCase());
  if (i < 0) throw new Error('Employee not found');
  const d = p.descriptor;
  if (!Array.isArray(d) || d.length !== FACE_DESC_LEN || !d.every(x => typeof x === 'number' && isFinite(x))) throw new Error('Bad face data — capture again');
  if (!p.selfie || String(p.selfie).indexOf('data:image/jpeg;base64,') !== 0) throw new Error('A selfie is required');
  const when = new Date();
  let selfieId = '';
  try {
    const bytes = Utilities.base64Decode(p.selfie.split(',')[1]);
    if (bytes.length > 400 * 1024) throw new Error('Selfie too large');
    const root = folder_(DriveApp.getRootFolder(), FACE_ENROLL_ROOT);
    selfieId = root.createFile(Utilities.newBlob(bytes, 'image/jpeg', all[i].id + '_enroll_' + Utilities.formatDate(when, TZ, 'yyyyMMdd_HHmmss') + '.jpg')).getId();
  } catch (err) { /* selfie save failing should not block enrollment */ }
  updateObj_('Employees', i, { faceDescriptor: JSON.stringify(d), faceEnrolledAt: iso_(when), faceEnrolledBy: who.user, faceSelfieId: selfieId });
  audit_(who.user, 'enrollFace', all[i].id + ' ' + all[i].name);
  return { ok: true, id: all[i].id };
}
function euclid_(a, b) {
  let s = 0; for (let k = 0; k < a.length; k++) { const d = a[k] - b[k]; s += d * d; } return Math.sqrt(s);
}
// Manual, targeted face-reference clear for one employee (repeated match failures from a camera,
// lighting, or appearance change, say). Replaces the old blanket scan (clearBadFaceEnrollments_),
// which matched on faceEnrolledBy containing "(self" — i.e. "who enrolled it" — not on any actual
// quality signal, so it flagged every normally self-enrolled employee forever and never reached
// zero. This clears exactly the one employee named, by request, every time.
function forceFaceReenroll_(p) {
  const who = auth_(p, true);
  const empId = String(p.empId || '').trim().toUpperCase();
  if (!empId) throw new Error('Employee is required');
  const emps = rows_('Employees');
  const i = emps.findIndex(e => e.id === empId);
  if (i < 0) throw new Error('Employee not found');
  const e = emps[i];
  const hadFace = !!e.faceDescriptor;
  updateObj_('Employees', i, { faceDescriptor: '', faceEnrolledAt: '', faceEnrolledBy: '', faceSelfieId: '' });
  audit_(who.user, 'forceFaceReenroll', empId + ' ' + e.name + (hadFace ? '' : ' (no face was on file)'));
  return { ok: true, id: empId, name: e.name, hadFace };
}

function resetPin_(p) {
  const who = auth_(p, 'hr');
  const all = rows_('Employees'); const i = all.findIndex(r => r.id === p.id);
  if (i < 0) throw new Error('Employee not found');
  const pin = newPin_(); const salt = Utilities.getUuid();
  updateObj_('Employees', i, { pinHash: hash_(pin, salt), pinSalt: salt, pinSetAt: iso_(new Date()) });
  CacheService.getScriptCache().remove('fail_' + p.id);
  audit_(who.user, 'resetPin', p.id);
  return { ok: true, id: p.id, name: all[i].name, pin };
}

function bulkPins_(p) {
  const who = auth_(p, 'hr');
  const all = rows_('Employees'); const out = [];
  all.forEach((e, i) => {
    if (e.status !== 'Active' || e.pinHash || isTest_(e.id)) return;
    const pin = newPin_(); const salt = Utilities.getUuid();
    updateObj_('Employees', i, { pinHash: hash_(pin, salt), pinSalt: salt, pinSetAt: iso_(new Date()) });
    out.push({ id: e.id, name: e.name, branch: e.branch, pin });
  });
  audit_(who.user, 'bulkPins', out.length + ' PINs issued');
  return { ok: true, pins: out };
}

function saveStore_(p) {
  const who = auth_(p, true);
  const s = p.store || {};
  const code = String(s.code || '').trim().toUpperCase();
  if (!/^[A-Z]{2,4}$/.test(code)) throw new Error('Store code must be 2–4 letters');
  const lat = s.lat === '' || s.lat == null ? '' : Number(s.lat), lng = s.lng === '' || s.lng == null ? '' : Number(s.lng);
  if (lat !== '' && (isNaN(lat) || lat < 8 || lat > 37)) throw new Error('Latitude looks wrong for India');
  if (lng !== '' && (isNaN(lng) || lng < 68 || lng > 98)) throw new Error('Longitude looks wrong for India');
  const fields = { name: String(s.name || code).trim(), lat, lng, radiusM: Number(s.radiusM) || 50, active: s.active === 'No' ? 'No' : 'Yes', updatedAt: iso_(new Date()), updatedBy: who.user };
  const all = rows_('Stores'); const i = all.findIndex(r => r.code === code);
  if (i < 0) appendObj_('Stores', Object.assign({ code }, fields)); else updateObj_('Stores', i, fields);
  audit_(who.user, 'saveStore', code + ' ' + JSON.stringify(fields));
  return { ok: true };
}

function reviewPunch_(p) {
  const who = auth_(p, true);
  const lock = LockService.getScriptLock(); waitLock_(lock, 20000);
  let learned = 0;
  try {
    const all = rows_('Punches'); const i = all.findIndex(r => r.punchId === p.punchId);
    if (i < 0) throw new Error('Punch not found');
    const status = p.decision === 'approve' ? 'APPROVED' : 'REJECTED';
    updateObj_('Punches', i, { status, reviewedBy: who.user, reviewedAt: iso_(new Date()), reviewNote: String(p.note || '') });
    audit_(who.user, 'reviewPunch', p.punchId + ' ' + all[i].empId + ' ' + all[i].type + ' → ' + status);
    if (status === 'APPROVED') learned = learnFromApproved_([all[i]]);
  } finally { lock.releaseLock(); }
  return { ok: true, learned };
}
// HR approved these punches after looking at the selfie: learn the faces that only narrowly missed.
function learnFromApproved_(punches) {
  const ids = {}; punches.forEach(r => { ids[r.punchId] = r.empId; });
  let n = 0;
  rows_('FaceSamples').forEach(s => {
    if (ids[s.punchId] !== s.empId) return;
    try { const d = JSON.parse(s.descriptor); if (Array.isArray(d) && d.length === FACE_DESC_LEN && learnFace_(s.empId, d)) n++; } catch (e) { /* skip a bad sample */ }
  });
  return n;
}
// Admin → Review "Approve all face-only flags": approves many FLAGGED punches at once. Each is re-checked under the
// lock (still FLAGGED), so a punch someone else just reviewed is left alone.
function approvePunches_(p) {
  const who = auth_(p, true);
  const want = {}; (Array.isArray(p.punchIds) ? p.punchIds : []).slice(0, 500).forEach(id => { want[String(id)] = true; });
  const lock = LockService.getScriptLock(); waitLock_(lock, 30000);
  try {
    const all = rows_('Punches'), when = iso_(new Date()), done = [];
    all.forEach((r, i) => {
      if (!want[r.punchId] || r.status !== 'FLAGGED') return;
      updateObj_('Punches', i, { status: 'APPROVED', reviewedBy: who.user, reviewedAt: when, reviewNote: String(p.note || 'Bulk approved: face-only flag') });
      done.push(r);
    });
    const learned = learnFromApproved_(done);
    if (done.length) audit_(who.user, 'approvePunches', done.length + ' punches: ' + done.map(r => r.punchId + ' ' + r.empId + ' ' + r.type).join(', ').slice(0, 2000));
    return { ok: true, approved: done.length, skipped: Object.keys(want).length - done.length, learned };
  } finally { lock.releaseLock(); }
}

function addManualPunch_(p) {
  const who = auth_(p, true);
  const emp = rows_('Employees').filter(r => r.id === p.empId)[0];
  if (!emp) throw new Error('Employee not found');
  const t = new Date(p.time);   // "2026-10-09T18:30:00+05:30"
  if (isNaN(t.getTime())) throw new Error('Invalid time');
  if (!p.note) throw new Error('A reason is required for a manual punch');
  const type = p.type === 'OUT' ? 'OUT' : 'IN';
  // HR kept re-adding punches the app had already saved ("punched but app missed"), which split one shift into
  // a "Missing OUT" + "OUT without IN" pair. Refuse a second punch of the same type close by.
  const dup = nearbySameType_(emp.id, type, t.getTime());
  if (dup) {
    if (p.skipIfDuplicate) return { ok: true, skipped: dup.punchId };
    throw new Error(emp.name + ' (' + emp.id + ') already has a punch ' + type + ' at ' + Utilities.formatDate(new Date(Number(dup.epoch)), TZ, 'dd MMM HH:mm') +
      (dup.status === 'FLAGGED' ? ' waiting in Review — approve that one instead.' : dup.status === 'MANUAL' ? ' (added by hand earlier).' : ' saved by the app.') + ' Not added. If its time is wrong, use Edit on that punch.');
  }
  const id = 'M' + Date.now().toString(36).toUpperCase() + Math.floor(Math.random() * 1296).toString(36).toUpperCase();   // suffix: a correction adds two in the same instant
  appendObj_('Punches', { punchId: id, empId: emp.id, name: emp.name, type, time: iso_(t), epoch: t.getTime(),
    lat: '', lng: '', accuracyM: '', store: p.store || emp.branch, distanceM: '', status: 'MANUAL', reason: 'Added by ' + who.user,
    selfieId: '', pairedIn: '', device: '', reviewedBy: who.user, reviewedAt: iso_(new Date()), reviewNote: String(p.note) });
  audit_(who.user, 'manualPunch', emp.id + ' ' + p.type + ' ' + iso_(t) + ' — ' + p.note);
  return { ok: true };
}

// A live (not rejected) punch of the same type within DUP_MANUAL_MIN of `ep`, with no opposite-type punch between
// them — i.e. one that adding another would only duplicate. Null if there is none.
const DUP_MANUAL_MIN = 60;
function nearbySameType_(empId, type, ep) {
  const mine = rows_('Punches').filter(r => r.empId === empId && r.status !== 'REJECTED').sort((a, b) => Number(a.epoch) - Number(b.epoch));
  let best = null;
  mine.forEach(r => {
    const e = Number(r.epoch);
    if (r.type !== type || Math.abs(e - ep) > DUP_MANUAL_MIN * 60000) return;
    const lo = Math.min(e, ep), hi = Math.max(e, ep);
    if (mine.some(x => x.type !== type && Number(x.epoch) > lo && Number(x.epoch) < hi)) return;
    if (!best || Math.abs(e - ep) < Math.abs(Number(best.epoch) - ep)) best = r;
  });
  return best;
}

/* ---- Missing-attendance sheet: shifts HR confirms were worked but the app never recorded ----
   Each row becomes a MANUAL IN + OUT. The sheet wins: every other non-rejected punch of that person from 30 min before
   the IN to 30 min after the OUT is set to REJECTED with "Replaced by <label>" (reversible: approve it in Review).
   Punch ids come from person + type + time, so importing the same sheet again adds nothing twice.
   p.rows: [{ empId, inT, outT, store, sheetName }] (ISO, +05:30); p.label; p.dryRun → only report what would happen. */
const SHEET_WINDOW_MIN = 30;
function importMissing_(p) {
  const who = auth_(p, true);
  if (p.force && who.role !== 'admin') throw new Error('Only admin can import into a month whose payslips are already released');
  const label = String(p.label || 'missing-attendance sheet').slice(0, 80);
  const rows = Array.isArray(p.rows) ? p.rows : [];
  if (!rows.length) throw new Error('No rows to import');
  if (rows.length > 1500) throw new Error('Too many rows — split the sheet');
  const lock = LockService.getScriptLock(); waitLock_(lock, 30000);
  try {
    const emps = {}; rows_('Employees').forEach(e => { emps[e.id] = e; });
    const stores = {}; rows_('Stores').forEach(s => { stores[s.code] = s; });
    const rel = released_(), all = rows_('Punches'), known = {}, byEmp = {};
    all.forEach((r, i) => { known[r.punchId] = r; (byEmp[r.empId] = byEmp[r.empId] || []).push(i); });
    const pid = (empId, type, ep) => 'S' + hash_(empId + '|' + type + '|' + ep, 'sheet').slice(1, 13).toUpperCase();
    const M = SHEET_WINDOW_MIN * 60000, batch = {};
    const plan = rows.map((x, k) => {
      const empId = normId_(x.empId), e = emps[empId], inEp = new Date(x.inT).getTime(), outEp = new Date(x.outT).getTime();
      const r = { k, empId, inT: x.inT, outT: x.outT };
      if (!e || isTest_(empId)) return Object.assign(r, { error: 'No employee ' + empId });
      if (isNaN(inEp) || isNaN(outEp)) return Object.assign(r, { error: 'Bad date or time' });
      if (outEp <= inEp) return Object.assign(r, { error: 'OUT is not after IN' });
      if (outEp - inEp > CORRECTION_MAX_H * 3600000) return Object.assign(r, { error: 'Longer than ' + CORRECTION_MAX_H + ' h' });
      const month = periodOf_(Utilities.formatDate(new Date(inEp), TZ, 'yyyy-MM-dd'));
      if (rel[month] && !p.force) return Object.assign(r, { error: month + ' payslips are already released' });
      Object.assign(r, { name: e.name, inEp, outEp, store: stores[x.store] ? x.store : e.branch, ids: [pid(empId, 'IN', inEp), pid(empId, 'OUT', outEp)] });
      r.ids.forEach(id => { batch[id] = 1; });
      return r;
    });
    const hit = {};
    plan.forEach(r => {
      if (r.error) return;
      r.already = r.ids.every(id => known[id]);
      r.replace = r.already ? [] : (byEmp[r.empId] || []).filter(i => {
        const q = all[i], ep = Number(q.epoch);
        return q.status !== 'REJECTED' && !batch[q.punchId] && !hit[i] && ep >= r.inEp - M && ep <= r.outEp + M;
      });
      r.replace.forEach(i => { hit[i] = 1; });
    });
    const ok = plan.filter(r => !r.error && !r.already);
    const view = r => ({ k: r.k, empId: r.empId, name: r.name, error: r.error, already: r.already,
      replace: (r.replace || []).map(i => ({ punchId: all[i].punchId, type: all[i].type, time: all[i].time, status: all[i].status })) });
    if (p.dryRun) return { ok: true, dryRun: true, rows: plan.map(view) };
    const when = iso_(new Date());
    ok.forEach(r => r.replace.forEach(i => updateObj_('Punches', i, { status: 'REJECTED', reviewedBy: who.user, reviewedAt: when,
      reviewNote: (all[i].reviewNote ? all[i].reviewNote + '; ' : '') + 'Replaced by ' + label + ' (was ' + all[i].status + ' ' + all[i].type + ')' })));
    const neu = [];
    ok.forEach(r => [['IN', r.inEp, r.ids[0]], ['OUT', r.outEp, r.ids[1]]].forEach(([type, ep, id]) => {
      if (known[id]) return;
      neu.push({ punchId: id, empId: r.empId, name: r.name, type, time: iso_(new Date(ep)), epoch: ep, lat: '', lng: '', accuracyM: '', store: r.store, distanceM: '',
        status: 'MANUAL', reason: 'Added by ' + who.user + ' from ' + label, selfieId: '', pairedIn: '', device: '', reviewedBy: who.user, reviewedAt: when, reviewNote: label });
    }));
    appendMany_('Punches', neu);
    const replaced = ok.reduce((s, r) => s + r.replace.length, 0);
    audit_(who.user, 'importMissing', label + ': ' + ok.length + ' shifts, ' + neu.length + ' punches added, ' + replaced + ' app punches replaced (' +
      ok.flatMap(r => r.replace.map(i => all[i].punchId)).join(',').slice(0, 1500) + ')');
    return { ok: true, shifts: ok.length, added: neu.length, replaced, rows: plan.map(view) };
  } finally { lock.releaseLock(); }
}

// Retype or re-time an existing punch in place. Covers the case where a shift's real OUT got
// logged as a fresh IN because the original IN had already aged past OPEN_SHIFT_MAX_H or the daily
// cutoff (openShift_ no longer saw it as open) — HR/admin fixes the mistyped punch here instead of
// only being able to add a counterpart (see admin.html's issues table).
function editPunch_(p) {
  const who = auth_(p, true);
  const all = rows_('Punches'); const i = all.findIndex(r => r.punchId === p.punchId);
  if (i < 0) throw new Error('Punch not found');
  if (!p.note) throw new Error('A reason is required to edit a punch');
  const patch = { reviewedBy: who.user, reviewedAt: iso_(new Date()), reviewNote: String(p.note) };
  if (p.type === 'IN' || p.type === 'OUT') patch.type = p.type;
  if (p.time) {
    const t = new Date(p.time); if (isNaN(t.getTime())) throw new Error('Invalid time');
    patch.time = iso_(t); patch.epoch = t.getTime();
  }
  updateObj_('Punches', i, patch);
  audit_(who.user, 'editPunch', all[i].punchId + ' ' + all[i].empId + ' -> ' + (patch.type || all[i].type) + ' ' + (patch.time || all[i].time) + ' — ' + p.note);
  return { ok: true };
}

function cleanupDuplicatePunches_(p) {
  const who = auth_(p, true);
  const ids = Array.isArray(p.punchIds) ? p.punchIds.map(String) : [];
  if (!ids.length) throw new Error('No punchIds provided');
  const lock = LockService.getScriptLock();
  waitLock_(lock, 20000);
  try {
    const all = rows_('Punches');
    const byId = new Map(all.map((r, i) => [r.punchId, i]));
    const toDeleteIdx = [];
    const deleted = []; const skipped = [];
    for (const id of ids) {
      const idx = byId.get(id);
      if (idx === undefined) { skipped.push({ punchId: id, reason: 'not found' }); continue; }
      const row = all[idx];
      if (row.status !== 'MANUAL') { skipped.push({ punchId: id, reason: 'status is ' + row.status + ', not MANUAL — refusing to delete' }); continue; }
      toDeleteIdx.push(idx);
      deleted.push(row);
    }
    deleted.forEach(row => audit_(who.user, 'deleteDuplicatePunch', JSON.stringify(row)));
    const sh = sheet_('Punches');
    toDeleteIdx.sort((a, b) => b - a).forEach(idx => sh.deleteRow(idx + 2));
    return { ok: true, deletedCount: deleted.length, deletedIds: deleted.map(r => r.punchId), skipped };
  } finally { lock.releaseLock(); }
}

function flagPunchesReview_(p) {
  const who = auth_(p, true);
  const items = Array.isArray(p.items) ? p.items : [];
  if (!items.length) throw new Error('No items provided');
  const lock = LockService.getScriptLock();
  waitLock_(lock, 20000);
  try {
    const all = rows_('Punches');
    const byId = new Map(all.map((r, i) => [r.punchId, i]));
    const updated = []; const skipped = [];
    for (const item of items) {
      const idx = byId.get(String(item.punchId));
      if (idx === undefined) { skipped.push({ punchId: item.punchId, reason: 'not found' }); continue; }
      const row = all[idx];
      const note = String(item.note || 'Possible duplicate punch — needs HR review');
      const existingNote = row.reviewNote || '';
      updateObj_('Punches', idx, { reviewNote: existingNote ? existingNote + '; ' + note : note });
      updated.push(item.punchId);
    }
    audit_(who.user, 'flagPunchesReview', updated.length + ' punches flagged for review: ' + updated.join(','));
    return { ok: true, updatedCount: updated.length, updated, skipped };
  } finally { lock.releaseLock(); }
}

function faceCheckFailure_(p) {
  // Deliberately unauthenticated (PIN/token not required) — this fires from the punch screen itself,
  // often before/around a failed attempt, and must never block or error out the employee's retry flow.
  // Low-stakes by design: it only ever writes a diagnostic log row, never touches pay or status.
  const empId = String(p.empId || '').trim().toUpperCase();
  if (!empId) return { ok: true, skipped: true };
  const emp = rows_('Employees').find(r => r.id === empId);
  appendObj_('FaceCheckFailures', {
    ts: iso_(new Date()), empId, name: emp ? emp.name : '', store: String(p.store || ''),
    kind: String(p.kind || 'UNKNOWN'), message: String(p.message || '').slice(0, 500),
    maxFaces: p.maxFaces != null ? p.maxFaces : '', durationMs: p.durationMs != null ? p.durationMs : '',
    steps: p.steps ? JSON.stringify(p.steps).slice(0, 1000) : '', cameraLabel: String(p.cameraLabel || '').slice(0, 200),
    ua: String(p.ua || '').slice(0, 300)
  });
  return { ok: true };
}

function faceFailures_(p) {
  auth_(p, true);
  let rows = rows_('FaceCheckFailures');
  if (p.month) rows = rows.filter(r => String(r.ts || '').slice(0, 7) === p.month);
  if (p.empId) rows = rows.filter(r => r.empId === String(p.empId).toUpperCase());
  rows.sort((a, b) => (a.ts < b.ts ? 1 : -1));
  return { ok: true, rows: rows.slice(0, 1000) };
}

function addReg_(p) {
  const who = auth_(p, true);
  const name = p.kind === 'addition' ? 'Additions' : 'Deductions';
  const amt = Number(p.amount);
  if (!(amt > 0)) throw new Error('Amount must be more than 0');
  if (!/^\d{4}-\d{2}$/.test(p.month || '')) throw new Error('Month is required');
  p.empId = String(p.empId || '').trim().toUpperCase();
  if (!rows_('Employees').some(r => r.id === p.empId)) throw new Error('Employee not found');
  const rowId = 'R' + Date.now().toString(36).toUpperCase();
  appendObj_(name, { rowId, empId: p.empId, month: p.month, category: String(p.category || ''), amount: amt, note: String(p.note || ''), addedBy: who.user, addedAt: iso_(new Date()) });
  audit_(who.user, 'add' + name, JSON.stringify({ empId: p.empId, month: p.month, category: p.category, amount: amt, note: p.note }));
  return { ok: true };
}
function delReg_(p) {
  const who = auth_(p, true);
  const name = p.kind === 'addition' ? 'Additions' : 'Deductions';
  const all = rows_(name); const i = all.findIndex(r => r.rowId === p.rowId);
  if (i < 0) throw new Error('Entry not found');
  sheet_(name).deleteRow(i + 2);
  audit_(who.user, 'delete' + name, JSON.stringify(all[i]));
  return { ok: true };
}

function setWeekOff_(p) {
  const who = auth_(p, true);
  const days = Number(p.days);
  if (!(days >= 0 && days <= 8)) throw new Error('Week-off days must be 0–8');
  const all = rows_('WeekOff'); const i = all.findIndex(r => r.empId === p.empId && r.month === p.month);
  const obj = { empId: p.empId, month: p.month, days, setBy: who.user, setAt: iso_(new Date()) };
  if (i < 0) appendObj_('WeekOff', obj); else updateObj_('WeekOff', i, obj);
  audit_(who.user, 'setWeekOff', p.empId + ' ' + p.month + ' = ' + days);
  return { ok: true };
}

function getSelfie_(p) {
  auth_(p, true);
  const f = DriveApp.getFileById(p.selfieId);
  let ok = false, parents = f.getParents();
  while (parents.hasNext()) { const a = parents.next(); const gp = a.getParents(); const names = [a.getName()]; while (gp.hasNext()) names.push(gp.next().getName()); if (names.indexOf(SELFIE_ROOT) >= 0 || names.indexOf(CAPTURE_ROOT) >= 0 || names.indexOf(PETTYCASH_ROOT) >= 0 || names.indexOf(FACE_ENROLL_ROOT) >= 0) ok = true; }
  if (!ok) throw new Error('Not an attendance photo');
  return { ok: true, dataUrl: 'data:image/jpeg;base64,' + Utilities.base64Encode(f.getBlob().getBytes()) };
}

function saveUser_(p) {
  const who = auth_(p, true);
  const user = String(p.user || '').trim().toLowerCase();
  if (!/^[a-z0-9._-]{3,30}$/.test(user)) throw new Error('User name: 3–30 letters/numbers');
  const role = p.role === 'admin' ? 'admin' : p.role === 'hr' ? 'hr' : 'staff';
  const all = rows_('Users'); const i = all.findIndex(r => r.user === user);
  const fields = { role, active: p.active === 'No' ? 'No' : 'Yes' };
  if (p.password) { if (String(p.password).length < 8) throw new Error('Password needs 8+ characters'); fields.pwSalt = Utilities.getUuid(); fields.pwHash = hash_(String(p.password), fields.pwSalt); }
  if (i < 0) { if (!p.password) throw new Error('Password required for a new user'); appendObj_('Users', Object.assign({ user, createdAt: iso_(new Date()) }, fields)); }
  else updateObj_('Users', i, fields);
  audit_(who.user, 'saveUser', user + ' ' + role + ' ' + fields.active + (p.password ? ' (password set)' : ''));
  return { ok: true };
}
function changePassword_(p) {
  const who = auth_(p);
  const all = rows_('Users'); const i = all.findIndex(r => r.user === who.user);
  if (hash_(String(p.oldPassword || ''), all[i].pwSalt) !== all[i].pwHash) throw new Error('Current password is wrong');
  if (String(p.newPassword || '').length < 8) throw new Error('New password needs 8+ characters');
  const salt = Utilities.getUuid();
  updateObj_('Users', i, { pwSalt: salt, pwHash: hash_(String(p.newPassword), salt) });
  audit_(who.user, 'changePassword', '');
  return { ok: true };
}

/* ============================== IMPORT A MONTH FROM THE V9 WORKBOOK ============================== */
// Payload prepared from BWC_Payroll_<Mon>_FINAL.xlsx: employee master (no bank details), attendance rows, the month's
// deduction/addition register rows and V9's computed NET per employee (kept only for comparison).
function importMonth_(p) {
  const who = auth_(p, true);
  const month = p.month;
  if (!/^\d{4}-\d{2}$/.test(month || '')) throw new Error('Month is required');
  if (released_()[month] && !p.force) throw new Error(month + ' payslips are already released to staff. Withdraw the release first, then import again.');
  const lock = LockService.getScriptLock(); waitLock_(lock, 30000);
  try {
    const stamp = iso_(new Date()), src = 'V9 import ' + month;
    // 1. Employees: update master fields, add new people, never touch PINs
    const emps = rows_('Employees'); const byId = {}; emps.forEach((e, i) => { byId[e.id] = i; });
    let added = 0, changed = 0;
    (p.employees || []).forEach(n => {
      const id = String(n.id).trim().toUpperCase();
      const f = { name: n.name, branch: n.branch, payType: n.payType, plan: Number(n.plan), duty: Number(n.duty), status: n.status,
        woEligible: n.woEligible, roaming: n.roaming, woDays: Number(n.woDays), dailyRate: Number(n.dailyRate) };
      if (byId[id] === undefined) { emps.push(Object.assign({ id, pinHash: '', pinSalt: '', pinSetAt: '', updatedAt: stamp, updatedBy: src }, f)); added++; }
      else { const e = emps[byId[id]]; if (Object.keys(f).some(k => String(e[k]) !== String(f[k]))) { Object.assign(e, f, { updatedAt: stamp, updatedBy: src }); changed++; } }
    });
    writeAll_('Employees', emps);
    // 2. Attendance rows for the month (replace any previous import of the same month)
    const keep = rows_('ImportedShifts').filter(r => r.month !== month);
    const shifts = (p.shifts || []).map(s => ({ empId: String(s.empId || '').toUpperCase(), name: s.name || '', month, date: s.date, inT: s.inT, outT: s.outT, hours: Number(s.hours), branch: s.branch, source: src }));
    const unmatched = (p.unmatched || []).map(s => ({ empId: '', name: s.name, month, date: s.date, inT: s.inT, outT: s.outT, hours: Number(s.hours), branch: s.branch, source: src + ' (no WAFF ID)' }));
    writeAll_('ImportedShifts', keep.concat(shifts, unmatched));
    // 3. Registers: replace earlier imports for this month, keep anything entered in the app
    ['Deductions', 'Additions'].forEach(name => {
      const list = name === 'Deductions' ? p.ded : p.add;
      const rest = rows_(name).filter(r => !(r.month === month && String(r.addedBy).indexOf('V9 import') === 0));
      const neu = (list || []).map((x, k) => ({ rowId: 'I' + month.replace('-', '') + name[0] + k, empId: String(x.empId).trim().toUpperCase(), month, category: x.category, amount: Number(x.amount), note: x.note || '', addedBy: src, addedAt: stamp }));
      writeAll_(name, rest.concat(neu));
    });
    // 4. V9 reference results
    const v9 = rows_('V9Ref').filter(r => r.month !== month);
    Object.keys(p.v9 || {}).forEach(id => { const v = p.v9[id]; v9.push({ empId: id, month, net: v.net, base: v.base, ot: v.ot, ded: v.ded, add: v.add, days: v.days, hrs: v.hrs,
      name: v.name || '', branch: v.branch || '', payType: v.payType || '', plan: v.plan == null ? '' : v.plan, duty: v.duty == null ? '' : v.duty, status: v.status || '',
      woEligible: v.woEligible || '', woDays: v.woDays == null ? '' : v.woDays, dailyRate: v.dailyRate == null ? '' : v.dailyRate }); });
    writeAll_('V9Ref', v9);
    const msg = month + ': ' + added + ' new / ' + changed + ' updated employees, ' + shifts.length + ' shifts, ' + unmatched.length + ' rows without WAFF ID, ' + (p.ded || []).length + ' deductions, ' + (p.add || []).length + ' additions';
    audit_(who.user, 'importMonth', msg);
    return { ok: true, message: msg };
  } finally { lock.releaseLock(); }
}


/* ============================== SHIFT PLANNER ============================== */
// Managers plan shifts (free start/end times) for the stores the admin assigned to them. Each shift starts PENDING;
// the employee sees it in the attendance app and accepts or rejects it (a reason is required to reject).
// Editing a shift sends it back to PENDING. The admin dashboard compares the plan with real punches (report only).
const SHIFT_MAX_H = 16;
function mgrStores_(emp) { return String(emp.mgrStores || '').split(',').map(x => x.trim()).filter(Boolean); }
function today_() { return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd'); }
function addDays_(ymd, n) { return Utilities.formatDate(new Date(new Date(ymd + 'T12:00:00+05:30').getTime() + n * 86400000), TZ, 'yyyy-MM-dd'); }
function addMonths_(month, n) {   // 'YYYY-MM' + n months, wrapping the year
  const y = Number(month.slice(0, 4)), m0 = Number(month.slice(5, 7)) - 1 + n;
  return (y + Math.floor(m0 / 12)) + '-' + String(((m0 % 12) + 12) % 12 + 1).padStart(2, '0');
}
// Payroll periods are the calendar month — period "2026-10" is 1 Oct through 31 Oct 2026. startDate/
// endDate are the IST calendar dates of the period's first and last day (both inclusive); start/end are
// epoch ms, end exclusive.
function periodBounds_(month) {
  const startDate = month + '-01', endDate = month + '-' + String(daysInMonth_(month)).padStart(2, '0');
    const start = new Date(startDate + 'T00:00:00+05:30').getTime();
      const end = new Date(addMonths_(month, 1) + '-01T00:00:00+05:30').getTime();
        return { startDate, endDate, start, end, calDays: Math.round((end - start) / 86400000) };
        }
        // Which payroll period (its 'YYYY-MM' label) a given calendar date falls in: simply its own calendar
        // month.
        function periodOf_(ymd) {
          return String(ymd).slice(0, 7);
          }
function daysInMonth_(month) { const y = Number(month.slice(0, 4)), m = Number(month.slice(5, 7)); return new Date(y, m, 0).getDate(); }
// Months already paid before the 15th–14th cycle existed were booked on calendar-month days (a V9Ref
// row proves it was imported from the old payroll workbook) — those keep the old day count forever, so
// recomputing them later still matches what was actually paid. Any month with no such row is live under
// the new cycle and uses the period's real day span instead.
function payrollCalDays_(month) {
  return rows_('V9Ref').some(r => r.month === month) ? daysInMonth_(month) : periodBounds_(month).calDays;
}
function hm_(s) { const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim()); if (!m || +m[1] > 23 || +m[2] > 59) return null; return +m[1] * 60 + +m[2]; }
function pad2_(n) { return ('0' + n).slice(-2); }
function isAllDay_(type) { return type === 'WEEKOFF' || type === 'LEAVE'; }   // Week Off (paid) / Leave (unpaid) — whole-day planner entries, no clock-in involved
function span_(sh) {   // absolute minutes from 2000-01-01 (IST) so overnight shifts compare correctly
  const d = Math.round((new Date(sh.date + 'T00:00:00+05:30').getTime() - new Date('2000-01-01T00:00:00+05:30').getTime()) / 60000);
  if (isAllDay_(sh.type)) return [d, d + 1440];   // Week Off / Leave blocks the whole day — can't also have a shift or another day-off entry that date
  const a = hm_(sh.start), b = hm_(sh.end); const dur = b > a ? b - a : b + 1440 - a;
  return [d + a, d + a + dur];
}
function activeShift_(s) { return s.status !== 'CANCELLED' && s.status !== 'REJECTED'; }
function planWeek_(p) {
  const emp = requireManager_(p);
  const mine = mgrStores_(emp);
  if (!mine.length) return { ok: true, stores: [], employees: [], shifts: [], busy: [], today: today_(), message: 'No stores assigned to you yet — ask the admin.' };
  const from = /^\d{4}-\d{2}-\d{2}$/.test(p.from || '') ? p.from : today_();
  const days = Math.min(31, Math.max(1, Number(p.days) || 7)); const to = addDays_(from, days - 1);
  const storeName = {}; rows_('Stores').forEach(s => { storeName[s.code] = s.name; });
  const all = rows_('Shifts').filter(s => s.date >= addDays_(from, -1) && s.date <= to && s.status !== 'CANCELLED' && !isTest_(s.empId));
  return { ok: true, today: today_(), from, to,
    stores: mine.map(c => ({ code: c, name: storeName[c] || c })),
    employees: rows_('Employees').filter(e => e.status === 'Active' && !isTest_(e.id)).map(e => ({ id: e.id, name: e.name, branch: e.branch, branchName: storeName[e.branch] || e.branch, roaming: e.roaming === 'Yes' })),
    shifts: all.filter(s => mine.indexOf(s.store) >= 0 && s.date >= from),
    busy: all.filter(s => mine.indexOf(s.store) < 0 && activeShift_(s)).map(s => ({ empId: s.empId, date: s.date, type: s.type, start: s.start, end: s.end, store: storeName[s.store] || s.store })) };
}
function planSave_(p) {
  const emp = requireManager_(p);
  const mine = mgrStores_(emp);
  const items = Array.isArray(p.shifts) ? p.shifts : [];
  if (!items.length || items.length > 120) throw new Error('Nothing to save');
  const lock = LockService.getScriptLock(); waitLock_(lock, 20000);
  try {
    const emps = {}; rows_('Employees').forEach(e => { emps[e.id] = e; });
    const all = rows_('Shifts'); const today = today_(); const now = iso_(new Date());
    const clean = items.map((it, k) => {
      const where = 'Shift ' + (k + 1) + ': ';
      const store = String(it.store || ''); if (mine.indexOf(store) < 0) throw new Error(where + 'you are not assigned to plan store ' + store);
      const e = emps[String(it.empId || '').toUpperCase()]; if (!e || e.status !== 'Active') throw new Error(where + 'employee not found or not active');
      const date = String(it.date || ''); if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(where + 'bad date');
      if (date < today) throw new Error(where + 'cannot plan a past date (' + date + ')');
      if (date > addDays_(today, 62)) throw new Error(where + 'too far ahead (max 2 months)');
      const type = ['WEEKOFF', 'LEAVE'].indexOf(String(it.type || '').toUpperCase()) >= 0 ? String(it.type).toUpperCase() : 'WORK';
      let idx = -1;
      if (it.shiftId) { idx = all.findIndex(s => s.shiftId === it.shiftId); if (idx < 0 || mine.indexOf(all[idx].store) < 0 || all[idx].status === 'CANCELLED') throw new Error(where + 'shift not found'); }
      if (type !== 'WORK') return { idx, shiftId: it.shiftId || '', store, empId: e.id, name: e.name, date, type, start: '', end: '', hours: 0, note: String(it.note || '').slice(0, 200) };
      const a = hm_(it.start), b = hm_(it.end); if (a === null || b === null) throw new Error(where + 'times must look like 09:00');
      const hours = Math.round(((b > a ? b - a : b + 1440 - a) / 60) * 100) / 100;
      if (hours < 1 || hours > SHIFT_MAX_H) throw new Error(where + 'a shift must be 1 to ' + SHIFT_MAX_H + ' hours (' + hours + ' h)');
      return { idx, shiftId: it.shiftId || '', store, empId: e.id, name: e.name, date, type, start: pad2_(Math.floor(a / 60)) + ':' + pad2_(a % 60), end: pad2_(Math.floor(b / 60)) + ':' + pad2_(b % 60), hours, note: String(it.note || '').slice(0, 200) };
    });
    // overlaps: against saved shifts (excluding ones being edited) and within this batch — a Week Off/Leave day blocks the whole date
    const editing = clean.filter(c => c.shiftId).map(c => c.shiftId);
    const pool = all.filter(s => activeShift_(s) && editing.indexOf(s.shiftId) < 0).map(s => ({ empId: s.empId, name: s.name, date: s.date, type: s.type, start: s.start, end: s.end, span: span_(s) }));
    const label = s => isAllDay_(s.type) ? (s.type === 'WEEKOFF' ? 'a week off day' : 'a leave day') : 'a shift ' + s.start + '–' + s.end;
    clean.forEach(c => {
      const sp = span_(c);
      const hit = pool.find(o => o.empId === c.empId && sp[0] < o.span[1] && o.span[0] < sp[1]);
      if (hit) throw new Error(c.name + ' already has ' + label(hit) + ' on ' + hit.date + ' that overlaps ' + c.date + (isAllDay_(c.type) ? '' : ' ' + c.start + '–' + c.end));
      pool.push({ empId: c.empId, name: c.name, date: c.date, type: c.type, start: c.start, end: c.end, span: sp });
    });
    const out = [];
    clean.forEach(c => {
      const base = { store: c.store, empId: c.empId, name: c.name, date: c.date, type: c.type, start: c.start, end: c.end, hours: c.hours, note: c.note, status: 'PENDING', feedback: '', respondedAt: '', updatedAt: now, notifiedAt: '' };
      if (c.idx >= 0) { updateObj_('Shifts', c.idx, base); out.push(Object.assign({}, all[c.idx], base)); }
      else { const o = Object.assign({ shiftId: 'S' + Date.now().toString(36).toUpperCase() + Math.floor(Math.random() * 46656).toString(36).toUpperCase(), plannedBy: emp.id + ' ' + emp.name, plannedAt: now }, base);
        appendObj_('Shifts', o); out.push(o); }
    });
    audit_(emp.id, 'planSave', out.map(o => o.shiftId + ' ' + o.empId + ' ' + o.date + ' ' + o.start + '-' + o.end + '@' + o.store).join('; '));
    return { ok: true, saved: out };
  } finally { lock.releaseLock(); }
}
function planCancel_(p) {
  const emp = requireManager_(p); const mine = mgrStores_(emp);
  const all = rows_('Shifts'); const i = all.findIndex(s => s.shiftId === p.shiftId);
  if (i < 0 || mine.indexOf(all[i].store) < 0) throw new Error('Shift not found');
  updateObj_('Shifts', i, { status: 'CANCELLED', updatedAt: iso_(new Date()) });
  audit_(emp.id, 'planCancel', p.shiftId + ' ' + all[i].empId + ' ' + all[i].date);
  return { ok: true };
}
function planNotify_(p) {   // the manager sent the WhatsApp message for these shifts
  const emp = requireManager_(p); const mine = mgrStores_(emp); const ids = Array.isArray(p.shiftIds) ? p.shiftIds : [];
  const all = rows_('Shifts'); const now = iso_(new Date());
  all.forEach((s, i) => { if (ids.indexOf(s.shiftId) >= 0 && mine.indexOf(s.store) >= 0) updateObj_('Shifts', i, { notifiedAt: now }); });
  return { ok: true };
}
function staffShifts_(p) {
  const emp = checkPin_(p.id, p.pin);
  const today = today_(); const storeName = {}; rows_('Stores').forEach(s => { storeName[s.code] = s.name; });
  const list = rows_('Shifts').filter(s => s.empId === emp.id && s.status !== 'CANCELLED' && s.date >= addDays_(today, -1) && s.date <= addDays_(today, 31))
    .sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start))
    .map(s => ({ shiftId: s.shiftId, store: storeName[s.store] || s.store, date: s.date, type: s.type || 'WORK', start: s.start, end: s.end, hours: s.hours, note: s.note, status: s.status, feedback: s.feedback, canAnswer: s.date >= today }));
  return { ok: true, today, shifts: list };
}
function staffRespond_(p) {
  const emp = checkPin_(p.id, p.pin);
  const all = rows_('Shifts'); const i = all.findIndex(s => s.shiftId === p.shiftId);
  if (i < 0 || all[i].empId !== emp.id || all[i].status === 'CANCELLED') throw new Error('Shift not found');
  if (all[i].date < today_()) throw new Error('This shift is already over');
  const ans = p.answer === 'ACCEPT' ? 'ACCEPTED' : p.answer === 'REJECT' ? 'REJECTED' : null;
  if (!ans) throw new Error('Choose accept or reject');
  const fb = String(p.feedback || '').trim().slice(0, 300);
  if (ans === 'REJECTED' && fb.length < 3) throw new Error('Please give a reason for rejecting');
  if (ans === 'REJECTED') {   // rejecting frees the slot; re-accepting a rejected shift must not clash with a newer one
  } else if (all[i].status === 'REJECTED') {
    const sp = span_(all[i]);
    const hit = all.find((s, k) => k !== i && s.empId === emp.id && activeShift_(s) && sp[0] < span_(s)[1] && span_(s)[0] < sp[1]);
    if (hit) throw new Error('You already have another shift at that time');
  }
  updateObj_('Shifts', i, { status: ans, feedback: fb, respondedAt: iso_(new Date()) });
  audit_(emp.id, 'staffRespond', p.shiftId + ' ' + ans + (fb ? ' — ' + fb : ''));
  return { ok: true, status: ans };
}

/* ============================== SETUP (run once from editor) ============================== */
function setup() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  Object.keys(SHEETS).forEach(n => sheet_(n));
  if (rows_('Stores').length === 0) {
    [['VEL','Velachery'],['KOV','Kovilambakkam'],['TNG','T Nagar'],['SHL','Shollinganallur'],['SIR','Siruseri'],['POR','Porur'],
     ['AYA','Ayapakkam'],['TAM','Tambaram'],['AMJ','Aminjikarai'],['MNT','Mint Street'],['RAP','RA Puram'],['KOL','Kolathur'],
     ['WTC','WTC'],['ASC','Ascendas'],['GOD','Godown']].forEach(s =>
      appendObj_('Stores', { code: s[0], name: s[1], lat: '', lng: '', radiusM: 50, active: 'Yes', updatedAt: iso_(new Date()), updatedBy: 'setup' }));
  }
  if (rows_('Employees').length === 0) {
    const seed = [["WAFF-001", "S.P MANI", "MGR", "FIXED", 25000, 9, "Active", "Yes", "Yes"], ["WAFF-002", "PERUMAL", "MGR", "FIXED", 40000, 9, "Active", "Yes", "Yes"], ["WAFF-003", "PRATAP", "MGR", "FIXED", 25000, 9, "Active", "Yes", "Yes"], ["WAFF-004", "VICKY", "MGR", "FIXED", 23000, 9, "Active", "Yes", "Yes"], ["WAFF-005", "PRAKASH", "MGR", "FIXED", 25000, 9, "Active", "Yes", "Yes"], ["WAFF-006", "KUTTI VICKY", "MGR", "FIXED", 20000, 9, "Active", "Yes", "Yes"], ["WAFF-007", "SARAH", "GOD", "FIXED", 26000, 9, "Active", "Yes", "No"], ["WAFF-008", "KESAVARTHINI", "GOD", "FIXED", 25000, 9, "Active", "Yes", "No"], ["WAFF-009", "PADMA", "GOD", "FIXED", 17000, 9, "Active", "Yes", "No"], ["WAFF-010", "ANU", "VEL", "HOURLY", 15000, 9, "Active", "Yes", "No"], ["WAFF-011", "FORD", "VEL", "HOURLY", 15000, 12, "Active", "Yes", "No"], ["WAFF-012", "BELLA", "VEL", "HOURLY", 15000, 12, "Active", "Yes", "No"], ["WAFF-013", "NAVEEN NEW", "SHL", "HOURLY", 15000, 9, "Active", "Yes", "No"], ["WAFF-014", "VISHAL VEL", "VEL", "HOURLY", 15000, 9, "Inactive", "Yes", "No"], ["WAFF-015", "RAGAVI", "VEL", "HOURLY", 15000, 9, "Inactive", "Yes", "No"], ["WAFF-016", "ABINASH", "TNG", "HOURLY", 18000, 9, "Active", "Yes", "No"], ["WAFF-017", "ARAVIND TNAGAR", "TNG", "HOURLY", 15000, 9, "Active", "Yes", "No"], ["WAFF-018", "DANIEL", "TNG", "HOURLY", 15000, 8, "Active", "Yes", "No"], ["WAFF-019", "NAVEEN Tngr", "TNG", "HOURLY", 13000, 9, "Inactive", "Yes", "No"], ["WAFF-020", "PARTHIBAN", "TNG", "HOURLY", 18000, 9, "Active", "Yes", "No"], ["WAFF-021", "VEDHANAYAKI", "KOL", "HOURLY", 15000, 9, "Inactive", "Yes", "No"], ["WAFF-022", "PREMKUMAR", "KOL", "HOURLY", 17000, 9, "Active", "Yes", "No"], ["WAFF-023", "ASAMATHULLA", "KOL", "HOURLY", 15000, 9, "Inactive", "Yes", "No"], ["WAFF-024", "ZAIN", "KOL", "HOURLY", 15000, 9, "Inactive", "Yes", "No"], ["WAFF-025", "SURYA PORUR", "POR", "HOURLY", 13000, 9, "Active", "Yes", "No"], ["WAFF-026", "VENGET", "POR", "HOURLY", 18000, 9, "Active", "Yes", "No"], ["WAFF-027", "PRADEEP", "POR", "HOURLY", 15000, 9, "Active", "Yes", "No"], ["WAFF-028", "VISHNU PORUR", "POR", "HOURLY", 14000, 9, "Active", "Yes", "No"], ["WAFF-029", "SURYA", "POR", "HOURLY", 17000, 9, "Active", "Yes", "No"], ["WAFF-030", "BOOPATHI SIRUSERI", "SIR", "HOURLY", 15000, 9, "Active", "Yes", "No"], ["WAFF-031", "ANBU", "SIR", "HOURLY", 15000, 9, "Inactive", "Yes", "No"], ["WAFF-032", "PREM SIRU", "SIR", "HOURLY", 15000, 9, "Inactive", "Yes", "No"], ["WAFF-033", "MANI SIRUSERI", "SIR", "HOURLY", 18000, 9, "Active", "Yes", "No"], ["WAFF-034", "VASANTH SIRU", "SIR", "HOURLY", 13000, 9, "Inactive", "Yes", "No"], ["WAFF-035", "ARAVIND SIRU", "SIR", "HOURLY", 12000, 8, "Inactive", "Yes", "No"], ["WAFF-036", "SRIDHAR", "SIR", "HOURLY", 20000, 9, "Active", "Yes", "No"], ["WAFF-037", "RAJASURYA", "TAM", "HOURLY", 15000, 9, "Active", "Yes", "No"], ["WAFF-038", "DHAYA", "TAM", "HOURLY", 15000, 9, "Active", "Yes", "No"], ["WAFF-039", "PRIYADHARSHINI", "TAM", "HOURLY", 14000, 9, "Inactive", "Yes", "No"], ["WAFF-040", "SAI", "TAM", "HOURLY", 13000, 9, "Inactive", "Yes", "No"], ["WAFF-041", "KALAISELVAN", "KOV", "HOURLY", 15000, 9, "Active", "Yes", "No"], ["WAFF-042", "SAKTHIPRIYA", "TAM", "HOURLY", 15000, 9, "Active", "Yes", "No"], ["WAFF-043", "ASWANTH", "SHL", "HOURLY", 18000, 9, "Active", "Yes", "No"], ["WAFF-044", "LOKESH", "SIR", "HOURLY", 13000, 8, "Active", "Yes", "No"], ["WAFF-045", "LAVANYA", "SHL", "HOURLY", 13000, 8, "Active", "Yes", "No"], ["WAFF-046", "ANAND SHOLL", "SIR", "HOURLY", 15000, 9, "Inactive", "Yes", "No"], ["WAFF-047", "HARISH", "SHL", "HOURLY", 18000, 9, "Active", "Yes", "No"], ["WAFF-048", "DINESH CFS", "KOV", "HOURLY", 15000, 9, "Inactive", "Yes", "No"], ["WAFF-049", "REMALALLINA", "WTC", "HOURLY", 15000, 12, "Active", "Yes", "No"], ["WAFF-050", "DINESH NEW", "KOV", "HOURLY", 13000, 9, "Inactive", "Yes", "No"], ["WAFF-051", "JEEVA", "KOV", "HOURLY", 13000, 9, "Inactive", "Yes", "No"], ["WAFF-052", "KALAI CFS", "KOV", "HOURLY", 13000, 9, "Inactive", "Yes", "No"], ["WAFF-053", "NITHISH 1", "AYA", "HOURLY", 16000, 9, "Active", "No", "No"], ["WAFF-054", "SAKTHI AYA", "AYA", "HOURLY", 15000, 9, "Active", "Yes", "No"], ["WAFF-055", "POOJA", "AYA", "HOURLY", 13000, 9, "Active", "Yes", "No"], ["WAFF-056", "FRANCIS", "WTC", "HOURLY", 15000, 12, "Active", "Yes", "No"], ["WAFF-057", "KAILASH", "KOL", "HOURLY", 15000, 9, "Active", "Yes", "No"], ["WAFF-058", "SABARI", "KOV", "HOURLY", 17000, 9, "Active", "Yes", "No"], ["WAFF-059", "MUGIL", "SIR", "HOURLY", 15000, 9, "Active", "Yes", "No"], ["WAFF-060", "MANOJ AYA", "AYA", "HOURLY", 15000, 9, "Active", "No", "No"], ["WAFF-061", "BHUVANESH", "RAP", "HOURLY", 15000, 9, "Active", "Yes", "No"], ["WAFF-062", "RAHUL BALAJI", "RAP", "HOURLY", 13000, 9, "Active", "Yes", "No"]];
    const rows = seed.map(r => [r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], '', '', '', iso_(new Date()), 'setup (V9 June 2026)']);
    sheet_('Employees').getRange(2, 1, rows.length, rows[0].length).setValues(rows);
  }
  const haveCfg = rows_('Config').map(r => r.key);
  Object.keys(DEFAULT_CONFIG).forEach(k => { if (haveCfg.indexOf(k) < 0) appendObj_('Config', { key: k, value: DEFAULT_CONFIG[k] }); });
  let msg = 'Setup complete.';
  if (rows_('Users').length === 0) {
    const pw = 'Bwc-' + Utilities.getUuid().slice(0, 8);
    const salt = Utilities.getUuid();
    appendObj_('Users', { user: 'admin', role: 'admin', pwHash: hash_(pw, salt), pwSalt: salt, active: 'Yes', createdAt: iso_(new Date()) });
    msg += ' Admin user: admin  ·  one-time password: ' + pw + '  (change it after first login)';
  }
  const sp = ss.getSheetByName('Sheet1'); if (sp && sp.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(sp);
  audit_('setup', 'setup', msg.replace(/password: \S+/, 'password: ***'));
  Logger.log(msg);
  return msg;
}

/* ============================== HELPERS ============================== */
let SS_ = null; const CACHE_ = {};
function ss_() { return SS_ || (SS_ = SpreadsheetApp.openById(SHEET_ID)); }
// Every caller of sheet_() may write to the tab, so the tab stops being remembered for the rest of this call
// (rows_ reads it fresh from then on). Reads go through sheetRaw_.
function sheet_(name) { RC_DIRTY_[name] = true; delete RC_[name]; return sheetRaw_(name); }
function sheetRaw_(name) {
  let sh = ss_().getSheetByName(name);
  if (!sh) {
    sh = ss_().insertSheet(name);
    sh.getRange(1, 1, sh.getMaxRows(), SHEETS[name].length).setNumberFormat('@');   // plain text: stop Sheets turning "2026-10" into a date
    sh.getRange(1, 1, 1, SHEETS[name].length).setValues([SHEETS[name]]).setFontWeight('bold');
    sh.setFrozenRows(1);
  } else if (!HDR_OK_[name]) {                       // add any new columns to sheets created by an older version
    const want = SHEETS[name];
    if (hdrCache_()[name] !== want.join()) {         // checked in the last 6 h for these exact columns → skip the extra read
      const have = sh.getRange(1, 1, 1, want.length).getValues()[0];
      if (have.join() !== want.join()) {
        sh.getRange(1, 1, sh.getMaxRows(), want.length).setNumberFormat('@');
        sh.getRange(1, 1, 1, want.length).setValues([want]).setFontWeight('bold');
      }
      HDR_CACHE_[name] = want.join();
      try { CacheService.getScriptCache().put('hdr_ok', JSON.stringify(HDR_CACHE_), 21600); } catch (e) { /* only a speed-up */ }
    }
    HDR_OK_[name] = true;
  }
  return sh;
}
const HDR_OK_ = {};
let HDR_CACHE_ = null;
function hdrCache_() {
  if (!HDR_CACHE_) { try { HDR_CACHE_ = JSON.parse(CacheService.getScriptCache().get('hdr_ok') || '{}'); } catch (e) { HDR_CACHE_ = {}; } }
  return HDR_CACHE_;
}
function writeAll_(name, objs) {
  const sh = sheet_(name), h = SHEETS[name], n = sh.getLastRow();
  if (n > 1) sh.getRange(2, 1, n - 1, h.length).clearContent();
  if (!objs.length) return;
  if (sh.getMaxRows() < objs.length + 1) sh.insertRowsAfter(sh.getMaxRows(), objs.length + 1 - sh.getMaxRows());
  sh.getRange(2, 1, objs.length, h.length).setNumberFormat('@').setValues(objs.map(o => h.map(k => o[k] === undefined || o[k] === null ? '' : o[k])));
}
const TIME_FIELDS_ = ['start', 'end', 'inT', 'outT'];   // HH:mm fields Sheets sometimes auto-converts to a Date (date portion is the bogus 1899-12-30 time epoch — discard it, keep only the time)
const DATE_FIELDS_ = ['effective', 'checkBy', 'date', 'doj'];   // plain yyyy-MM-dd fields Sheets sometimes auto-converts to a Date — keep only the date, no time/offset (fixes shift-planner dates showing as blank/'—')
// A sign-in used to read the whole Punches tab 5 times and ~25 tabs in all, each a full sheet read. Within one call
// each tab is now read once and remembered, until something writes to it (sheet_) or a script lock is taken
// (waitLock_), when it is read fresh. Callers get their own copies of the rows, so changing one never leaks.
let RC_ = {}, RC_DIRTY_ = {};
function resetRowCache_() { RC_ = {}; RC_DIRTY_ = {}; }
function waitLock_(lock, ms) { lock.waitLock(ms); RC_ = {}; }
function rows_(name) {
  if (!RC_DIRTY_[name] && RC_[name]) return RC_[name].map(o => Object.assign({}, o));
  const out = readRows_(name);
  if (!RC_DIRTY_[name]) RC_[name] = out.map(o => Object.assign({}, o));
  return out;
}
function readRows_(name) {
  const sh = sheetRaw_(name); const n = sh.getLastRow();
  if (n < 2) return [];
  const h = SHEETS[name];
  return sh.getRange(2, 1, n - 1, h.length).getValues().map(v => {
    const o = {}; h.forEach((k, i) => {
      o[k] = v[i] instanceof Date ? (k === 'month' ? Utilities.formatDate(v[i], TZ, 'yyyy-MM') : DATE_FIELDS_.indexOf(k) >= 0 ? Utilities.formatDate(v[i], TZ, 'yyyy-MM-dd') : TIME_FIELDS_.indexOf(k) >= 0 ? Utilities.formatDate(v[i], TZ, 'HH:mm') : iso_(v[i])) : v[i];
    }); return o;
  });
}
function appendObj_(name, obj) { sheet_(name).appendRow(SHEETS[name].map(k => obj[k] === undefined ? '' : obj[k])); }
function updateObj_(name, idx, obj) {
  const sh = sheet_(name); const h = SHEETS[name];
  Object.keys(obj).forEach(k => { const c = h.indexOf(k); if (c >= 0) sh.getRange(idx + 2, c + 1).setValue(obj[k]); });
}
function config_() {
  const c = Object.assign({}, DEFAULT_CONFIG);
  rows_('Config').forEach(r => { c[r.key] = isNaN(Number(r.value)) ? r.value : Number(r.value); });
  return c;
}
function audit_(user, action, detail) { sheet_('Audit').appendRow([iso_(new Date()), user, action, String(detail).slice(0, 2000)]); }
function hash_(s, salt) {
  const d = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + '|' + s, Utilities.Charset.UTF_8);
  return 'h' + d.map(b => ('0' + (b & 255).toString(16)).slice(-2)).join('');   // 'h' prefix keeps Sheets from reading it as a number
}
function newPin_() {
  let pin; do { pin = String(Math.floor(1000 + Math.random() * 9000)); } while (/^(\d)\1{3}$/.test(pin) || '0123456789'.indexOf(pin) >= 0 || '9876543210'.indexOf(pin) >= 0);
  return pin;
}
function iso_(d) { return Utilities.formatDate(d, TZ, "yyyy-MM-dd'T'HH:mm:ss'+05:30'"); }
function num_(v) { const n = Number(v); return v === null || v === undefined || v === '' || !isFinite(n) ? null : n; }
function truthy_(v) { return v === true || v === 'Yes' || v === 'TRUE' || v === 'true'; }
function haversine_(lat1, lng1, lat2, lng2) {
  const R = 6371000, r = Math.PI / 180, dLat = (lat2 - lat1) * r, dLng = (lng2 - lng1) * r;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// Kept from the field test so the old test page keeps logging
function logTest(p) { return { result: 'Field test retired — use the live app' }; }


/* ============================== EMPLOYEE PORTAL ============================== */
// Staff sign in with WAFF number + PIN and see their own attendance, pay, deductions and details.
// Changes to personal or bank details, and attendance corrections, are sent to the admin as requests.
const PROFILE_KEYS = ['phone', 'altPhone', 'email', 'address', 'emergencyName', 'emergencyPhone', 'bankAcct', 'ifsc', 'acctName'];
function mask_(s) { s = String(s || ''); return s.length > 4 ? '•'.repeat(Math.min(8, s.length - 4)) + s.slice(-4) : s; }
function portal_(p) {
  const emp = checkPin_(p.id, p.pin);
  const v9All = rows_('V9Ref').filter(r => r.empId === emp.id);
  const imp = rows_('ImportedShifts').filter(r => r.empId === emp.id);
  const everyP = rows_('Punches'), allP = everyP.filter(r => r.empId === emp.id);
  const nowM = periodOf_(today_());
  const months = [...new Set(v9All.map(r => r.month).concat(imp.map(r => r.month), allP.map(r => periodOf_(String(r.time).slice(0, 10))), [nowM]))].filter(x => /^\d{4}-\d{2}$/.test(x)).sort();
  // Pay is only shown for months the admin has released; attendance is always shown
  const rel = released_(), paid = v9All.filter(r => rel[r.month]).map(r => r.month).sort();
  // Opens on the current month (where today's punches are); last month's payslip is a tap away on the home screen.
  let month = /^\d{4}-\d{2}$/.test(p.month || '') ? p.month : nowM;
  const open = !!rel[month];
  const pb = periodBounds_(month);
  const start = pb.start - 24 * 3600000, end = pb.end + 24 * 3600000;
  const stores = {}; rows_('Stores').forEach(s => { stores[s.code] = s.name; });
  const prof = { id: emp.id, name: emp.name, branch: emp.branch, branchName: stores[emp.branch] || (emp.branch === 'MGR' ? 'Managers (roaming)' : emp.branch),
    payType: emp.payType, plan: emp.plan, duty: emp.duty, status: emp.status, woEligible: emp.woEligible, woDays: emp.woDays, dailyRate: emp.dailyRate, roaming: emp.roaming,
    phone: emp.phone, altPhone: emp.altPhone, email: emp.email, address: emp.address, emergencyName: emp.emergencyName, emergencyPhone: emp.emergencyPhone,
    bankAcct: mask_(emp.bankAcct), ifsc: emp.ifsc, acctName: emp.acctName, pinSetAt: emp.pinSetAt, hasFace: !!emp.faceDescriptor,
    payHistory: rows_('PayHistory').filter(r => r.empId === emp.id).map(r => Object.assign({ effective: r.effective }, payTerms_(r))) };
  const hist = v9All.filter(r => rel[r.month]).map(r => ({ month: r.month, net: r.net, base: r.base, ot: r.ot, ded: r.ded, add: r.add, days: r.days, hrs: r.hrs, releasedAt: rel[r.month].releasedAt }));
  return { ok: true, month, months, paid, released: open, releasedAt: open ? rel[month].releasedAt : '', periodStart: pb.startDate, periodEnd: pb.endDate, calDays: payrollCalDays_(month), config: config_(), stores, profile: prof, history: hist,
    punches: allP.filter(r => Number(r.epoch) >= start && Number(r.epoch) < end).map(r => ({ punchId: r.punchId, empId: r.empId, type: r.type, time: r.time, epoch: r.epoch, store: r.store, status: r.status, reason: r.reason,
      why: r.status === 'REJECTED' ? whyRejected_(r) : undefined })),
    alerts: alerts_(emp.id),
    talks: (() => { try { return talksFor_(emp.id); } catch (e) { console.warn('complaint talks: ' + e.message); return []; } })(),
    draft: open ? null : draftFor_(emp.id, month),
    importedShifts: imp.filter(r => r.month === month),
    handoverIns: handoverIns_(everyP, allP, start, end),
    deductions: open ? rows_('Deductions').filter(r => r.empId === emp.id && r.month === month).map(r => ({ category: r.category, amount: r.amount, note: r.note, empId: r.empId })) : [],
    additions: open ? rows_('Additions').filter(r => r.empId === emp.id && r.month === month).map(r => ({ category: r.category, amount: r.amount, note: r.note, empId: r.empId })) : [],
    weekOff: open ? rows_('WeekOff').filter(r => r.empId === emp.id && r.month === month) : [],
    v9: open ? v9All.filter(r => r.month === month)[0] || null : null,
    planned: rows_('Shifts').filter(s => s.empId === emp.id && periodOf_(s.date) === month && s.status !== 'CANCELLED').map(s => ({ date: s.date, type: s.type || 'WORK', start: s.start, end: s.end, store: stores[s.store] || s.store, status: s.status })),
    requests: rows_('Requests').filter(r => r.empId === emp.id).slice(-20).reverse().map(r => ({ requestId: r.requestId, kind: r.kind, data: r.data, status: r.status, createdAt: r.createdAt, decisionNote: r.decisionNote }))
  };
}
// The 3 pm handover rule (admin.html applyPmHandoverCap_) cuts an outgoing employee's paid time to 15 min after the
// next shift's IN at the same store. My BWC can't see other people's punches, so send just the start times it needs:
// other staff's shift INs (IN paired with an OUT, counted statuses) from 15:00 to 16:59 at stores and dates where this
// employee has punches. No names or IDs.
function handoverIns_(everyP, mine, from, to) {
  const COUNT = ['ACCEPTED', 'APPROVED', 'MANUAL'], inWin = r => Number(r.epoch) >= from && Number(r.epoch) < to;
  const dates = {}, stores = {}; mine.filter(inWin).forEach(r => { dates[String(r.time).slice(0, 10)] = 1; stores[r.store] = 1; });
  const me = mine.length ? mine[0].empId : '', by = {};
  everyP.forEach(r => { if (r.empId !== me && !isTest_(r.empId) && COUNT.indexOf(r.status) >= 0 && inWin(r)) (by[r.empId] = by[r.empId] || []).push(r); });
  const out = [];
  Object.keys(by).forEach(id => {
    let open = null;
    by[id].sort((a, b) => Number(a.epoch) - Number(b.epoch)).forEach(r => {
      if (r.type === 'IN') { open = r; return; }
      if (open && Number(r.epoch) - Number(open.epoch) <= OPEN_SHIFT_MAX_H * 3600000) {
        const d = String(open.time).slice(0, 10), hm = String(open.time).slice(11, 16);
        if (dates[d] && stores[open.store] && hm >= '15:00' && hm < '17:00') out.push({ store: open.store, date: d, in: hm });
      }
      open = null;
    });
  });
  return out;
}
function staffRequest_(p) {
  const emp = checkPin_(p.id, p.pin);
  const d = p.data || {}; let clean = {};
  if (p.kind === 'PROFILE') {
    PROFILE_KEYS.forEach(k => { if (d[k] !== undefined && String(d[k]).trim() !== '') clean[k] = String(d[k]).trim().slice(0, 200); });
    if (!Object.keys(clean).length) throw new Error('Nothing to change');
    ['phone', 'altPhone', 'emergencyPhone'].forEach(k => { if (clean[k] !== undefined) { clean[k] = clean[k].replace(/\D/g, '').slice(-10); if (clean[k].length !== 10) throw new Error('Phone numbers must have 10 digits'); } });
    if (clean.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clean.email)) throw new Error('That email address does not look right');
    if (clean.bankAcct !== undefined) { clean.bankAcct = clean.bankAcct.replace(/\s/g, ''); if (!/^\d{9,18}$/.test(clean.bankAcct)) throw new Error('Bank account number must be 9 to 18 digits'); }
    if (clean.ifsc !== undefined) { clean.ifsc = clean.ifsc.toUpperCase(); if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(clean.ifsc)) throw new Error('IFSC must look like SBIN0001234'); }
  } else if (p.kind === 'CORRECTION') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d.date || '')) throw new Error('Pick the date');
    if (!/^\d{2}:\d{2}$/.test(d.inT || '') || !/^\d{2}:\d{2}$/.test(d.outT || '')) throw new Error('Enter the start and end time');
    if (String(d.reason || '').trim().length < 5) throw new Error('Tell your manager what happened (at least a few words)');
    if (d.date > today_() || d.date < addDays_(today_(), -45)) throw new Error('You can correct days in the last 45 days only');
    clean = { date: d.date, inT: d.inT, outT: d.outT, reason: String(d.reason).trim().slice(0, 300) };
  } else if (p.kind === 'MISSED_PUNCHOUT') {
    const mp = missedPunch_(emp.id);
    if (!mp) throw new Error('Nothing to report — you have no missed punch-out right now');
    if (!/^\d{2}:\d{2}$/.test(d.outT || '')) throw new Error('Enter the time you actually left');
    if (String(d.reason || '').trim().length < 5) throw new Error('Tell Sarah what happened (a few words)');
    clean = { punchId: mp.punchId, date: mp.time.slice(0, 10), inTime: mp.time, outT: d.outT, reason: String(d.reason).trim().slice(0, 300) };
  } else if (p.kind === 'FACE_RESET') {
    if (!emp.faceDescriptor) throw new Error('You have no reference photo on file yet — just punch in, it will be saved automatically');
    if (String(d.reason || '').trim().length < 5) throw new Error('Tell Sarah what happened (a few words)');
    clean = { reason: String(d.reason).trim().slice(0, 300) };
  } else if (p.kind === 'PETTY_CASH') {
    if (emp.roaming !== 'Yes') throw new Error('Only managers can submit a petty cash expense');
    const mine = mgrStores_(emp);
    if (!mine.length) throw new Error('No stores assigned to you yet — ask the admin.');
    const store = String(d.store || '').trim().toUpperCase();
    if (mine.indexOf(store) < 0) throw new Error('Pick one of your assigned stores');
    const amount = num_(d.amount);
    if (amount === null || amount <= 0 || amount > 50000) throw new Error('Enter a valid amount, up to ₹50,000');
    if (!String(d.category || '').trim()) throw new Error('Pick a category');
    if (String(d.note || '').trim().length < 3) throw new Error('Describe what this expense was for');
    const photos = (Array.isArray(d.photos) ? d.photos : []).slice(0, 3);
    if (!photos.length) throw new Error('Attach at least one invoice photo');
    const folder = folder_(folder_(DriveApp.getRootFolder(), PETTYCASH_ROOT), store);
    const stamp = Utilities.formatDate(new Date(), TZ, 'yyyyMMdd_HHmmss');
    const photoIds = photos.map((ph, idx) => {
      if (!ph || String(ph).indexOf('data:image/jpeg;base64,') !== 0) throw new Error('Invoice photo ' + (idx + 1) + ' is not a valid photo');
      const bytes = Utilities.base64Decode(ph.split(',')[1]);
      if (bytes.length > 1.5 * 1024 * 1024) throw new Error('Invoice photo ' + (idx + 1) + ' is too large');
      return folder.createFile(Utilities.newBlob(bytes, 'image/jpeg', store + '_' + stamp + '_' + (idx + 1) + '.jpg')).getId();
    });
    clean = { store, date: today_(), category: String(d.category).trim().slice(0, 60), amount, note: String(d.note).trim().slice(0, 300), photoIds };
  } else if (p.kind === 'PAY_QUERY') {
    const month = String(d.month || '');
    if (!/^\d{4}-\d{2}$/.test(month)) throw new Error('Pick the month');
    if (!released_()[month] && !rows_('PayDrafts').some(r => r.month === month && r.empId === emp.id)) throw new Error('There is no draft or payslip for ' + monthName_(month) + ' yet');
    if (d.date && !/^\d{4}-\d{2}-\d{2}$/.test(d.date)) throw new Error('Pick a valid date');
    if (String(d.note || '').trim().length < 5) throw new Error('Tell HR what looks wrong (a few words)');
    clean = { month, topic: PAY_TOPICS_[d.topic] ? d.topic : 'OTHER', date: d.date || '', note: String(d.note).trim().slice(0, 500) };
  } else throw new Error('Unknown request');
  if (p.kind === 'MISSED_PUNCHOUT' && rows_('Requests').some(r => r.empId === emp.id && r.kind === 'MISSED_PUNCHOUT' && r.status === 'PENDING'))
    throw new Error('You already have a missed punch-out waiting for approval');
  if (p.kind === 'FACE_RESET' && rows_('Requests').some(r => r.empId === emp.id && r.kind === 'FACE_RESET' && r.status === 'PENDING'))
    throw new Error('You already asked Sarah to reset your face photo — wait for her to review it');
  const pend = rows_('Requests').filter(r => r.empId === emp.id && r.status === 'PENDING');
  if (pend.length >= 10) throw new Error('You already have 10 requests waiting. Ask your manager to review them first.');
  const requestId = 'Q' + Date.now().toString(36).toUpperCase() + Math.floor(Math.random() * 1296).toString(36).toUpperCase();
  appendObj_('Requests', { requestId, empId: emp.id, name: emp.name, kind: p.kind, data: JSON.stringify(clean), status: 'PENDING', createdAt: iso_(new Date()) });
  audit_(emp.id, 'staffRequest', p.kind + ' ' + JSON.stringify(clean).replace(/"bankAcct":"\d+"/, '"bankAcct":"…"'));
  return { ok: true, requestId };
}
function staffPin_(p) {
  const emp = checkPin_(p.id, p.pin);
  const np = String(p.newPin || '');
  if (!/^\d{4}$/.test(np)) throw new Error('New PIN must be 4 digits');
  if (np === String(p.pin)) throw new Error('New PIN must be different from the old one');
  if (/^(\d)\1{3}$/.test(np) || '0123456789'.indexOf(np) >= 0 || '9876543210'.indexOf(np) >= 0) throw new Error('Pick a PIN that is harder to guess');
  const all = rows_('Employees'); const i = all.findIndex(r => r.id === emp.id);
  const salt = Utilities.getUuid();
  updateObj_('Employees', i, { pinHash: hash_(np, salt), pinSalt: salt, pinSetAt: iso_(new Date()) });
  audit_(emp.id, 'staffPin', 'changed own PIN');
  return { ok: true };
}
function reviewRequest_(p) {
  const who = auth_(p, true);
  const all = rows_('Requests'); const i = all.findIndex(r => r.requestId === p.requestId);
  if (i < 0) throw new Error('Request not found');
  const q = all[i]; if (q.status !== 'PENDING') throw new Error('Already ' + q.status.toLowerCase());
  if ((q.kind === 'MISSED_PUNCHOUT' || q.kind === 'PETTY_CASH' || q.kind === 'FACE_RESET' || q.kind === 'PROFILE') && who.role !== 'hr')
    throw new Error('Only Sarah (HR admin) can review a ' + (q.kind === 'PETTY_CASH' ? 'petty cash expense' : q.kind === 'FACE_RESET' ? 'face photo reset' : q.kind === 'PROFILE' ? 'details update' : 'missed punch-out'));
  const ok = p.decision === 'APPROVE'; const d = JSON.parse(q.data || '{}');
  // Staff often pick AM for PM (or the other way) on the phone's time picker. HR can approve with corrected times
  // (p.inT / p.outT, "HH:mm"); the request keeps what staff typed in d.was, and the employee sees the change in the note.
  let fixedNote = '';
  if (ok && (q.kind === 'CORRECTION' || q.kind === 'MISSED_PUNCHOUT') && (p.inT || p.outT)) {
    const hm = v => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v || ''));
    if ((p.inT && !hm(p.inT)) || (p.outT && !hm(p.outT))) throw new Error('Times must be HH:MM');
    if (p.inT && q.kind !== 'CORRECTION') throw new Error('Only the finish time can be changed on a missed punch-out');
    const was = { inT: q.kind === 'CORRECTION' ? d.inT : String(d.inTime || '').slice(11, 16), outT: d.outT };
    if (p.inT && p.inT !== d.inT) d.inT = p.inT;
    if (p.outT && p.outT !== d.outT) d.outT = p.outT;
    const now = { inT: q.kind === 'CORRECTION' ? d.inT : was.inT, outT: d.outT };
    if (now.inT !== was.inT || now.outT !== was.outT) {
      d.was = was; d.fixedBy = who.user;
      q.data = JSON.stringify(d);
      fixedNote = 'Times changed from ' + was.inT + '–' + was.outT + ' to ' + now.inT + '–' + now.outT + '. ';
    }
  }
  if (q.kind === 'PAY_QUERY' && !String(p.note || '').trim()) throw new Error('Write a reply to the employee — they see it in My BWC');
  if (ok && q.kind === 'PROFILE') {
    const emps = rows_('Employees'); const k = emps.findIndex(r => r.id === q.empId);
    if (k < 0) throw new Error('Employee not found');
    const upd = {}; PROFILE_KEYS.forEach(f => { if (d[f] !== undefined) upd[f] = d[f]; });
    updateObj_('Employees', k, Object.assign(upd, { updatedAt: iso_(new Date()), updatedBy: who.user }));
  }
  // Approving a correction / missed punch-out used to ADD manual punches on top of the wrong ones, so the
  // pairing mixed old and new and the day often still showed 0 h. Now the wrong punches in that window are
  // superseded first (status REJECTED with a note naming the request and their old status — reversible),
  // then the manual punches are added. See correctionWindow_ for exactly which punches are replaced.
  if (ok && (q.kind === 'CORRECTION' || q.kind === 'MISSED_PUNCHOUT')) {
    const w = correctionWindow_(q);
    if (w.long) throw new Error('This works out to a ' + ((w.outEp - w.inEp) / 3600000).toFixed(1) + ' h shift (' + iso_(new Date(w.inEp)).slice(5, 16).replace('T', ' ') + ' → ' +
      iso_(new Date(w.outEp)).slice(5, 16).replace('T', ' ') + ') — probably an AM/PM mistake. Correct the times on the request and approve again.');
    const lock = LockService.getScriptLock(); waitLock_(lock, 20000);
    try {
      if (q.kind === 'CORRECTION') supersedePunches_(q.empId, w.from, w.to, w.keep, 'Superseded by ' + q.kind + ' ' + q.requestId, who.user);
      if (q.kind === 'CORRECTION') {
        const note = 'Staff correction ' + q.requestId + ': ' + d.reason;
        addManualPunch_({ token: p.token, empId: q.empId, type: 'IN', time: iso_(new Date(w.inEp)), note, store: p.store, skipIfDuplicate: true });
        addManualPunch_({ token: p.token, empId: q.empId, type: 'OUT', time: iso_(new Date(w.outEp)), note, store: p.store, skipIfDuplicate: true });
      } else {
        addManualPunch_({ token: p.token, empId: q.empId, type: 'OUT', time: iso_(new Date(w.outEp)), note: 'Missed punch-out ' + q.requestId + ': ' + d.reason, store: p.store, skipIfDuplicate: true });
      }
    } finally { lock.releaseLock(); }
  }
  // Approving clears the stored face reference — Sarah's approval is the supervision this needs, the same
  // way enrollFace_ (manager present, live capture) is supervised. The employee self-enrolls again on their
  // next punch, now through the quality-gated capture, not a fresh unsupervised one.
  if (ok && q.kind === 'FACE_RESET') {
    const emps = rows_('Employees'); const k = emps.findIndex(r => r.id === q.empId);
    if (k < 0) throw new Error('Employee not found');
    updateObj_('Employees', k, { faceDescriptor: '', faceEnrolledAt: '', faceEnrolledBy: '', faceSelfieId: '' });
  }
  updateObj_('Requests', i, Object.assign({ status: ok ? 'APPROVED' : 'REJECTED', decidedBy: who.user, decidedAt: iso_(new Date()), decisionNote: fixedNote + String(p.note || '') },
    fixedNote ? { data: q.data } : {}));
  audit_(who.user, 'reviewRequest', q.requestId + ' ' + (ok ? 'APPROVED' : 'REJECTED') + (fixedNote ? ' · ' + fixedNote : ''));
  return { ok: true };
}
// Approves every PENDING FACE_RESET request in one shot — same effect per request as the FACE_RESET
// branch of reviewRequest_ above (clears the stored face reference so the employee re-enrolls through
// the quality-gated capture), just without clicking Approve one at a time. Scoped to FACE_RESET only —
// MISSED_PUNCHOUT and PETTY_CASH still go through reviewRequest_ individually. Same HR-only gate as the
// single-request review, since bulk doesn't relax who may clear a face reference.
function bulkApproveFaceResets_(p) {
  const who = auth_(p, 'hr');
  const all = rows_('Requests'); const emps = rows_('Employees');
  const hits = [];
  all.forEach((r, i) => { if (r.kind === 'FACE_RESET' && r.status === 'PENDING') hits.push(i); });
  hits.forEach(i => {
    const q = all[i]; const k = emps.findIndex(e => e.id === q.empId);
    if (k >= 0) updateObj_('Employees', k, { faceDescriptor: '', faceEnrolledAt: '', faceEnrolledBy: '', faceSelfieId: '' });
    updateObj_('Requests', i, { status: 'APPROVED', decidedBy: who.user, decidedAt: iso_(new Date()), decisionNote: 'Bulk approved' });
  });
  audit_(who.user, 'bulkApproveFaceResets', hits.length + ' requests: ' + hits.map(i => all[i].requestId).join(', '));
  return { ok: true, count: hits.length, requestIds: hits.map(i => all[i].requestId) };
}
// One-time load of bank details from the payroll workbook (admin only)
function setBank_(p) {
  const who = auth_(p, true);
  const emps = rows_('Employees'); let n = 0;
  (p.rows || []).forEach(r => { const k = emps.findIndex(e => e.id === r.id); if (k < 0) return;
    let ch = false; if (r.bankAcct && !emps[k].bankAcct) { emps[k].bankAcct = String(r.bankAcct); ch = true; } if (r.ifsc && !emps[k].ifsc) { emps[k].ifsc = String(r.ifsc); ch = true; }
    if (ch) n++; });
  if (n) writeAll_('Employees', emps);
  audit_(who.user, 'setBank', n + ' employees');
  return { ok: true, updated: n };
}

/* ============================== TEST ACCOUNT ============================== */
// WAFF-900..999 are test accounts: they sign in, punch and see My BWC like anyone else,
// but are filtered out of the admin dashboard, payroll, exports and the manager planner.
function isTest_(id) { return /^WAFF-9\d\d$/.test(String(id || '').trim().toUpperCase()); }
function appendMany_(name, objs) {
  if (!objs.length) return;
  const sh = sheet_(name), h = SHEETS[name];
  sh.getRange(sh.getLastRow() + 1, 1, objs.length, h.length).setValues(objs.map(o => h.map(k => o[k] === undefined || o[k] === null ? '' : o[k])));
}
function dropRows_(name, keep) {   // delete matching rows bottom-up, leaving every other row untouched
  const sh = sheet_(name), all = rows_(name); let n = 0;
  for (let i = all.length - 1; i >= 0; i--) if (!keep(all[i])) { sh.deleteRow(i + 2); n++; }
  return n;
}
// Creates (or wipes and re-creates) the test employee with a month of sample attendance, two planned shifts,
// a deduction and an addition, so every screen of My BWC has something to show.
function testAccount_(p) {
  const who = auth_(p, true);
  const id = 'WAFF-901', pin = /^\d{4}$/.test(p.pin || '') ? p.pin : '2468';
  const lock = LockService.getScriptLock(); waitLock_(lock, 30000);
  try {
    const stores = rows_('Stores').filter(s => s.active !== 'No' && s.lat !== '');
    const branch = (stores[0] || rows_('Stores')[0] || { code: 'TEST' }).code;
    const salt = Utilities.getUuid(), now = iso_(new Date());
    const fields = { name: 'Test Employee', branch, payType: 'HOURLY', plan: 15000, duty: 9, status: 'Active', woEligible: 'Yes', roaming: 'No', woDays: 4, dailyRate: 0, mgrStores: '',
      pinHash: hash_(pin, salt), pinSalt: salt, pinSetAt: now, updatedAt: now, updatedBy: who.user,
      phone: '9000000901', altPhone: '', email: 'test.employee@example.com', address: 'Test address, Chennai', emergencyName: 'Test Contact', emergencyPhone: '9000000902',
      bankAcct: '000111222901', ifsc: 'SBIN0000001', acctName: 'Test Employee' };
    const emps = rows_('Employees'), i = emps.findIndex(e => e.id === id);
    if (i < 0) appendObj_('Employees', Object.assign({ id }, fields)); else updateObj_('Employees', i, fields);
    CacheService.getScriptCache().remove('fail_' + id);
    const gone = {};
    ['Punches', 'Shifts', 'Requests', 'Deductions', 'Additions', 'WeekOff'].forEach(n => { gone[n] = dropRows_(n, r => !isTest_(r.empId)); });

    // sample attendance: 1st of this month up to yesterday, Tuesdays off, one absence, a late start and two long (overtime) days
    const today = today_(), month = today.slice(0, 7), punches = []; let k = 0;
    for (let d = month + '-01'; d < today; d = addDays_(d, 1)) {
      const dow = new Date(d + 'T12:00:00+05:30').getDay(), day = Number(d.slice(8));
      if (dow === 2 || day === 6) continue;
      const inT = day === 3 ? '10:42' : '09:5' + (day % 10 > 4 ? 8 : 4), outT = (day === 8 || day === 11) ? '21:35' : '19:0' + (day % 7);
      [['IN', inT], ['OUT', outT]].forEach(([type, t]) => { const at = new Date(d + 'T' + t + ':00+05:30');
        punches.push({ punchId: 'T' + Date.now().toString(36).toUpperCase() + (k++), empId: id, name: fields.name, type, time: iso_(at), epoch: at.getTime(), lat: '', lng: '', accuracyM: '',
          store: branch, distanceM: '', status: day === 9 && type === 'OUT' ? 'MANUAL' : 'ACCEPTED', reason: day === 9 && type === 'OUT' ? 'Added by ' + who.user : 'Test data',
          selfieId: '', pairedIn: '', device: 'test', reviewedBy: '', reviewedAt: '', reviewNote: '', liveness: '', selfieHash: '' }); });
    }
    appendMany_('Punches', punches);
    const shifts = [1, 2].map((n, j) => ({ shiftId: 'ST' + Date.now().toString(36).toUpperCase() + j, store: branch, empId: id, name: fields.name, date: addDays_(today, n),
      start: '10:00', end: '19:00', hours: 9, note: 'Test shift', status: j ? 'ACCEPTED' : 'PENDING', feedback: '', plannedBy: who.user + ' (test)', plannedAt: now, respondedAt: j ? now : '', updatedAt: now, notifiedAt: '' }));
    appendMany_('Shifts', shifts);
    appendObj_('Deductions', { rowId: 'RT' + Date.now().toString(36).toUpperCase(), empId: id, month, category: 'Advance', amount: 500, note: 'Test advance', addedBy: who.user, addedAt: now });
    appendObj_('Additions', { rowId: 'RT' + Date.now().toString(36).toUpperCase() + 'A', empId: id, month, category: 'Incentive', amount: 300, note: 'Test incentive', addedBy: who.user, addedAt: now });
    audit_(who.user, 'testAccount', id + ' reset: ' + punches.length + ' punches, ' + shifts.length + ' shifts; removed ' + JSON.stringify(gone));
    return { ok: true, id, pin, branch, punches: punches.length, shifts: shifts.length, removed: gone };
  } finally { lock.releaseLock(); }
}

/* ============================== PAYSLIP RELEASE ============================== */
// Staff see a month's pay in My BWC only after the admin releases it. A month imported from the payroll
// workbook already has its figures; for a month run in this app, the admin page sends its computed rows,
// which are frozen here so later edits do not change a payslip that staff have already seen.
function released_() { const o = {}; rows_('Releases').forEach(r => { if (r.month) o[r.month] = r; }); return o; }
// Share (or re-share, or withdraw) draft payslips for a closed, unreleased month: staff see these figures in My BWC as
// "Draft — not final" and can send a pay query. p.rows: the admin Payroll figures, as for releaseMonth_, plus `detail`.
function shareDraft_(p) {
  const who = auth_(p, true);
  const month = String(p.month || '');
  if (!/^\d{4}-\d{2}$/.test(month)) throw new Error('Month is required');
  if (released_()[month]) throw new Error(monthName_(month) + ' payslips are already released');
  const lock = LockService.getScriptLock(); waitLock_(lock, 30000);
  try {
    const had = rows_('DraftShares').some(r => r.month === month);
    if (p.withdraw) {
      writeAll_('PayDrafts', rows_('PayDrafts').filter(r => r.month !== month));
      writeAll_('DraftShares', rows_('DraftShares').filter(r => r.month !== month));
      audit_(who.user, 'withdrawDraft', month);
      return { ok: true, withdrawn: true };
    }
    if (month >= periodOf_(today_())) throw new Error('Share the draft after the month ends');
    const checkBy = /^\d{4}-\d{2}-\d{2}$/.test(p.checkBy || '') ? p.checkBy : addDays_(today_(), 3);
    if (checkBy < today_()) throw new Error('The check-by date is in the past');
    const rows = (Array.isArray(p.rows) ? p.rows : []).filter(r => /^WAFF-\d{3,}$/.test(String(r.empId || '')) && !isTest_(r.empId));
    if (!rows.length) throw new Error('No payroll figures for ' + month + ' — open the month in Payroll first');
    const at = iso_(new Date()), n = x => Math.round((Number(x) || 0) * 100) / 100;
    writeAll_('PayDrafts', rows_('PayDrafts').filter(r => r.month !== month).concat(rows.map(r => ({ month, empId: r.empId, name: r.name || '', net: n(r.net), base: n(r.base), ot: n(r.ot),
      ded: n(r.ded), add: n(r.add), days: n(r.days), hrs: n(r.hrs), detail: JSON.stringify(r.detail || {}).slice(0, 40000), sharedAt: at }))));
    writeAll_('DraftShares', rows_('DraftShares').filter(r => r.month !== month).concat([{ month, sharedAt: at, sharedBy: who.user, checkBy, count: rows.length, note: String(p.note || '').slice(0, 300) }]));
    audit_(who.user, had ? 'reshareDraft' : 'shareDraft', month + ': ' + rows.length + ' staff, check by ' + checkBy);
    return { ok: true, count: rows.length, checkBy, sharedAt: at };
  } finally { lock.releaseLock(); }
}
function draftFor_(empId, month) {
  const sh = rows_('DraftShares').filter(r => r.month === month)[0]; if (!sh) return null;
  const r = rows_('PayDrafts').filter(x => x.month === month && x.empId === empId)[0]; if (!r) return null;
  let detail = {}; try { detail = JSON.parse(r.detail || '{}'); } catch (e) {}
  return { month, sharedAt: sh.sharedAt, checkBy: sh.checkBy, note: sh.note, net: Number(r.net), base: Number(r.base), ot: Number(r.ot), ded: Number(r.ded), add: Number(r.add),
    days: Number(r.days), hrs: Number(r.hrs), detail };
}

function releaseMonth_(p) {
  const who = auth_(p, true);
  const month = String(p.month || '');
  if (!/^\d{4}-\d{2}$/.test(month)) throw new Error('Month is required');
  const lock = LockService.getScriptLock(); waitLock_(lock, 30000);
  try {
    const rel = rows_('Releases'), i = rel.findIndex(r => r.month === month);
    if (p.release === false) {
      if (i < 0) throw new Error(month + ' is not released');
      sheet_('Releases').deleteRow(i + 2);
      const gone = dropRows_('V9Ref', r => !(r.month === month && r.source === 'APP'));   // app snapshots are re-taken on the next release
      audit_(who.user, 'withdrawRelease', month + (gone ? ' (' + gone + ' app payslips cleared)' : ''));
      return { ok: true, month, released: false };
    }
    if (i >= 0) throw new Error(month + ' is already released');
    let have = rows_('V9Ref').filter(r => r.month === month).length;
    if (!have && !p.ackOpen) {
      // Hours still waiting on HR are left out of an app payslip for good once it is released — make that a conscious choice.
      const flagged = rows_('Punches').filter(r => r.status === 'FLAGGED' && !isTest_(r.empId) && periodOf_(String(r.time).slice(0, 10)) === month).length;
      const reqs = rows_('Requests').filter(r => r.status === 'PENDING' && !isTest_(r.empId) && (r.kind === 'CORRECTION' || r.kind === 'MISSED_PUNCHOUT') &&
        periodOf_(String((JSON.parse(r.data || '{}').date) || '')) === month).length;
      const qs = rows_('Requests').filter(r => r.status === 'PENDING' && !isTest_(r.empId) && r.kind === 'PAY_QUERY' && JSON.parse(r.data || '{}').month === month).length;
      if (flagged || reqs || qs) throw new Error(month + ' still has ' + flagged + ' flagged punch(es), ' + reqs + ' pending correction request(s) and ' + qs + ' unanswered pay quer' + (qs === 1 ? 'y' : 'ies') + '. Review them first, or confirm you want to release anyway.');
    }
    if (!have) {
      const rows = (Array.isArray(p.rows) ? p.rows : []).filter(r => /^WAFF-\d{3,}$/.test(String(r.empId || '')) && !isTest_(r.empId));
      if (!rows.length) throw new Error('No payroll figures for ' + month + ' — open the month in Payroll first');
      appendMany_('V9Ref', rows.map(r => ({ empId: r.empId, month, net: Number(r.net) || 0, base: Number(r.base) || 0, ot: Number(r.ot) || 0, ded: Number(r.ded) || 0, add: Number(r.add) || 0,
        days: Number(r.days) || 0, hrs: Number(r.hrs) || 0, name: r.name || '', branch: r.branch || '', payType: r.payType || '', plan: r.plan == null ? '' : r.plan, duty: r.duty == null ? '' : r.duty,
        status: r.status || '', woEligible: r.woEligible || '', woDays: r.woDays == null ? '' : r.woDays, dailyRate: r.dailyRate == null ? '' : r.dailyRate, source: 'APP' })));
      have = rows.length;
    }
    appendObj_('Releases', { month, releasedBy: who.user, releasedAt: iso_(new Date()), note: String(p.note || '').slice(0, 200) });
    audit_(who.user, 'releaseMonth', month + ' · ' + have + ' payslips');
    return { ok: true, month, released: true, payslips: have };
  } finally { lock.releaseLock(); }
}

/* ============================== COMPLAINTS (AI intake) ============================== */
// Conversational HR intake: the employee chats with an AI interviewer (Claude) until it has gathered
// enough to write a structured summary, the employee reviews that summary and explicitly confirms
// before anything reaches Sarah - the AI never sends anything on its own. Needs a Script property
// named ANTHROPIC_API_KEY (Project Settings -> Script properties); without it, complaintTurn_ fails
// fast with a clear error instead of silently losing the employee's message.
const COMPLAINT_SYSTEM_PROMPT = [
'You are an HR intake assistant for The Belgian Waffle Cafe, a small chain of waffle cafes in Chennai.',
'An employee is reporting a workplace concern to you before it reaches Sarah, the HR admin.',
'Interview them like a careful, empathetic HR intern would: ask ONE short question at a time, in plain',
'English (the employee may reply in Tamil or Tanglish - understand it, but keep asking in English unless',
'they switch first). Gather, over the conversation: what happened, when and where, who else was involved',
'(names or roles), whether it is ongoing or a one-off, how it has affected them, and what outcome they want.',
'Do not give HR/legal/disciplinary advice, do not promise any outcome, do not say what Sarah will decide.',
'If the employee describes anything suggesting immediate physical danger or safety risk, gently tell them',
'to also call or visit Sarah or a manager directly right now, in addition to continuing here.',
'Once you have enough to write a clear, fair summary (usually after 3-6 exchanges, never drag it out), stop',
'asking questions and produce the final summary instead.',
'Respond with ONLY a single JSON object, no other text, matching exactly one of these two shapes:',
'{"type":"question","text":"<your next question, 1-2 sentences>"}',
'or',
'{"type":"summary","text":"<one short sentence telling the employee you have what you need and asking them to review below>",',
'"summary":{"category":"<short category e.g. Scheduling, Pay, Harassment, Manager conduct, Safety, Equipment, Other>",',
'"urgency":"<Low|Medium|High>","description":"<2-4 sentence neutral factual summary of what happened>",',
'"peopleInvolved":"<names/roles mentioned, or Not specified>","desiredOutcome":"<what the employee wants, or Not specified>"}}'
].join('\n');
function anthropicKey_() {
const k = PropertiesService.getScriptProperties().getProperty('ANTHROPIC_API_KEY');
if (!k) throw new Error('Complaint chat is not set up yet - ask Sarah to add the ANTHROPIC_API_KEY script property.');
return k;
}
function complaintTurn_(p) {
const emp = checkPin_(p.id, p.pin);
const msg = String(p.message || '').trim().slice(0, 2000);
if (!msg) throw new Error('Say something first');
const history = (Array.isArray(p.history) ? p.history : []).slice(-40)
.filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
.map(m => ({ role: m.role, content: String(m.content).slice(0, 4000) }));
const messages = history.concat([{ role: 'user', content: msg }]);
const resp = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
method: 'post', muteHttpExceptions: true,
headers: { 'x-api-key': anthropicKey_(), 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
payload: JSON.stringify({ model: 'claude-haiku-5-5', max_tokens: 500, system: COMPLAINT_SYSTEM_PROMPT, messages: messages })
});
const code = resp.getResponseCode();
if (code !== 200) throw new Error('Complaint chat is temporarily unavailable (error ' + code + '). Please try again shortly.');
const data = JSON.parse(resp.getContentText());
const textBlock = (data.content || []).find(function(b) { return b && b.type === 'text'; });
  const raw = (textBlock && textBlock.text) || '';
let reply;
try { reply = JSON.parse(raw); } catch (e) { reply = null; }
if (!reply || (reply.type !== 'question' && reply.type !== 'summary') || typeof reply.text !== 'string') {
reply = { type: 'question', text: raw.trim() || 'Sorry, could you say that again?' };
}
return { ok: true, reply: reply, assistantRaw: raw };
}
function complaintSubmit_(p) {
const emp = checkPin_(p.id, p.pin);
const s = p.summary || {};
const description = String(s.description || '').trim();
if (!description) throw new Error('Nothing to submit yet');
const id = 'CMP' + Date.now().toString(36).toUpperCase() + Math.floor(Math.random() * 1296).toString(36).toUpperCase();
appendObj_('Complaints', {
complaintId: id, empId: emp.id, name: emp.name, createdAt: iso_(new Date()),
category: String(s.category || 'Other').slice(0, 60), urgency: /^(Low|Medium|High)$/.test(s.urgency) ? s.urgency : 'Medium',
summary: description.slice(0, 2000), peopleInvolved: String(s.peopleInvolved || '').slice(0, 300),
desiredOutcome: String(s.desiredOutcome || '').slice(0, 500),
transcript: JSON.stringify((Array.isArray(p.history) ? p.history : []).slice(-60)),
status: 'OPEN', resolvedAt: '', resolvedBy: '', resolutionNote: ''
});
audit_(emp.id, 'complaintSubmit', id + ' ' + emp.name + ' - ' + (s.category || ''));
return { ok: true, complaintId: id };
}
function complaints_(p) {
auth_(p, 'hr');
return { ok: true, complaints: rows_('Complaints').sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))) };
}
function resolveComplaint_(p) {
const who = auth_(p, 'hr');
const all = rows_('Complaints'); const i = all.findIndex(c => c.complaintId === p.complaintId);
if (i < 0) throw new Error('Complaint not found');
updateObj_('Complaints', i, { status: 'RESOLVED', resolvedAt: iso_(new Date()), resolvedBy: who.user, resolutionNote: String(p.note || '').slice(0, 1000) });
audit_(who.user, 'resolveComplaint', p.complaintId);
return { ok: true };
}

/* ----- Live AI read of the open-complaints queue, for HR's dashboard (admin.html) ----- */
const COMPLAINT_ANALYSIS_SYSTEM_PROMPT = [
'You help Sarah, the HR admin at The Belgian Waffle Cafe, triage a list of open employee complaints.',
'You will receive a JSON array of complaints, each with: id, category, urgency, summary, peopleInvolved,',
'desiredOutcome, createdAt. Read all of them together and produce ONE analysis, not a per-complaint reply.',
'Look specifically for: the same person/store/manager named in more than one complaint, a category or issue',
'repeating across complaints, anything High urgency or that has sat open a long time, and anything that reads',
'as more serious than its own urgency tag suggests. Be concrete - name the people, stores or complaint ids you',
'mean, do not speak in vague generalities. If nothing notable connects the complaints, say so plainly.',
'Respond with ONLY a single JSON object, no other text, in exactly this shape:',
'{"overview":"<1-2 sentence plain-English read of the queue as a whole>",',
'"patterns":["<short, concrete observation>", ...],',
'"priority":[{"id":"<complaintId>","why":"<short reason this one needs attention first>"}, ...],',
'"recommendations":["<short, concrete next step Sarah could take>", ...]}',
'Keep every string short (one sentence). Omit patterns/priority/recommendations entries you have nothing real to say for - prefer empty arrays over filler.'
].join('\n');
function analyzeComplaints_(p) {
auth_(p, 'hr');
const open = rows_('Complaints').filter(c => c.status === 'OPEN');
if (!open.length) return { ok: true, openCount: 0, analysis: null, generatedAt: iso_(new Date()) };
const items = open.map(c => ({ id: c.complaintId, category: c.category, urgency: c.urgency, summary: c.summary, peopleInvolved: c.peopleInvolved, desiredOutcome: c.desiredOutcome, createdAt: c.createdAt }));
const fingerprint = bytesHash_(JSON.stringify(items));
const cacheKey = 'cplAnalysis_' + fingerprint;
const cache = CacheService.getScriptCache();
const cached = !p.force && cache.get(cacheKey);
if (cached) { const parsed = JSON.parse(cached); return { ok: true, openCount: open.length, analysis: parsed.analysis, generatedAt: parsed.generatedAt, cached: true }; }
const resp = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
method: 'post', muteHttpExceptions: true,
headers: { 'x-api-key': anthropicKey_(), 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
payload: JSON.stringify({ model: 'claude-haiku-5-5', max_tokens: 900, system: COMPLAINT_ANALYSIS_SYSTEM_PROMPT, messages: [{ role: 'user', content: JSON.stringify(items) }] })
});
const code = resp.getResponseCode();
if (code !== 200) throw new Error('Complaint analysis is temporarily unavailable (error ' + code + '). Please try again shortly.');
const data = JSON.parse(resp.getContentText());
const textBlock = (data.content || []).find(function(b) { return b && b.type === 'text'; });
const raw = (textBlock && textBlock.text) || '';
let analysis;
try { analysis = JSON.parse(raw); } catch (e) { analysis = null; }
if (!analysis || typeof analysis !== 'object') analysis = { overview: raw.trim() || 'Could not parse analysis - try Refresh.', patterns: [], priority: [], recommendations: [] };
const generatedAt = iso_(new Date());
cache.put(cacheKey, JSON.stringify({ analysis, generatedAt }), 1800);
return { ok: true, openCount: open.length, analysis, generatedAt, cached: false };
}



