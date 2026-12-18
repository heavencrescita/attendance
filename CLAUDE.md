# BWC Attendance App

Employee face-check attendance/payroll app for The Belgian Waffle Cafe (Heaven Crescita).

## Structure
- `index.html`, `manager.html`, `admin.html`, `me.html` — frontend, served via GitHub Pages at
  `https://heavencrescita.github.io/attendance/` (this repo, no build step, no CNAME).
- `backend/Code.js` — the Google Apps Script backend. Google requires `.gs`; clasp uses `.js` locally
  and maps it back on push. Edit this file directly, same as any other.
- `.clasp.json` — points at the live Apps Script project (`scriptId`), `rootDir: backend`.

## Backend workflow (clasp)
1. Edit `backend/Code.js`.
2. `clasp push` — syncs to the Apps Script **editor** (not yet live).
3. `clasp deploy` — publishes a **new version** to the existing web app deployment (same URL, same
   deployment ID). This is a production ship — confirm with the user before running it, same as a
   browser Deploy click would be.
4. Production deployment ID: `AKfycbzZzIRS-eO9MykhaJ9MEnDy32U5HEWOyf_WioqUlzUulfICsZ1Gm6ohePmuBmDYdAKx`
   (all four pages call it). Ship with
   `clasp deploy -i <that ID> -d "<description>"` — never a bare `clasp deploy`, which makes a new URL.
   Before pushing, `clasp pull` and check `git status` is clean, so editor-side changes aren't overwritten.
   After deploying, tag the commit `backend-v<N>` and push the tag.
5. Current production version: **47**, deployed 2026-12-18 (faster sign-in: each tab read once per call — see below). v46 (2026-12-17: My BWC shows a shift's complaints before the manager's talk, messages to the manager; goes with stock app v139). v45: complaint talks (see below). v44: approve staff requests with corrected times. v43: released-month attendance import admin-only. v42: draft payslips + pay queries. v41: pay revisions
   with effective dates, missing-attendance sheet import. v40: punch attempt log, Trace, login reminders, one shift per work day. v39: forgot-IN punch, release check, handover in My BWC. v38: refuses duplicate manual punches. v37: safer correction approvals. v36: attendance fixes. v35: several self-updating face references, sharper model. v34: one head turn, photo punch fallback. v33 was the `LOCK_BUSY` punch lock-timeout fix;
   the matching `index.html` auto-retry is live on GitHub Pages).

6. Pushing `main` publishes the pages on GitHub Pages at once. When a change spans both, deploy the
   backend first, then push the pages.

## Face check (staff punch) — since 2026-12-01
- One gesture only: turn the head to either side (`TURN_HEAD`). Store captures (manager.html) still get 2
  random gestures. Thresholds were eased in `index.html` `detector()`.
- A face mismatch or missing face data never blocks a punch any more: it's recorded and FLAGGED with
  the match score. After 2 failed live checks (or if the face model won't load) the punch page offers
  "Punch with a photo": a time + GPS-stamped photo, liveness method `fallback`, always FLAGGED for HR.
- Only a punch that passed the live check can auto-enroll the reference photo.
- Admin Review cards show the photo on file next to the punch selfie.
- Since v35: `Employees.faceDescriptor` holds a JSON list of up to 5 reference faces (older rows and
  manager/admin enrollment hold a single one — `faceTemplates_()` reads both). A punch matches the
  closest. Index 0 (original enrollment) is never replaced; new ones are learned only from fully ACCEPTED
  punches with a confident match (0.15–0.42) that is also within 0.5 of the original.
- Face-id model: full 68-point landmarks (tiny only as a download fallback), detector input 416, warmed
  up right after loading. Same settings in index/manager/admin so references and punches line up.

## Attendance fixes — since v36 (deployed 2026-12-04)
- Approving a CORRECTION now supersedes the wrong machine punches (ACCEPTED / FLAGGED only — never APPROVED or
  MANUAL) from 30 min before to 30 min after the corrected shift (`correctionWindow_` / `supersedePunches_`: status
  REJECTED, note "Superseded by …", reversible by approving in Review), then adds the manual punches. A
  MISSED_PUNCHOUT only adds the OUT. Either is refused if the shift works out over 20 h (OUT-before-IN typos wrap a
  day — v36 wrongly reached into the next day's punches; fixed in v37). Older approvals are fixed by
  `previewCorrectionRepair()` → check the "Correction Repair" tab → `applyCorrectionRepair()` (AttendanceAudit.js,
  run from the editor; idempotent; skips any request that would lower a day's hours). The first v36 preview lost
  hours on 4 rows (that's what drove v37) — never apply without reading the preview.
- A live-checked punch whose face narrowly missed (score ≤ `FACE_SAMPLE_MAX` 0.65) stores its descriptor in
  `FaceSamples`; when HR approves it (single or the Review tab's "Approve all face-only flags") it is learned as a
  reference (`learnFace_`, anchor kept, cap 5). `approvePunches` action = bulk approve under a lock.
- An OUT within `SHORT_SHIFT_MIN` (20) of the IN needs `confirmShort` — index.html asks "Are you leaving now?".
  On a punch error, index.html calls `staffStatus` (now returns `lastPunch`) and shows the punch as saved if it landed.
- My BWC (`portal_`) and admin open on the current month. My BWC marks days with waiting/incomplete punches
  (striped cell + notes in the day box); the admin daily view lists flagged punches as "Awaiting review" and
  includes anyone who punched at the selected store.

- Since v38 `addManualPunch_` refuses a punch of the same type within `DUP_MANUAL_MIN` (60) of a live punch
  with no opposite punch between (`nearbySameType_`) — HR kept re-adding punches the app had saved ("punched but
  app missed"), splitting one shift into Missing OUT + OUT without IN. Correction approvals pass
  `skipIfDuplicate`. Existing duplicates: `previewDuplicateCleanup()` → "Duplicate Punch Clean-up" tab →
  `applyDuplicateCleanup()` (keeps the app's own punch, skips anything that would lose hours).

## Since v39 (deployed 2026-12-05)
- Punch page "Leaving now, but forgot to punch IN?": `punch_` with `forgotIn` + `startT` records a real OUT (no open
  shift) and files a CORRECTION request (start → now); approving it supersedes that app OUT and adds manual IN + OUT.
  Refused if the start is > `CORRECTION_MAX_H` ago or not after the last punch.
- `releaseMonth_` refuses an app release while the month has FLAGGED punches or pending CORRECTION / MISSED_PUNCHOUT
  requests unless `ackOpen`; admin shows the list (incl. Missing OUT / OUT without IN) and needs a tick.
- `calcPay` (admin + me) counts days per DATE: a date's shifts summed, ≤ halfDayHrs = ½ day. Split shifts / retry taps
  no longer add days.
- `portal_` sends `handoverIns` (other staff's 15:00–16:59 paired-shift INs at the same stores/dates, no names) so My BWC
  applies the same 3 pm handover cap as admin payroll and explains it on the day.
- Admin trend charts fetch unreleased months in the background (`fillHistory`, faded bars); app-released months use
  their V9Ref snapshot hours.

## Since v40 (deployed 2026-12-10)
- `punch_` wraps `punchCore_` and logs every try to the `PunchAttempts` sheet (SAVED / DUPLICATE / NOT_SAVED + error). The
  punch page sends an `attemptId` and keeps a receipt per WAFF ID in localStorage (`bwc_tries`); tries that never got an
  answer are sent as `unsent` with the next `staffStatus` and logged as NO_ANSWER (deduped by attemptId).
- `tracePunches` (admin): one work day's punches (any status, reviewer + note), attempts, face failures, requests, audit.
  Admin "Trace" button in the daily view and issue detail.
- `alerts_(empId)` → login reminders, returned by `staffStatus` (when `alerts: true`) and `portal_`: tries not saved and not
  redone within 30 min (wrong-PIN and "already saved" refusals skipped), FLAGGED punches (urgent after `REVIEW_OVERDUE_H`
  48 h), HR rejections in 7 days (system supersede/duplicate notes skipped, and days with a correction filed), missing OUT,
  OUT without IN, request status. Punch page shows 2 + link; My BWC shows all. Admin overview flags punches waiting > 2 days.
- Work-day rule from `WORKDAY_FROM` 2026-12-01 (`buildShifts`/`dayShift_` in admin.html + me.html, `dayCheck_` in Code.js —
  keep them in step): a day runs 04:00 → 04:00 IST and is ONE shift, first counted IN → last counted OUT; OUT→IN gaps over
  30 min are unpaid breaks; an OUT ≤ 30 min before the first IN or a lone IN ≤ 30 min after the last OUT is an ignored
  "extra tap"; shift `date` = work day. Earlier days keep strict pairing (`pairShifts_`), so paid months don't move.
  `missedPunch_` uses the same rule. Shift store = the first IN's store (roaming split by store is approximate).
- My BWC shows REJECTED punches on the day with `why` (`whyRejected_` — HR's own review note is shown to the employee).

## Since v41 (deployed 2026-12-11)
- Pay revisions: `PayHistory` sheet (empId, effective, terms, note). `saveEmployee_` refuses a pay-term change (`PAY_FIELDS_`,
  compared via `normPay_`) without `payEffective`; the first revision also writes a blank-dated "before" row. The Employees row
  holds the latest revision. `delPayRevision` removes one. Engine (admin + me): `calcPay` pays a month on the terms in effect on
  its first day; a revision dated inside the month splits it (`segments`) — days/hours by date, week-off credit by calendar
  days, OT from the latest hours. Months paid on a V9/app snapshot ignore PayHistory. `calcPay1_` is the old single-terms calc.
- Missing-attendance sheet: admin Payroll → "Import missing attendance" (Excel: name, EMP CODE, DATE, BRANCH, IN, OUT). Preview
  (`importMissing` with `dryRun`) then import: each row = MANUAL IN + OUT with deterministic ids (`S…`, re-import adds nothing),
  and the sheet wins — other non-rejected punches from 30 min before IN to 30 min after OUT become REJECTED "Replaced by <label>".
  Rows whose sheet name doesn't match the WAFF ID's name are unticked; non-store branches (godown, manager) book to home branch.

## Since v42 (deployed 2026-12-11)
- Draft payslips: admin Payroll (closed, unreleased, non-V9 month) → "Share draft with staff" (`shareDraft`: rows = `payRows_(true)`,
  the page's figures + `detail` breakdown, check-by date, note; re-share replaces; `withdraw`). Stored in `PayDrafts` /
  `DraftShares` (written with `writeAll_`). `portal_` sends `draft` (`draftFor_`) for unreleased months; My BWC shows it as
  "Draft — not final" (`draftSlip`) with "Something's wrong" → `PAY_QUERY` request {month, topic, date, note}. HR answers in
  Staff requests ("Fixed · reply" / "No change · reply", reply required). Alerts: `DRAFT` until check-by (hidden once they
  queried after that share), `PAY_ANSWER` for 7 days. `releaseMonth_` and admin's open-problems list count unanswered pay queries.
  Admin release card shows queries and how many people's figures changed since the share (`draftNets`).

## OT rate cap (pages only, 2026-12-11)
- `calcPay`/`calcPay1_` (admin + me) pay OT hours at `min(hourly rate, otCap_)`, where `otCap_` = ₹15,000 ÷ calendar days ÷ 9 h
  (config `otCapPlan` / `otCapDuty` override 15000 / 9). Per pay segment when terms change mid-month. Results carry `otRate`.
  Applies to every month the engine calculates; months paid on a V9/app snapshot keep their stored figures.

## Week-off credit (pages only, 2026-12-13)
- `calcPay1_` (admin + me): HR's number for the month (`weekOff`, "set by") wins; else eligible staff get
  `min(woMax, max(rule, accepted planner WEEKOFFs))` — the planner can only add (it used to replace the rule, so 1 planned
  week-off cut the credit to 1). The rule counts DATES worked (`ruleDays = workDates.length`): a half day is half a day of
  leave and never costs a week-off. Not-eligible staff keep the planner count. Results carry `creditKind` (manual/planned/rule/none).

## Released-month import + arrears (2026-12-14) — admin role only, not HR
- Missing-attendance import: rows in a released month are refused unless the preview's "Include rows in months already released"
  tick is on (`MI.force` → `importMissing` `force`, which the backend already accepted). Released payslips (V9Ref) never change.
- Released app months (all V9Ref rows `source: APP`): Payroll's release card shows "Changed since release" (`arrearsRows_`: NET payable
  now ≠ released NET). "Pay as arrears in <next month>" (`arrearsDialog`) fetches the next month's bootstrap, counts additions whose note
  holds `[yyyy-mm]`, and adds the rest as `ARREARS` additions in the next month. Lower-than-paid rows are listed, never deducted.
- Both are hidden unless `D.role === 'admin'`; `importMissing_` refuses `force` from any other role (backend check, v43).

## Request times + bulk approve (2026-12-16, backend v44)
- `reviewRequest_` takes optional `inT` / `outT` ("HH:mm") when approving a CORRECTION (MISSED_PUNCHOUT: `outT` only): the request's
  data keeps what staff typed in `was` + `fixedBy`, and the decision note starts "Times changed from … to …" (staff see it).
- Admin Staff requests: each attendance card has IN/OUT time fields and the hours (`reqTimes_`); a shift outside 1–14 h is flagged
  "AM/PM mistake?" with a one-tap fix (flip AM/PM on OUT, then IN, then both; nearest 9 h within 3–13 h). "Approve all that look right"
  (`bulkOk_` → `bulkApprove`) approves, one call each, the requests this login may decide with 1–14 h and no second request that day.
  Cards for a released month say "<month> is released → arrears".
- Staff forms (index.html wrong-punch + missed punch-out + forgot-IN, me.html correction): `shiftOk_` asks "check AM / PM" before
  sending a shift over 14 h or under 1 h (forgot-IN: over 14 h ago).

## Complaint talks (backend v45, deployed 2026-12-17)
- The Stock recon app (separate project) writes one row per person to the tab `ComplaintTalks` when a manager says they spoke
  to them about a day's customer complaints. This app only reads that tab and writes the answers to `TalkReplies`.
  Never write to `ComplaintTalks` here; the columns of both tabs are checked by a test in the stock app's project.
- `talksFor_` (in `portal_`), `talkReply_` (YES / NO / DISAGREE, one answer per round), reminder kind `TALK` in `alerts_`.
  A failure here must never stop a sign-in or a punch. `me.html`: `talks()`, `talkCard()`. Test: `node backend-test-talks.js`.
- The refund shown is information, not a deduction. "Yes" means it was discussed, not that the person agrees to pay.

## Faster sign-in (2026-12-18, backend v47)
- `rows_` remembers each tab for the rest of one call (`RC_`; callers get copies). Any `sheet_()` call marks that tab written
  (`RC_DIRTY_`) so it is read fresh from then on — reads go through `sheetRaw_`; `waitLock_(lock, ms)` (used for every lock)
  clears the memory so nothing read before a lock is trusted after it; `doPost` starts clean (`resetRowCache_`).
  A punch-page sign-in went from 5 full reads of Punches (~14 tab reads) to 1; My BWC from 3 to 1.
- The column-header check per tab is cached for 6 h in the script cache (`hdr_ok`, keyed by the exact column list).
- index.html starts downloading the face models (~11 MB) 0.4 s after the page opens instead of after the PIN is accepted.
- Write new code that writes to a tab through `sheet_()` / the write helpers, never `ss_().getSheetByName()` on a SHEETS tab,
  or a later `rows_` in the same call may see old rows.

## Conventions
- Never enter the HR/admin PIN or log into the web app as staff/HR/admin on the user's behalf —
  use the Apps Script IDE's own Run feature (owner-authorized) for anything that needs server-side
  data access, e.g. a temporary debug function, removed again before saving.
- Git commits end with:
  ```
  Co-Authored-By: Claude Sonnet 5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_01UbFkDVrS7bRTELAQm5GAsC
  ```
  (update the session URL to whatever the current session's actually is)
- The person you're working with wants direct pushback over agreement — see their stated
  preferences if this session has them; otherwise default to plain, direct technical answers over
  hedging.

## Known backlog (not yet done, roughly by priority)
- `admin.html`: `act()` POST helper has no double-submit guard.
- No `LockService` around `reviewRequest_`, `bulkApproveFaceResets_`, `resetPin_`, `bulkPins_`,
  `addReg_`/`delReg_`, `staffRespond_`.
- The whole `Punches` tab (every punch since launch) is still read once per call (v47 stopped the repeats). If sign-in is
  still slow, archive released months to another tab (admin history and Trace read them too).
- `importMonth_`/`saveEmployee_`/`saveStore_` silently swallow bad numeric input into defaults
  instead of rejecting it.
- CSV/XLSX export formula-injection exposure (unescaped leading `=`/`+`/`-`/`@`).
- `manager.html`: capture-button-enabled-before-camera-ready race; no supervised employee
  face-enrollment flow; black/frozen-camera self-healing fix from `index.html` not ported;
  duplicate `id="ov"` in the shift editor.
- WAFF-180: repeated `FACE_MATCH_FAILED` in the face-check-failure log. Earlier notes called WAFF-180 "Sowfika Kola", but the
  user confirmed (2026-12-11) WAFF-180 is **Sopiya** and Sowfika is **WAFF-104**. If the Employees master still names WAFF-180
  Sowfika, fix the name — and the reference photo may be the wrong person, which would explain the failures. "Force face
  re-enrollment" can fix the photo; the user's call.
