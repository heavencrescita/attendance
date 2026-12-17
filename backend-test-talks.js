// Complaint talks in My BWC (talksFor_, talkReply_ in backend/Code.js). Run: node backend-test-talks.js
const fs = require('fs'), assert = require('assert'), src = fs.readFileSync(__dirname + '/backend/Code.js', 'utf8');
const cut = n => new RegExp('^function ' + n + '\\([\\s\\S]*?^}', 'm').exec(src)[0];
const T = {}, rows_ = n => (T[n] || []).map(x => ({ ...x })), appendObj_ = (n, o) => (T[n] = T[n] || []).push(o), checkPin_ = (id, pin) => { if (pin !== '1') throw new Error('Wrong PIN'); return { id }; };
const today_ = () => '2026-12-19', iso_ = () => '2026-12-19T10:00:00+05:30', addDays_ = (d, n) => new Date(Date.parse(d) + n * 864e5).toISOString().slice(0, 10), LockService = { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) };
const { talksFor_, talkReply_ } = new Function('rows_', 'appendObj_', 'checkPin_', 'today_', 'iso_', 'addDays_', 'LockService', 'const TALK_DAYS = 30;' + cut('talksFor_') + cut('talkReply_') + 'return { talksFor_, talkReply_ };')(rows_, appendObj_, checkPin_, today_, iso_, addDays_, LockService);
const row = (talkId, empId, round, o) => ({ talkId, empId, round: String(round), store: 'Velachery', workDay: '2026-12-17', manager: 'Manager A', toldAt: '2026-12-18 10:00', items: '[{"p":"Zomato"}]', fix: 'x', refund: '120', ...o });
const go = (talkId, round, answer, note, id = 'W1', pin = '1') => talkReply_({ id, pin, talkId, round, answer, note });
T.ComplaintTalks = [row('CT1', 'W1', 1), row('CT1', 'W2', 1), row('CT2', 'W1', 1, { toldAt: '2026-11-01 10:00' })];
assert.deepStrictEqual(talksFor_('W1').map(t => [t.talkId, t.refund, t.answer]), [['CT1', 120, '']]);          // own rows only, old ones gone
assert.throws(() => go('CT1', 1, 'YES', '', 'W1', '2'), /Wrong PIN/); assert.throws(() => go('CT1', 1, 'YES', '', 'W3'), /no longer/); assert.throws(() => go('CT1', 1, 'MAYBE'), /Pick/); assert.throws(() => go('CT1', 1, 'DISAGREE', 'no'), /do not agree/);
assert.strictEqual(go('CT1', 1, 'NO').talks[0].answer, 'NO'); go('CT1', 1, 'NO'); assert.strictEqual(T.TalkReplies.length, 1);   // a second tap adds nothing
assert.throws(() => go('CT1', 1, 'YES'), /already answered/); assert.strictEqual(talksFor_('W2')[0].answer, '');
T.ComplaintTalks.push(row('CT1', 'W1', 2)); assert.deepStrictEqual(talksFor_('W1').map(t => [t.round, t.answer]), [[2, '']]);    // spoken to again: asked again
assert.throws(() => go('CT1', 1, 'YES'), /no longer/); go('CT1', 2, 'DISAGREE', '=I was on break'); assert.strictEqual(T.TalkReplies[1].note, "'=I was on break");
console.log('complaint talks: all passed');
