// Churro tracker app. Uses logic.js (pure) and Supabase (sync + push queue).
'use strict';
const APP_VERSION = '122';
const CFG = window.PT_CONFIG || {};
const $ = id => document.getElementById(id);
const esc = s => String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
function lsGet(k){ try{ return localStorage.getItem(k); }catch(e){ return null; } }
function lsSet(k,v){ try{ localStorage.setItem(k,v); }catch(e){} }
function lsDel(k){ try{ localStorage.removeItem(k); }catch(e){} }
function pad(n){ return String(n).padStart(2,'0'); }
function todayStr(){ const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth()+1) + '-' + pad(d.getDate()); }
function fmtDate(iso){
  const [y,m,d] = iso.split('-').map(Number);
  return new Date(y, m-1, d).toLocaleDateString('en-GB',{weekday:'short'}) + ' ' + pad(d) + '/' + pad(m);
}
function fmtTime(ms){ const d = new Date(ms); return pad(d.getHours()) + ':' + pad(d.getMinutes()); }
function clockStr(sec){
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec/3600), m = Math.floor((sec%3600)/60), s = sec % 60;
  return h ? (h + ':' + pad(m) + ':' + pad(s)) : (m + ':' + pad(s));
}
function uuid(){
  if(crypto.randomUUID) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random()*16|0; return (c === 'x' ? r : (r&3|8)).toString(16); });
}

const PLACES = [['home','Home'],['zurich','Zurich'],['other','Elsewhere']];
const PLACE_NAME = { home:'Home', zurich:'Zurich', other:'Elsewhere' };
// The ladder state as of today: after a long break, Home starts one step easier even before the first rep.
function stateNow(list, pl){ return stateFrom(list, pl, todayStr()); }
const OUT_NAME = { calm:'Calm', alert:'Stress signs', mild:'Wobble', escalated:'Upset' };
const POCKET_TAGS = ['Coffee','Shower','Bins','Cooking','Call','Evening','Other'];
const TAG_GROUPS = [
  ['Before I left', ['Awake before','Restless before','Asleep before','@walked','Chew given']],
  ['Her first reaction', ['Head up','Stood up','Followed me','Went to the door']],
  ['How quickly she settled', ['Settled under 10 s','Settled under 1 min','Took over 1 min','Never settled']],
  ['Body signs', ['Panting','Pacing','Trembling','Lip licking','Yawning']],
  ['Sounds', ['Whined','Barked','Howled','Quiet']],
  ['While I was out', ['Stayed at the door','In her bed','Destructive','Toilet accident']],
  ['When I came back', ['Calm greeting','Excited','Clingy','Ignored me']],
  ['Context', ['Outside noise','Visitor']]
];
const PRE_STATES = [['Awake before','Awake'],['Restless before','Restless'],['Asleep before','Asleep']];
const TAG_LABEL = { 'Dozing before':'Dozing', 'Asleep before':'Asleep', 'Awake before':'Awake', 'Restless before':'Restless', 'Settled under 10 s':'Under 10 s', 'Settled under 1 min':'Under 1 min', 'Took over 1 min':'Over 1 min', '@walked':'Walked first' };
const REACTION_TAGS_OLD = ['Asleep before','Awake before','Head up','Stood up','Followed me','Went to the door','Vocalised','Settled under 10 s','Settled under 1 min','Took over 1 min','Outside noise'];
const SPOTS = ['Sofa','Bed','Crate','Floor'];
const DAY_TYPES = [['home','Home','Most of the day at home.'],['sitter','Sitter','Sitter has her.'],['weekend','Weekend','We may be out a lot. Gentle.'],['rest','Rest day','No training today. She just relaxes. Days off help both of you.']];

// ---------- state ----------
let sb = null, session = null;
let repMap = new Map();         // id -> entry (flat)
let entries = [];               // derived, sorted
let days = {};                  // date -> {day_type, medicated}
let outbox = [];                // [{t:'rep'|'day', row}]
let online = navigator.onLine;
let place = 'home';   // today's place, set from the day sheet
let pocket = parseInt(lsGet('pt-pocket'), 10) || 15;
let spot = lsGet('pt-spot') || '';
let ui = { mode:'idle', rep:null, feedback:null, showAll:false, confirmDel:null, editId:null, override:false, alone:null };
// "How long do you have?" only matters once the departure is longer than 20 minutes.
function pocketMatters(st){ return st.level >= FIRST_OUT && DUR[st.level] > 1200; }
function effPocket(st){ return pocketMatters(st) ? pocket : POCKETS[POCKETS.length - 1][0]; }
let tickTimer = null, wakeLock = null, audio = null, pushOn = false;

// ---------- data mapping ----------
function entryOf(row){
  const e = Object.assign({}, row.data || {});
  e.id = row.id; e.date = row.date; e.kind = row.kind; e.createdAt = Date.parse(row.created_at);
  return normalizeEntry(e);
}
function rowOf(e){
  const data = Object.assign({}, e);
  delete data.id; delete data.date; delete data.kind; delete data.createdAt;
  if(e.kind === 'dep'){ data.stepId = idOf(e.step); if(e.level != null) data.levelId = idOf(e.level); }
  if(e.kind === 'baseline'){ if(e.level != null) data.levelId = idOf(e.level); if(e.from != null) data.fromId = idOf(e.from); }
  return { id: e.id, user_id: session.user.id, date: e.date, kind: e.kind, created_at: new Date(e.createdAt).toISOString(), data, updated_at: new Date().toISOString() };
}
function rebuild(){ entries = sortedByDate(Array.from(repMap.values())); }
function liveEntries(){ return entries.filter(isLive); }
function cacheSave(){
  lsSet('pt-cache', JSON.stringify({ reps: Array.from(repMap.values()), days }));
  lsSet('pt-outbox', JSON.stringify(outbox));
}
function cacheLoad(){
  try{
    const c = JSON.parse(lsGet('pt-cache') || 'null');
    if(c){ (c.reps || []).forEach(e => repMap.set(e.id, e)); days = c.days || {}; }
    outbox = JSON.parse(lsGet('pt-outbox') || '[]');
    // Version 67 gave the cue counter an id the database refused. Move any such entry to the proper id so it can sync.
    Array.from(repMap.values()).filter(e => e.kind === 'cues' && String(e.id).startsWith('cues-')).forEach(e => {
      const nid = cueId(e.date); repMap.delete(e.id); repMap.set(nid, Object.assign({}, e, { id: nid }));
      outbox.forEach(o => { if(o.row && o.row.id === e.id) o.row.id = nid; });
    });
  }catch(e){}
  rebuild();
}

// ---------- sync ----------
function setSync(){
  const el = $('syncDot'); if(!el) return;
  const n = outbox.length;
  el.className = 'sync' + ((!online || n) ? ' off' : '');
  el.textContent = !sb ? 'not configured' : !online ? 'offline' : n ? 'saving ' + n : '';
  el.title = !sb ? 'Not configured' : !online ? 'Offline' : n ? 'Saving ' + n : 'Synced';
}
async function flushOutbox(){
  if(!sb || !session || !online || !outbox.length) return;
  const batch = outbox.slice();
  for(const op of batch){
    try{
      const q = op.t === 'rep'
        ? sb.from('pt_reps').upsert(op.row, { onConflict:'id' })
        : op.t === 'daydel' ? sb.from('pt_reps').delete().eq('id', op.row.id)
        : sb.from('pt_daystate').upsert(op.row, { onConflict:'user_id,date' });
      let { error } = await q;
      if(error && op.t === 'day' && /place/i.test(error.message || '')){ const r = Object.assign({}, op.row); delete r.place; ({ error } = await sb.from('pt_daystate').upsert(r, { onConflict:'user_id,date' })); }
      if(error) throw error;
      outbox = outbox.filter(o => o !== op);
    }catch(e){ setStatus('Waiting to sync: ' + (e && e.message || 'offline')); break; }
  }
  cacheSave(); setSync();
}
function queueOp(op){
  // collapse earlier ops for the same row so only the newest state is sent
  outbox = outbox.filter(o => op.t === 'day' ? !(o.t === 'day' && o.row.date === op.row.date) : !(o.t !== 'day' && o.row.id === op.row.id));
  outbox.push(op); cacheSave(); setSync(); flushOutbox();
}
function putEntry(e){ repMap.set(e.id, e); rebuild(); queueOp({ t:'rep', row: rowOf(e) }); }
function removeEntry(id){ repMap.delete(id); rebuild(); queueOp({ t:'daydel', row:{ id } }); }
function putDay(date, patch){
  days[date] = Object.assign({}, days[date] || {}, patch);
  const d = days[date];
  queueOp({ t:'day', row:{ user_id: session.user.id, date, day_type: d.day_type || null, medicated: !!d.medicated, place: d.place || null, updated_at: new Date().toISOString() } });
}
async function pullAll(){
  if(!sb || !session || !online) return;
  try{
    const since = new Date(Date.now() - 400*86400000).toISOString().slice(0,10);
    const [r, d] = await Promise.all([
      sb.from('pt_reps').select('*').gte('date', since).order('created_at', { ascending:true }).limit(5000),
      sb.from('pt_daystate').select('*').gte('date', since)
    ]);
    if(r.error) throw r.error; if(d.error) throw d.error;
    const m = new Map(); r.data.forEach(row => { const e = entryOf(row); m.set(e.id, e); });
    // keep what is still waiting in the outbox
    outbox.forEach(o => { if(o.t === 'rep') m.set(o.row.id, entryOf(o.row)); if(o.t === 'daydel') m.delete(o.row.id); });
    repMap = m; rebuild(); fixPlannedTimes();
    const dd = {}; d.data.forEach(x => { dd[x.date] = { day_type:x.day_type, medicated:x.medicated, place:x.place }; });
    outbox.forEach(o => { if(o.t === 'day') dd[o.row.date] = { day_type:o.row.day_type, medicated:o.row.medicated, place:o.row.place }; });
    days = dd; cacheSave(); setStatus('Synced. ' + entries.length + ' entries.'); setSync(); render();
    maybeDeepLink();
  }catch(e){ setStatus('Could not read saved reps: ' + (e && e.message || 'unknown error')); }
}
// One-time fix: the very first 2 s departures were logged late (she was watching the camera), so their stored time ran long.
function fixPlannedTimes(){
  if(lsGet('pt-fix-2s') || !entries.length) return;
  entries.filter(e => e.kind === 'dep' && e.step === FIRST_OUT && !e.byPlan && e.actualSec != null && e.actualSec > DUR[FIRST_OUT] && e.actualSec <= 10 && e.date >= RULES_V2_FROM)
    .forEach(e => putEntry(Object.assign({}, e, { actualSec: DUR[FIRST_OUT], byPlan: true })));
  lsSet('pt-fix-2s', '1');
}
function subscribeRealtime(){
  sb.channel('pt-live')
    .on('postgres_changes', { event:'*', schema:'public', table:'pt_reps' }, p => {
      if(p.eventType === 'DELETE'){ repMap.delete(p.old.id); }
      else { const e = entryOf(p.new); if(!outbox.some(o => o.t === 'rep' && o.row.id === e.id)) repMap.set(e.id, e); }
      rebuild(); cacheSave(); render();
    })
    .on('postgres_changes', { event:'*', schema:'public', table:'pt_daystate' }, p => {
      if(p.eventType === 'DELETE') delete days[p.old.date];
      else if(!outbox.some(o => o.t === 'day' && o.row.date === p.new.date)) days[p.new.date] = { day_type:p.new.day_type, medicated:p.new.medicated, place:p.new.place };
      cacheSave(); render();
    })
    .subscribe();
}

// ---------- queue (push notifications) ----------
async function qInsert(row){
  if(!sb || !session || !online) return null;
  try{
    const r = Object.assign({ id: uuid(), user_id: session.user.id, cancelled:false, body:'', urgent:false }, row);
    const { error } = await sb.from('pt_queue').insert(r);
    if(error) throw error;
    return r.id;
  }catch(e){ return null; }
}
async function qCancelKind(kind){
  if(!sb || !session || !online) return;
  try{ await sb.from('pt_queue').update({ cancelled:true }).eq('kind', kind).is('sent_at', null).eq('cancelled', false); }catch(e){}
}
async function qCancelId(id){
  if(!id || !sb || !online) return;
  try{ await sb.from('pt_queue').update({ cancelled:true }).eq('id', id); }catch(e){}
}
const READY_MSGS = [
  ['Ready for the next rep! 🐾', 'Churro has had her rest. Come back, let us go!'],
  ['Rest time is over 🎉', 'Ready when you are. Next rep is waiting.'],
  ['Back to it, team Churro! 💪', 'She is rested and the next rep is ready.'],
  ['Let us go! 🐶', 'Next rep is unlocked. Come on back.'],
  ['Ding ding! 🔔', 'The break is done. Ready for round two?'],
  ['Sausage is rested 🌭', 'Come back and let us do this.'],
  ['Your turn, coach 🏅', 'The next rep is waiting for you.'],
  ['Break over ✨', 'Fresh step, calm energy. Let us go!'],
  ['Snooze button off 😴', 'Churro is recharged. Time for the next rep.'],
  ['Plot twist: more training 🎬', 'The rest is done and the door is calling.'],
  ['Tick tock, rep o\'clock ⏰', 'Rest time is up. Come on back!'],
  ['She is ready, are you? 🐕', 'Next rep unlocked. Deep breath, calm energy.'],
  ['Round two, fight! 🥊', 'Gently, of course. The next rep is ready.'],
  ['Ears up, rest over 🐾', 'Next rep is waiting. You two are doing great.'],
  ['Treat o\'clock? 🦴', 'Break finished. Come back for the next rep.'],
  ['Back to training', 'One more step up. Ready when you are.']
];
const FORGOT_MSGS = [
  ['Rep still open? ⏱️', 'Tap to log how she did.'],
  ['Did she make it? 🐾', 'That rep is still waiting for a result.'],
  ['Quick check-in ✅', 'Log the last rep so the next one can be planned.']
];
const TIMEUP_MSGS = [
  ['Time is up! ⏰', 'Come back in calmly, no big hello.'],
  ['That is the timer ⏱️', 'Walk in quietly, no fuss.'],
  ['Back in, low key 🚪', 'No big greeting, just calm.'],
  ['Time! ✅', 'Stay calm, ignore the party.'],
  ['Rep complete 🎉', 'Slip back in calmly.'],
  ['Door time 🐾', 'Go in quietly, praise comes later.'],
  ['Ding! Mission done 🔔', 'Stroll in like nothing happened.'],
  ['Tail-wag timer 🐕', 'Walk back in cool and calm.'],
  ['You did it! 🙌', 'Now the hard part: a very boring entrance.'],
  ['Time to return 🚪', 'Quiet entrance, zero fanfare.'],
  ['Stopwatch says yes ✨', 'Come in softly and keep it dull.'],
  ['Nailed it 💪', 'Ninja entrance, please. No big hello.']
];
const TEST_MSGS = [
  ['Woof! 🐕 It works', 'Notifications are on. Churro approves.'],
  ['Test passed ✅', 'Sausage-approved and ready to go.'],
  ['Ta-da! 🎉', 'Notifications are working. Treats all round!'],
  ['Squeaky toy squeak! 🧸', 'That was your test. All good.']
];
function rnd(a){ return a[Math.floor(Math.random() * a.length)]; }
function scheduleReady(){
  if(lsGet('pt-closed') === todayStr()) return;
  qCancelKind('ready').then(() => {
    const live = liveEntries().filter(e => e.kind === 'dep');
    const w = waitUntil(live);
    if(!w || w.until <= Date.now() + 5000) return;
    if(restDayStop()) return;
    if(optOn('eve')){ const u = new Date(w.until); if(u.getHours() * 60 + u.getMinutes() >= 20 * 60 + 30) return; }
    const last = live.slice().sort((a,b) => a.createdAt - b.createdAt).pop();
    if(last.outcome === 'escalated') return;
    const st = stateNow(liveEntries(), place);
    const nx = pickFor(liveEntries(), place, w.until, effPocket(st), ceilingFor(new Date(), dayType()));
    if(nx.plan && nx.plan.done) return;
    if(capReached(nx.step)) return;
    const m = READY_MSGS[Math.floor(Math.random() * READY_MSGS.length)];
    qInsert({ fire_at: new Date(w.until).toISOString(), kind:'ready', tag:'ready', title:m[0], body:m[1], open:'' });
  });
}

// ---------- day type ----------
function dayState(){ return days[todayStr()] || {}; }
function dayType(){ return dayState().day_type || null; }
function dayPlace(){ return dayState().place || 'home'; }
function isMedicated(){ return !!dayState().medicated; }
function dayChipHtml(){
  const t = dayType();
  const pl = dayPlace();
  return (t ? DAY_NAME[t] : 'Set day') + (t && pl !== 'home' ? ' · ' + PLACE_NAME[pl] : '') + (isMedicated() ? ' · medicated' : '');
}
function renderDay(){
  const chip = $('dayChip');
  $('dayChipTxt').textContent = dayChipHtml();
  chip.classList.toggle('med', isMedicated());
  const b = $('dayBanner');
  if(!dayType()) b.innerHTML = `<div class="banner ask">What kind of day is it, and where will you be? <button class="inl" data-action="daysheet">Pick today</button> It sets today's limits.</div>`;
  else if(isMedicated()) b.innerHTML = `<div class="banner">Medicated day. Reps are logged, but they do not move your step.</div>`;
  else b.innerHTML = '';
}
function openDaySheet(){
  const cur = dayType();
  $('dayBody').innerHTML = `<h2>Today</h2>
    <div class="stack">${DAY_TYPES.map(([k,l,h]) => `<button class="out ${cur===k?'calm':''}" data-daytype="${k}"><b>${l}</b><span>${h}</span></button>`).join('')}</div>
    <span class="label" style="margin:2px 0 -4px">Where will you be?</span>
    <div class="chips three">${PLACES.map(([k,l]) => `<button class="chip" data-place="${k}" aria-pressed="${dayPlace()===k}">${l}</button>`).join('')}</div>
    <div class="toggle"><div><b>Medicated today</b><span class="hint">Reps still get logged and counted for spacing, but they do not move her time up.</span></div>
      <button class="chip" id="medToggle" data-action="medtoggle" aria-pressed="${isMedicated()}">${isMedicated() ? 'Yes' : 'No'}</button></div>
    <div class="toggle"><div><b>Another day</b><span class="hint">Mark a day you forgot as medicated. Its reps stop counting toward her step.</span>
      <input type="date" id="medDate" max="${todayStr()}" value="${esc(ui.medDate || dateAdd(todayStr(), -1))}" style="margin-top:6px"></div>
      <button class="chip" id="medOther" data-action="medother" aria-pressed="${!!(days[ui.medDate || dateAdd(todayStr(), -1)] || {}).medicated}">${(days[ui.medDate || dateAdd(todayStr(), -1)] || {}).medicated ? 'Medicated' : 'Not medicated'}</button></div>
    <button class="btn" data-action="closesheet">Done</button>`;
  if(!$('daySheet').open) $('daySheet').showModal();
}

// ---------- step legend (opens when the position card is tapped) ----------
function openSteps(){
  const st = stateNow(ladderEntries(), place);
  let pv = planView(ladderEntries(), place, Date.now(), ceilingFor(new Date(), dayType()));
  let tomorrowView = false;
  if(pv && pv.done){   // today's plan is finished: show tomorrow's
    const tms = new Date(dateAdd(todayStr(), 1) + 'T12:00:00').getTime();
    const pt = planView(ladderEntries(), place, tms, ceilingFor(new Date(tms), dayType()));
    if(pt){ pv = pt; tomorrowView = true; }
  }
  if(pv){
    const nm = { warm:'Warm-up', T:'Working time', N:'Working time, just under', E:'In between', final:'Short finish' };
    const oc = { calm:'calm', mild:'wobble', alert:'alert', escalated:'upset' };
    let h = (tomorrowView ? '<h2>Tomorrow\'s plan</h2>' : '<h2>Today\'s plan</h2>') + '<div class="hint" style="margin-bottom:10px">' + (tomorrowView ? 'Today is done. Working time tomorrow: ' : 'Working time now: ') + esc(stepLabel(pv.eff)) + '. One session. The working time is never the last rep.' + (tomorrowView ? ' It can still change if tomorrow does not go to plan.' : ' A step-up you earn today starts tomorrow.') + '</div>';
    pv.rows.forEach((r, i) => {
      h += `<div class="steprow${r.next ? ' now' : ''}"><span class="n">${i + 1}</span><span>${esc(stepLabel(r.step))} <em>· ${esc(nm[r.role] || '')}${r.done ? ' · ' + esc(oc[r.outcome] || r.outcome || 'done') : r.next ? ' (next)' : ''}</em></span></div>`;
    });
    h += '<div class="hint" style="margin-top:10px">If a rep wobbles, the next one is easier and the rest come down. After an upset: one light rep, then done. Times shown for later reps can change.</div>';
    h += '<button class="btn" data-action="closesheet">Close</button>';
    $('stepsBody').innerHTML = h;
    if(!$('stepsSheet').open) $('stepsSheet').showModal();
    return;
  }
  let html = '<h2>All steps</h2>', last = '';
  for(let i = 0; i <= TOP; i++){
    if(i > FIRST_OUT && !isCoarse(i) && i !== st.level) continue;   // in between, the time moves in small steps of about 8%
    const g = stepTag(i);
    if(g !== last){ html += `<div class="stephead">${esc(g)}</div>`; last = g; }
    html += `<div class="steprow${i === st.level ? ' now' : ''}"><span class="n">${i < FIRST_OUT ? i + 1 : '·'}</span><span>${esc(stepLabel(i))}${i === st.level ? ' (now)' : ''}</span></div>`;
  }
  html += '<button class="btn" data-action="closesheet">Close</button>';
  $('stepsBody').innerHTML = html;
  if(!$('stepsSheet').open) $('stepsSheet').showModal();
}

// ---------- end of day ----------
function claudeUrl(){
  const u = (lsGet('pt-claude-url') || '').trim();
  return /^https:\/\/claude\.ai\//.test(u) ? u : 'https://claude.ai/new';
}
function openEod(){
  if(ui.mode === 'idle' && todayDeps().length) closeDay();   // only close the day once there are reps today (opening the summary in the morning must not end the day)
  $('eodBody').innerHTML = `<h2>End of day</h2>
    <label class="label" for="eodExtra">Any questions or anything to add about today?</label>
    <textarea class="note" id="eodExtra" placeholder="Optional. Dictate with the mic on your keyboard."></textarea>
    <button class="btn primary" data-action="eodsend">Request feedback</button>
    <div class="hint">Copies today's summary and opens Claude. Paste it into a new chat and send.</div>
    <div class="status" id="eodStatus"></div>
    <button class="btn" data-action="closesheet">Close</button>`;
  if(!$('eodSheet').open) $('eodSheet').showModal();
}
function sendEod(){
  // copy synchronously so it still counts as part of the tap, then open Claude
  const extra = ($('eodExtra').value || '').trim();
  const text = buildSummary(entries, days, todayStr(), place) + (extra ? '\n\nMy notes and questions: ' + extra : '');
  let ok = false;
  const ta = document.createElement('textarea');
  ta.value = text; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;font-size:16px;';
  ($('eodSheet').open ? $('eodSheet') : document.body).appendChild(ta); ta.focus(); ta.select(); ta.setSelectionRange(0, text.length);
  try{ ok = document.execCommand('copy'); }catch(e){}
  ta.remove();
  if(!ok){ try{ navigator.clipboard.writeText(text); ok = true; }catch(e){} }
  $('eodStatus').innerHTML = (ok ? 'Copied. ' : 'Could not copy automatically. ') + 'Tap <a href="' + esc(claudeUrl()) + '" target="_blank" rel="noopener"><b>Open Claude</b></a>, paste the summary into a chat and send.'
    + '<textarea class="note" id="eodText" readonly style="margin-top:8px;height:120px"></textarea><div class="hint">If pasting does not work, press and hold in this box, choose Select all, then Copy.</div>';
  $('eodText').value = text;
  if(ok){ try{ window.open(claudeUrl(), '_blank', 'noopener'); }catch(e){} }
}
function openMore(){ const m = $('moreCard'); if(m){ m.open = true; m.scrollIntoView({ behavior:'smooth', block:'start' }); } }
function maybeDeepLink(){
  const q = new URLSearchParams(location.search).get('open');
  if(q === 'day') openDaySheet();
  else if(q === 'eod') openEod();
  else if(q === 'more') openMore();
  if(q){ history.replaceState(null, '', location.pathname); }
}

// ---------- computed bits ----------
function todayDeps(){ const t = todayStr(); return liveEntries().filter(e => e.kind === 'dep' && e.date === t); }
// Warm-ups do not use up the longer-rep limit (they still count in the 15 reps in total).
function catCount(step){ return todayDeps().filter(e => isQuick(e.step) === isQuick(step) && (isQuick(step) || !e.warm)).length; }
function catLimit(step){ return isQuick(step) ? QUICK_CEILING : ceilingFor(new Date(), dayType()); }
function totalReached(){ return todayDeps().length >= TOTAL_CEILING; }
function capReached(step){ return totalReached() || catCount(step) >= catLimit(step); }
function capWhat(step){ return totalReached() ? TOTAL_CEILING + ' reps in total' : catLimit(step) + ' ' + (isQuick(step) ? 'short' : 'longer') + ' reps'; }
function waitInfo(){
  const w = waitUntil(liveEntries().filter(e => e.kind === 'dep'));
  if(!w) return null;
  const remaining = w.until - Date.now();
  return remaining > 0 ? { remaining, until: w.until, reason: w.reason, run: w.run, breakMin: w.breakMin } : null;
}
// Cues she sees without you leaving (coat, keys, bag, door). One counter per day, kept as one small entry.
// The database wants a real uuid as the id, so each day's counter gets a fixed one built from the date.
function cueId(date){ return '00000000-0000-4000-8000-0000' + String(date).replace(/-/g, ''); }
function cuesOn(date){ const e = repMap.get(cueId(date)); return e && !e.voided ? (e.count || 0) : 0; }
function cuesAdd(delta){
  const date = todayStr(), id = cueId(date), ex = repMap.get(id);
  const count = Math.max(0, (ex ? ex.count || 0 : 0) + delta);
  putEntry(Object.assign({ place: 'home' }, ex || { id, kind: 'cues', date, createdAt: Date.now() }, { count }));
}
function renderCues(){
  const el = $('cueRow'); if(!el) return;
  el.hidden = true; el.innerHTML = ''; return;   // hidden: not used any more
  const n = cuesOn(todayStr());
  el.innerHTML = `<div class="cl">Cues without leaving<div class="cs">Coat, keys, bag, door</div></div>
    <div class="cuectl"><button data-action="cuesub" aria-label="One less" ${n ? '' : 'disabled'}>−</button><span class="cn" aria-live="polite">${n}</span><button class="plus" data-action="cueadd">+1</button></div>`;
}
function ladderEntries(){ return liveEntries(); }  // depsFor() further drops medicated reps

// ---------- rendering ----------
function renderPlace(){ /* place is chosen in the day sheet now */ }
function renderPocket(){
  $('pocketCard').hidden = !pocketMatters(stateNow(ladderEntries(), place));
  $('pocketChips').innerHTML = POCKETS.map(([m,l]) => `<button class="chip" data-pocket="${m}" aria-pressed="${pocket===m}" ${ui.mode!=='idle'?'disabled':''}>${l}</button>`).join('');
}
function renderProgressBox(){
  const el = $('progCard'); if(!el) return;
  const h = progressHtml();
  const old = el.querySelector('.pgscroll'), keep = old ? old.scrollLeft : 0;
  el.hidden = !h;
  el.innerHTML = h ? '<div class="eyebrow">Progress</div>' + h : '';
  let sc = el.querySelector('.pgscroll');
  if(sc && Math.abs(sc.clientWidth - (ui.pgW || 0)) > 1 && sc.clientWidth > 0){ ui.pgW = sc.clientWidth; el.innerHTML = '<div class="eyebrow">Progress</div>' + progressHtml(); sc = el.querySelector('.pgscroll'); }
  if(sc){ sc.addEventListener('pointerdown', () => { ui.progUser = true; }, { passive: true }); sc.scrollLeft = ui.progUser ? keep : sc.scrollWidth; }
}
function renderPos(){
  renderProgressBox();
  const st = stateNow(ladderEntries(), place);
  const pv = planView(ladderEntries(), place, Date.now(), ceilingFor(new Date(), dayType()));
  // Once today's plan is finished, show tomorrow's working time already.
  const tom = pv && pv.done ? stateFrom(ladderEntries(), place, dateAdd(todayStr(), 1)).level : null;
  $('posNow').textContent = stepLabel(tom != null ? tom : pv ? pv.eff : st.level);
  $('posEye').textContent = tom != null ? "Tomorrow's working step" : 'Working step';
  const pct = v => (v / TOP * 100) + '%';
  let pctBar;
  if(pv){
    // The bar shows how much of today's plan is done, not a place on the ladder.
    const done = pv.rows.filter(r => r.done).length, total = pv.rows.length;
    $('posStep').textContent = (pv.done ? 'Plan done' : done + ' of ' + total + ' reps') + ' · ' + Math.min(st.dayGood || 0, st.planNeed || 3) + ' of ' + (st.planNeed || 3) + ' good';
    pctBar = pv.done ? 0 : Math.round(done / total * 100);   // plan finished: the bar starts again for tomorrow's plan
    $('posBar').innerHTML = `<div class="barclip">${pctBar ? `<div id="posFill" style="width:${pctBar}%"></div>` : ''}</div>`;   // no reps yet today: an empty bar
    $('posBar').setAttribute('aria-valuenow', pctBar);
    $('posNext').textContent = '';
    $('posLegend').innerHTML = '';
    const note0 = $('posNote'); note0.hidden = true;
    return;
  }
  $('posStep').textContent = (st.level < FIRST_OUT ? 'Step ' + (st.level+1) + ' of 13 · ' : '') + (st.winOn ? Math.min(st.win.good, st.winGood || WIN_GOOD) + ' of ' + (st.winGood || WIN_GOOD) + ' calm and awake · ' + Math.min(st.win.n, st.winSize || WIN_SIZE) + ' of ' + (st.winSize || WIN_SIZE) : st.run + ' of ' + st.need + ' calm') + (st.gate ? ' · ' + st.runDays + ' of 2 days' : '');
  const info = barInfo(ladderEntries(), place);
  let clip = `<div id="posFill" style="width:${pct(st.level)}"></div>`;
  info.skipped.forEach(r => { const to = Math.min(r.to, st.level); if(to > r.from) clip += `<div class="seg skip" style="left:${pct(r.from)};width:${pct(to - r.from)}"></div>`; });
  info.regressed.forEach(r => { clip += `<div class="seg back" style="left:${pct(r.from)};width:${pct(r.to - r.from)}"></div>`; });
  let marks = '';
  info.marks.forEach(m => { marks += `<div class="mark" style="left:${pct(m)}" title="Dropped back from here"></div>`; });
  $('posBar').innerHTML = `<div class="barclip">${clip}</div>${marks}`;
  $('posBar').setAttribute('aria-valuenow', Math.round(st.level / TOP * 100));
  $('posNext').textContent = '';
  const legend = [];
  if(info.skipped.length) legend.push('Orange: steps you set by hand, not earned by reps.');
  if(info.regressed.length) legend.push('Dark green: steps you stepped back from, still to re-earn.');
  if(info.marks.length) legend.push('Red tick: where she needed to drop back. It goes away once she is past it.');
  $('posLegend').innerHTML = legend.map(t => `<div>${esc(t)}</div>`).join('');
  const note = $('posNote');
  if(st.newPlace){ note.hidden = false; note.textContent = PLACE_NAME[place] + ' is new, so it has its own progress and starts from the first step.'; }
  else note.hidden = true;
}

const CUE_TXT_WATCH = [
  'Put your coat on, wait 5 seconds, take it off.',
  'Put your shoes on, wait 5 seconds, take them off.',
  'Pick up your bag, hold it for 3 seconds, put it down.',
  'Pick up your keys, jingle them, put them down.',
  'Press the bolt, wait 5 seconds, walk back and sit down. If she cannot see the door, that is fine: she hears it. Keep the living room door open.',
  'Coat on, shoes on, bag up, keys up, press the bolt. Then undo it all.'];
const CUE_TXT_DOOR = [
  'Put your coat on, wait 5 seconds, take it off.',
  'Put your shoes on, wait 5 seconds, take them off.',
  'Pick up your bag, hold it for 3 seconds, put it down.',
  'Pick up your keys, jingle them, put them down.',
  'Press the bolt, wait 5 seconds, then go in.',
  'Coat on, shoes on, bag up, keys up, press the bolt. Then undo it all.'];
const OUTCOME_HELP = {
  cue: {
    calm: 'Ignores the cue, or glances or lifts her head, and is resting again within about 10 seconds. No stress signs.',
    alert: 'Stands up, shifts around or stares at the cue, or shows a stress sign (yawning, lip licking, a tense body), but makes no sound and does not go to the door. Settled again on her own within about 30 seconds.',
    mild: 'Walks to you or the door, or gives a whimper or one or two barks. Lies back down on her own within about a minute.',
    escalated: 'Keeps barking, howling or whining past a few seconds, scratches the door, paces, pants hard or trembles, or is not settled after a minute.'
  },
  out: {
    calm: 'Rests, chews or sleeps. Lifting her head or a glance at the door is fine. No sound, no pacing, and no yawning, lip licking or other stress signs. She greets you normally. Check the Furbo recording if you could not watch live.',
    alert: 'Quiet and settles by herself, but she showed a stress sign: yawning, repeated lip licking, drinking water out of the blue, moving to the edge or a few steps, staring at the door, or heavier breathing. The day carries on; tomorrow\'s step-up is the smaller one.',
    mild: 'A few seconds of whining, a bark or two, or going to the door and staying there, then she settles by herself before you are back. Or a clearly over-excited greeting.',
    escalated: 'Barking, howling or whining that continues, scratching, pacing, heavy panting or drooling, trembling, or you came back early because it was building.'
  },
  rest: {
    calm: 'Rests, chews or sleeps. A glance is fine.',
    alert: 'Quiet, but stands up or stares at the door, then settles by herself.',
    mild: 'Goes to the door or whines for a short while, then settles by herself.',
    escalated: 'Keeps barking or scratching, or does not settle.'
  }
};
function helpHtml(step){
  const h = OUTCOME_HELP[step < FIRST_OUT ? 'cue' : 'out'];
  return `<details class="help"><summary>What counts as calm, wobble, upset?</summary>
    <ul class="help-list">
      <li><b>Calm.</b> ${esc(h.calm)}</li>
      <li><b>Alert.</b> ${esc(h.alert)}</li>
      <li><b>Wobble.</b> ${esc(h.mild)}</li>
      <li><b>Upset.</b> ${esc(h.escalated)}</li>
      <li><b>Unsure?</b> Pick the harder label. It protects her progress. An Alert does not count toward moving up and does not reset your count. A second one in a row counts as a wobble.</li>
      <li><b>Stress signs.</b> Lip licking, yawning when not tired, whites of the eyes showing, ears pinned back, tucked tail, panting when it is not hot, trembling.</li>
    </ul></details>`;
}
function instructionsFor(step){
  if(step <= 5) return [
    'Churro is in the same room, relaxed, door open. She can see you.',
    CUE_TXT_WATCH[step],
    'Judge her in the first 10 seconds after the cue. Calm means she is back to resting by then. When unsure, tap the harder label.'];
  if(step <= 11) return [
    'Churro in the living room, door closed. You are in the hallway.',
    CUE_TXT_DOOR[step - 6],
    'Go in calmly. This rep is about her reaction, not about time. Calm means she is back to resting within about 10 seconds of each cue.'];
  if(step === LAST_CUE) return [
    'Churro in the living room, door closed. You are in the hallway.',
    'Coat on, shoes on, bag up, keys up, then unlock and open the front door and close it again. You stay inside.',
    'Everything off, go in calmly. This rep is about her reaction, not about time. Calm means she is back to resting within about 10 seconds of each cue.'];
  if(DUR[step] <= 10) return [
    'Churro settled in the living room, door closed.',
    'Step out, close the door, and come back calmly after ' + fmtSec(DUR[step]) + '. No timer needed.',
    'No greeting. Tap when you are back in.'];
  return [
    'Churro settled in the living room, door closed. Best after a walk.',
    'Step out, close the door, tap the button, wait for the beep.',
    'Come back calmly with no greeting. End early if it is building.'];
}

const CUE_NAME = ['Coat','Shoes','Bag','Keys','Bolt','All five cues','Coat','Shoes','Bag','Keys','Bolt','All five cues','Front door'];
function cueName(i){ return 'cue: ' + CUE_NAME[i]; }
// Tags, activity and flags of the rep before the one just logged, for the "Same as last rep" shortcut.
function lastRepDetails(){
  const f = ui.feedback; if(!f) return null;
  const prev = liveEntries().filter(e => e.kind === 'dep' && e.id !== f.id && e.place === place).sort((x, y) => (y.createdAt || 0) - (x.createdAt || 0))[0];
  if(!prev) return null;
  const tags = (prev.tags || []).filter(t => !PRE_STATES.some(p => p[0] === t));
  const pocket = prev.pocket ? String(prev.pocket).split(', ').filter(Boolean) : [];
  const keepFlags = !!prev.walked || !!prev.partner;
  if(!tags.length && !pocket.length && !keepFlags) return null;
  return { tags, pocket, walked: !!prev.walked, partner: !!prev.partner };
}
function feedbackHtml(){
  const f = ui.feedback;
  if(!f) return '';
  const [head, tail] = f.msg;
  const hasDetail = f.pocket.length || f.tags.filter(t => !PRE_STATES.some(p => p[0] === t)).length || f.walked || f.partner;
  let h = `<div class="feedback ${f.outcome}" role="status"><b>${esc(head)}</b>${esc(tail)}
    <div class="fb-form">
      <textarea class="note" id="fbNote" placeholder="Note: what did she do? Tap the mic on your keyboard to dictate." maxlength="800">${esc(f.note||'')}</textarea>`;
  if(f.kind === 'dep' && !f.medicated){
    h = h.replace('<div class="fb-form">', `<div class="fb-form"><div class="hint" style="margin:10px 0 6px">Was she awake, restless or asleep when you left?</div>
      <div class="chips three" style="margin-bottom:10px" role="group" aria-label="Awake, restless or asleep">${PRE_STATES.map(([t, l]) => `<button class="chip" data-pre="${t}" aria-pressed="${f.tags.includes(t)}">${l}</button>`).join('')}</div>`);
  }
  if(f.open){
    h += `<div class="chips" role="group" aria-label="What were you doing">
        ${POCKET_TAGS.map(t => `<button class="chip" data-tag="${t}" aria-pressed="${f.pocket.includes(t)}">${t}</button>`).join('')}
        <button class="chip" data-action="partner" aria-pressed="${!!f.partner}">Both of us</button>
      </div>
      <div class="tgroups">${TAG_GROUPS.map(([g, list]) => {
        const on = list.filter(t => t === '@walked' ? !!f.walked : f.tags.includes(t)).length;
        const op = ui.tgOpen && ui.tgOpen[g];
        return `<div class="tgroup"><button class="tg-head" data-tgroup="${esc(g)}" aria-expanded="${!!op}"><span>${esc(g)}</span><span class="cnt">${on ? on : ''}</span></button>` +
          (op ? `<div class="chips">${list.map(t => t === '@walked'
            ? `<button class="chip" data-action="walked" aria-pressed="${!!f.walked}">Walked first</button>`
            : `<button class="chip" data-rtag="${t}" aria-pressed="${f.tags.includes(t)}">${esc(TAG_LABEL[t] || t)}</button>`).join('')}</div>` : '') + `</div>`;
      }).join('')}</div>`;
  } else {
    h += `<div class="link-row">${!hasDetail && lastRepDetails() ? '<button class="link" data-action="fbsame">Same as last rep</button> · ' : ''}<button class="link" data-action="fbopen">${hasDetail ? 'Edit details' : 'Add details'}</button></div>`;
  }
  h += `<div class="hint" id="fbSaved"></div>
      <button class="btn primary" data-action="fbdone">Save and close</button>
      <div class="link-row"><button class="link" data-action="fbdiscard">Discard note</button></div>
    </div>
    <div class="link-row"><button class="link undo" data-action="undo">Undo this rep</button></div></div>`;
  return h;
}

function bannersHtml(step){
  let h = '';
  if(lsGet('pt-help-dismiss') !== todayStr()){
    const al = helpAlerts(liveEntries(), todayStr(), place);
    if(al.length) h += `<div class="banner upset"><b>Worth getting advice.</b> ${al.map(esc).join(' ')} Talk to your behaviourist or vet, and share today's summary. This does not change her working time. <button class="inl" data-action="helpdismiss">Dismiss for today</button></div>`;
  }
  const todays = todayDeps();
  const last = todays.length ? todays[todays.length - 1] : null;
  if(last && last.outcome === 'escalated'){
    h += `<div class="banner upset">She had a rough rep today. Pausing until tomorrow is a good call.</div>`;
  } else if(!isMedicated() && stateNow(ladderEntries(), place).lastEvent === 'capped' && last && last.date === todayStr()){
    h += `<div class="banner info">No more step-ups today. More reps at this step are fine, up to today's limit. Some will be shorter on purpose.</div>`;
  } else if(capReached(step)){
    h += `<div class="banner info">That is enough for today: you reached the limit of ${capWhat(step)}. More will not speed things up.</div>`;
  }
  if(!todays.length && !isMedicated()){
    const sn = stateNow(ladderEntries(), place);
    if(sn.eased) h += `<div class="banner info">It has been ${sn.eased.days} days since her last training day at Home, so today starts one step easier.</div>`;
  }
  const w = waitInfo();
  if(w){
    const msg = w.reason === 'upset' ? 'Pause after a rough rep. A few hours or tomorrow is better.'
      : w.reason === 'session' ? `That was a full session of ${w.run}. Take about ${w.breakMin >= 60 ? (w.breakMin === 60 ? 'an hour' : Math.floor(w.breakMin/60) + ' h ' + (w.breakMin % 60) + ' min') : w.breakMin + ' min'} off. She can be with you.`
      : 'Let her settle. Quiet time or a chew is fine. Skipping the wait gives her less time to recover.';
    h += `<div class="wait"><div class="wait-top"><b>Next rep in <span id="waitClock">${clockStr(w.remaining / 1000)}</span></b><span class="hint">at ${fmtTime(w.until)}</span></div><div class="hint">${msg}</div>${pushOn ? '<div class="hint">You will get a notification when it is time.</div>' : ''}</div>`;
  }
  return h;
}

// Optional pacing helpers (saved on this device, on by default).
// Pacing helpers. "Two sessions a day" is off unless she turns it on; the daily rep limits are what end the day.
const OPT_DEFAULT_OFF = { '2s': 1 };
function optOn(k){ const v = lsGet('pt-opt-' + k); return v == null ? !OPT_DEFAULT_OFF[k] : v !== '0'; }
function eveningStop(){
  if(!optOn('eve') || lsGet('pt-eve-ok') === todayStr()) return false;
  const d = new Date(); return d.getHours() * 60 + d.getMinutes() >= 20 * 60 + 30;
}
function sessionStop(st){
  if(!optOn('2s') || lsGet('pt-ses-ok') === todayStr() || st.level < GATE) return false;
  const deps = todayDeps();
  return sessionCount(deps) >= 2 && isSessionStart(deps, Date.now());
}
function restDayStop(){ return dayType() === 'rest' && lsGet('pt-rest-ok') !== todayStr(); }
function stopCard(){
  const st = stateNow(ladderEntries(), place);
  if(restDayStop()) return ['Rest day', 'No training today', 'You marked today as a rest day. Days off give her and you a break, and the app keeps your place.', 'restok', 'Train anyway'];
  if(sessionStop(st)) return ['Two sessions done', 'That is enough for today', 'Two sessions is plenty at this stage. More will not speed things up, and she is better off with a calm rest of the day.', 'sesok', 'Keep training today'];
  if(eveningStop()) return ['Evening stop', 'Time to wind down', 'It is after 20:30. Evening training is fine when it suits you. Keep it short and calm, and let her settle well before bed.', 'eveok', 'Keep training tonight'];
  return null;
}
function isClosedToday(){ return lsGet('pt-closed') === todayStr(); }
function closeDay(){ lsSet('pt-closed', todayStr()); qCancelKind('ready'); }
function reopenDay(){ try{ localStorage.removeItem('pt-closed'); }catch(e){} scheduleReady(); render({ rep:true }); }
function renderRep(){
  const el = $('repCard');
  $('eodBtn').hidden = false;
  const r = ui.rep;
  if(ui.mode === 'idle' && isClosedToday()){
    el.innerHTML = (ui.feedback ? feedbackHtml() : '') + `<div class="eyebrow">Rest mode</div>
      <div class="rep-label">Done for today</div>
      <div class="rep-sub">Training is paused until tomorrow. She can relax, and so can you. No more reps or reminders tonight.</div>
      <div class="link-row"><button class="link" data-action="reopenday">Keep training today</button></div>`;
    return;
  }
  if(ui.mode === 'idle' && stopCard()){
    const [eb, head, txt, act, lab] = stopCard();
    el.innerHTML = (ui.feedback ? feedbackHtml() : '') + `<div class="eyebrow">${esc(eb)}</div>
      <div class="rep-label">${esc(head)}</div>
      <div class="rep-sub">${esc(txt)}</div>
      <div class="link-row"><button class="link" data-action="${act}">${esc(lab)}</button></div>`;
    return;
  }
  if(ui.mode === 'idle'){
    const live = ladderEntries();
    const st = stateNow(live, place);
    const nx = pickFor(live, place, Date.now(), effPocket(st), ceilingFor(new Date(), dayType()));
    if(nx.plan && nx.plan.done && !ui.override){
      $('eodBtn').hidden = true;
      el.innerHTML = (ui.feedback ? feedbackHtml() : '') + `<div class="eyebrow">${nx.plan.reason === 'upset' ? 'Plan ended' : 'Plan complete'}</div>
        <div class="rep-label">${nx.plan.reason === 'upset' ? 'That is enough for today' : "Today's plan is done"}</div>
        <div class="rep-sub">${nx.plan.reason === 'upset' ? 'She had a rough one and then a light rep to end well.' : 'You finished the plan. More will not speed things up.'} Tomorrow's working time: ${esc(stepLabel(stateFrom(live, place, dateAdd(todayStr(), 1)).level))}.</div>
        <button class="btn primary" data-action="eod">End of day summary</button>
        <div class="link-row"><button class="link" data-action="override">Keep training anyway</button></div>`;
      return;
    }
    let sub;
    if(nx.light) sub = 'A light, easy one to end on a good note. Then stop for today.';
    else if(nx.plan && nx.kind === 'warmup') sub = 'Warm-up. It does not count toward moving up. Rep 1 of ' + nx.plan.slots.length + ' in today\'s plan.';
    else if(nx.plan && nx.plan.slot && !nx.plan.slot.adj && nx.kind !== 'warmup' && !nx.fitted) sub = 'Rep ' + (nx.plan.idx + 1) + ' of ' + nx.plan.slots.length + ' in today\'s plan.';
    else if(nx.kind === 'warmup') sub = (nx.warmOf > 1 ? 'Warm-up ' + nx.warmNo + ' of ' + nx.warmOf + '. ' : 'Warm-up. ') + 'It does not count toward moving up, and your step has not changed.';
    else if(nx.fitted) sub = 'A shorter rep that fits your time.';
    else if(nx.afterWobble) sub = 'Easier on purpose after the wobble.';
    else if(nx.afterAlert2) sub = 'Easier on purpose after the second alert.';
    else if(nx.easy) sub = 'Shorter on purpose, to keep her confident.';
    else sub = 'Working step · ' + runText(st) + (st.gate ? ', on ' + st.runDays + ' of 2 days needed' : '') + '.';
    const capLeft = Math.max(1, catLimit(nx.step) - catCount(nx.step));
    const fitN = pocketMatters(st) ? Math.min(SESSION_MAX, capLeft, Math.max(1, Math.floor(pocket * 60 / (stepEst(nx.step) + gapSec(nx.step))))) : 1;
    const blocked = (!!waitInfo() || capReached(nx.step)) && !ui.override;
    const keep = ui.feedback ? feedbackHtml() : '';
    const done = capReached(nx.step) && !ui.override && !isMedicated();
    $('eodBtn').hidden = done;
    if(done){
      el.innerHTML = keep + `<div class="eyebrow">Day complete</div>
        <div class="rep-label">That is enough for today</div>
        <div class="rep-sub">You reached today's limit of ${capWhat(nx.step)}. More will not speed things up.</div>
        <button class="btn primary" data-action="eod">End of day summary</button>
        <div class="link-row"><button class="link" data-action="override">Keep training anyway</button></div>`;
      return;
    }
    el.innerHTML = keep + bannersHtml(nx.step) +
      `<div class="tapbox" data-action="togglesteps" role="button" tabindex="0" aria-expanded="${!!ui.showSteps}">
         <div class="eyebrow">${nx.kind === 'warmup' ? 'Warm-up rep' : 'Next rep'}</div>
         <div class="rep-label">${esc(stepLabel(nx.step))}</div>
         <div class="rep-sub" style="margin-bottom:6px">${esc(sub)}</div>
         <div class="more-hint">${ui.showSteps ? 'Tap to hide how to do it ▴' : 'Tap for how to do it ▾'}</div>
       </div>
       ${ui.showSteps ? `<ul class="steps">${instructionsFor(nx.step).map(t => `<li>${esc(t)}</li>`).join('')}</ul>${helpHtml(nx.step)}` : ''}
       ${fitN > 1 ? `<div class="hint" style="margin-bottom:12px">Your time fits about ${fitN} of these. The app spaces them for you.</div>` : ''}
       <button class="btn primary" data-action="start" data-step="${nx.step}" ${blocked ? 'disabled' : ''}>Start rep</button>
       ${blocked ? '<div class="link-row"><button class="link" data-action="override">Skip the wait and start now</button></div>' : ''}`;
    return;
  }
  if(!r){ ui.mode = 'idle'; renderRep(); return; }
  const label = r.kind === 'rest' ? 'Rest block' : stepLabel(r.step);
  if(ui.mode === 'prep'){
    el.innerHTML = `<div class="eyebrow">Get ready</div>
      <div class="rep-label">${esc(label)}</div>
      <ul class="steps">
        <li>Churro settled in the living room, door closed.</li>
        <li>Step out and close the front door.</li>
        <li>Tap the button once the door is shut. The count starts then.</li></ul>
      <button class="btn primary" data-action="go">Door is closed. Start counting</button>
      <div class="link-row"><button class="link" data-action="cancel">Cancel</button></div>`;
    return;
  }
  if(ui.mode === 'run'){
    const timed = r.kind === 'dep' && r.step >= FIRST_OUT && !r.untimed;
    const reaction = r.kind === 'dep' && r.step < FIRST_OUT;
    const idleNote = r.kind === 'rest' ? 'Door closed. Do your thing, then open it calmly.'
      : r.step <= 5 ? 'No timer on this one. Do the cue, watch her, then tap Done.'
      : 'No timer on this one. Do the cues, watch Furbo, then go in and tap Done.';
    el.innerHTML = `<div class="eyebrow">${esc(label)}</div>
      ${reaction ? '<div class="rep-label">Watch her reaction</div>' : '<div class="clock" id="tClock">0:00</div>'}
      ${timed || r.untimed ? '<div class="tbar"><div id="tFill"></div></div>' : ''}
      <div class="tnote${(timed || r.untimed) && r.alerted ? ' alert' : ''}" id="tNote">${timed || r.untimed ? (r.alerted ? 'Time is up. Go back in calmly.' : 'Stay out until the beep.') : idleNote}</div>
      <button class="btn primary" data-action="back">${timed || r.untimed ? 'I am back' : 'Done'}</button>
      ${timed ? `<button class="btn" data-action="skiptimer">Watching the camera? Skip the timer and log ${esc(fmtSec(DUR[r.step]))}</button>` : ''}
      ${timed || r.untimed ? '<button class="btn danger" data-action="early">Back early. She is escalating</button>' : ''}`;
    tick();
    return;
  }
  if(ui.mode === 'outcome'){
    const oh = r.kind === 'rest' ? OUTCOME_HELP.rest : OUTCOME_HELP[r.step < FIRST_OUT ? 'cue' : 'out'];
    el.innerHTML = `<div class="eyebrow">${esc(label)} · ${esc(r.kind === 'rest' ? Math.round(r.actualSec/60) + ' min' : (r.step >= FIRST_OUT ? fmtSec(r.actualSec) : stepTag(r.step)))}</div>
      <h2>How was she?</h2>
      <div class="outs">
        <button class="out calm" data-out="calm"><b>Calm</b><span>${esc(oh.calm)}</span></button>
        <button class="out alert" data-out="alert"><b>Stress signs</b><span>${esc(oh.alert)}</span></button>
        <button class="out mild" data-out="mild"><b>Wobble</b><span>${esc(oh.mild)}</span></button>
        <button class="out escalated" data-out="escalated"><b>Upset</b><span>${esc(oh.escalated)}</span></button>
      </div>
      ${r.kind === 'dep' && r.step >= FIRST_OUT && !r.byPlan && r.actualSec > DUR[r.step] && DUR[r.step] <= 300 ? `<div class="link-row"><button class="link" data-action="useplan">Timer ran long? Log the planned ${esc(fmtSec(DUR[r.step]))} instead</button></div>` : ''}
      ${r.kind === 'dep' && r.step >= FIRST_OUT && !r.byPlan && !r.early && r.actualSec < DUR[r.step] * 0.6 ? `<div class="link-row"><button class="link" data-action="useplan">You tapped back after ${esc(fmtSec(r.actualSec))}. Stayed out the full ${esc(fmtSec(DUR[r.step]))}? Log that instead</button></div>` : ''}
      <div class="hint" style="margin-top:8px">Unsure between two? Pick the harder one. It protects her progress.</div>
      <div class="link-row"><button class="link" data-action="discard">Discard this rep</button></div>`;
  }
}

function renderToday(){
  const t = todayStr();
  const deps = todayDeps();
  const c = deps.filter(e => e.outcome === 'calm').length;
  const al = deps.filter(e => e.outcome === 'alert').length;
  const w = deps.filter(e => e.outcome === 'mild').length;
  const u = deps.filter(e => e.outcome === 'escalated').length;
  const cueN = deps.filter(e => isQuick(e.step)).length;
  const outN = deps.filter(e => !isQuick(e.step) && !e.warm).length;
  const rests = liveEntries().filter(e => e.kind === 'rest' && e.date === t).length;
  const st = stateNow(ladderEntries(), place);
  const showLong = outN > 0 || (st.level >= FIRST_OUT && DUR[st.level] > 60);
  const tile = (label, n) => `<div class="tile"><b>${n}</b><span>${label}</span></div>`;
  $('todayCard').innerHTML = `<div class="eyebrow">Today</div>
    <div class="budget">
      ${showLong ? `<div class="bud"><span>Longer reps <i>(over 1 min)</i></span><b>${outN} <em>of ${ceilingFor(new Date(), dayType())}</em></b></div>` : ''}
    </div>
    <div class="tiles">${tile('Calm', c)}${tile('Stress signs', al)}${tile('Wobble', w)}${tile('Upset', u)}</div>
`;
}

function describeEntry(e){
  if(e.kind === 'dep'){
    return (e.step < FIRST_OUT ? 'Step ' + (e.step+1) + ' · ' : '') + stepLabel(e.step) + (e.step >= FIRST_OUT && e.actualSec != null ? ' (' + fmtSec(e.actualSec) + (e.byPlan ? ', as planned' : '') + ')' : '') + ' · ' + OUT_NAME[e.outcome] + (e.medicated ? ' · medicated' : '');
  }
  if(e.kind === 'rest') return 'Rest block · ' + (e.minutes != null ? e.minutes + ' min' : '') + ' · ' + OUT_NAME[e.outcome];
  if(e.kind === 'alone') return 'Alone time · ' + (e.minutes != null ? e.minutes + ' min' : '') + ' · ' + (OUT_NAME[e.outcome] || '') + (e.trazodone ? ' · trazodone' : '');
  if(e.kind === 'baseline') return 'Step set by hand · ' + stepLabel(e.level);
  if(e.kind === 'legacy') return 'Earlier version' + (e.oldStep != null ? ' · old step ' + (e.oldStep + 1) : '') + ' · ' + (OUT_NAME[e.outcome] || 'Neutral day');
  return 'Old method · ' + (e.phase ? 'Phase ' + e.phase : '') + (e.subVal ? ' · ' + e.subVal + ' min' : '') + ' · ' + (OUT_NAME[e.outcome] || 'Neutral day');
}
function renderLog(){
  const sorted = entries.filter(e => e.kind !== 'cues').reverse();
  const shown = ui.showAll ? sorted : sorted.slice(0, 12);
  if(!sorted.length){ $('logList').innerHTML = '<div class="empty">No reps yet. Your first one will show here.</div>'; return; }
  let h = shown.map(e => {
    const when = fmtDate(e.date) + ' · ' + fmtTime(e.createdAt) + (e.kind === 'dep' || e.kind === 'rest' ? ' · ' + (PLACE_NAME[e.place] || 'Home') : '');
    const extra = [e.pocket, (e.tags || []).join(', '), e.spot ? 'on the ' + e.spot.toLowerCase() : '', e.walked ? 'walked first' : '', e.partner ? 'both of us' : ''].filter(Boolean).join(' · ');
    const note = [e.notes, extra].filter(Boolean).join(' — ');
    const editing = ui.editId === e.id;
    let edit = '';
    if(editing){
      const sure = ui.confirmDel === e.id;
      edit = `<div class="edit">
        <div class="chips" role="group" aria-label="Outcome">${['calm','alert','mild','escalated'].map(o => `<button class="chip" data-setout="${o}" data-id="${esc(e.id)}" aria-pressed="${e.outcome===o}">${OUT_NAME[o]}</button>`).join('')}</div>
        <textarea class="note" id="editNote" maxlength="800">${esc(e.notes || '')}</textarea>
        <button class="btn sm primary" data-action="editsave" data-id="${esc(e.id)}">Save</button>
        <button class="btn sm" data-action="del" data-id="${esc(e.id)}">${sure ? 'Sure? Delete for good' : 'Delete for good'}</button>
      </div>`;
    }
    return `<div class="row ${e.voided ? 'voided' : ''}">
      <span class="dot ${e.outcome || ''}"></span>
      <div class="row-main"><div class="row-top">${esc(when)}${e.voided ? ' · voided' : ''}</div><div class="row-what">${esc(describeEntry(e))}</div>${note ? `<div class="row-note">${esc(note)}</div>` : ''}${edit}</div>
      <div class="rowbtns"><button class="mini" data-action="void" data-id="${esc(e.id)}">${e.voided ? 'Restore' : 'Void'}</button><button class="mini" data-action="edit" data-id="${esc(e.id)}">${editing ? 'Close' : 'Edit'}</button></div>
    </div>`;
  }).join('');
  if(sorted.length > 12) h += `<div class="link-row"><button class="link" data-action="toggleall">${ui.showAll ? 'Show fewer' : 'Show all ' + sorted.length}</button></div>`;
  $('logList').innerHTML = h;
}

function weekHtml(){
  const w = weekCompare(liveEntries(), todayStr(), place);
  if(!w.cur.reps && !w.prev.reps) return '';
  const pct = x => x.reps ? Math.round(x.calm / x.reps * 100) + '%' : '-';
  const secOf = lv => (lv >= FIRST_OUT ? DUR[lv] : 0);
  const time = lv => (lv >= FIRST_OUT ? fmtSec(DUR[lv]) : stepTag(lv));
  const change = x => { if(!x.trained) return '-'; const d = secOf(x.end) - secOf(x.start); return d === 0 ? 'no change' : (d > 0 ? '+' : '−') + fmtSec(Math.abs(d)); };
  const row = (l, c, p) => `<tr><td>${l}</td><td>${c}</td><td>${p}</td></tr>`;
  return `<table class="wk"><tr><th></th><th>Last 7 days</th><th>7 days before</th></tr>
      ${row('Working time gained', change(w.cur), change(w.prev))}
      ${row('Longest working time', w.cur.trained ? time(w.cur.high) : '-', w.prev.trained ? time(w.prev.high) : '-')}
      ${row('Training days', w.cur.days, w.prev.days)}
      ${row('Reps', w.cur.reps, w.prev.reps)}
      ${row('Calm reps', pct(w.cur), pct(w.prev))}
      ${row('Stress signs', w.cur.alert, w.prev.alert)}
      ${row('Wobbles', w.cur.mild, w.prev.mild)}
      ${row('Upsets', w.cur.esc, w.prev.esc)}
    </table><div class="hint">Medicated and voided reps do not move her time up, but are included in the rep counts.</div>`;
}
function progressHtml(){
  const st0 = stateNow(ladderEntries(), place);
  if(st0.level < FIRST_OUT) return `<div class="hint">The graph for ${esc(PLACE_NAME[place] || place)} appears once it reaches the front door step. To see the Home graph, set today's place to Home.</div>`;
  let s = progressSeries(liveEntries(), place);
  if(!s || s.length < 2) return s ? '<div class="hint">The graph starts on the first day of the front door step and needs a second day to draw a line.</div>' : '';
  const secOf = lv => (lv >= FIRST_OUT ? DUR[lv] : 0);
  // Headline: working time now against two weeks ago, a window that moves by itself.
  const cut = dateAdd(todayStr(), -14);
  const ref = s.filter(p => p.date <= cut).pop() || s[0];
  const now = secOf(st0.level), diff = now - secOf(ref.end);
  const since = ref.date <= cut ? 'in the last 2 weeks' : 'since ' + ref.date.slice(8) + '/' + ref.date.slice(5, 7);
  const head = `<div class="pgtop"><div><div class="pgnow">${esc(fmtSec(now))}</div><div class="pgdiff${diff < 0 ? ' down' : ''}">${diff === 0 ? 'Same ' + (ref.date <= cut ? 'as 2 weeks ago' : since) : (diff > 0 ? '+' : '−') + esc(fmtSec(Math.abs(diff))) + ' ' + since}</div></div>
    <div class="pgview" role="group" aria-label="Graph range"><button data-pgview="recent" aria-pressed="${!ui.pgAll}">Recent</button><button data-pgview="all" aria-pressed="${!!ui.pgAll}">All</button></div></div>`;
  // Recent: the last 30 days (at least the last 10 training days) on an even minute scale. All: the whole history.
  const lin = !ui.pgAll;
  if(lin){ const from = dateAdd(todayStr(), -30); const r = s.filter(p => p.date >= from); s = r.length >= 10 ? r : s.slice(-10); }
  // The scale grows with her progress, so early on the graph stays small and the first steps get room.
  // The height is a log scale: every doubling of the time gets the same height, so each small step up (about 8%) looks the same size
  // whether she is at 5 seconds or 5 minutes. The grid lines sit one doubling apart, so they are evenly spaced.
  const allTicks = [[2, '2 s'], [4, '4 s'], [8, '8 s'], [15, '15 s'], [30, '30 s'], [60, '1 min'], [120, '2 min'], [240, '4 min'], [480, '8 min'], [900, '15 min'], [1800, '30 min'], [3600, '1 h'], [7200, '2 h'], [14400, '4 h goal']];
  const bestOf = p => (p.maxCalm != null ? p.maxCalm : secOf(p.start));
  const reached = Math.max.apply(null, s.map(p => Math.max(bestOf(p), secOf(p.high))));
  const cap = (allTicks.find(t => t[0] >= reached * 1.25 && t[0] >= 60) || allTicks[allTicks.length - 1])[0];
  let ticks = allTicks.filter(t => t[0] <= cap);
  if(ticks.length > 8){ const L0 = ticks.length; ticks = ticks.filter((t, i) => (L0 - 1 - i) % 2 === 0); }   // counted from the top, so the gaps are all equal
  ticks = [[0, 'Door only']].concat(ticks);
  // The whole progression fits: one column per training day, squeezed to the width of the card. Tap anywhere to pick the nearest day.
  const vis = ui.pgW || 250, n = s.length, W = vis, step = W / n, COL = step;
  const T = 12, H = 200, floor = H - 34, top = T;
  const MIN = 2, MAX = cap;
  const shown = Math.max.apply(null, s.map(p => Math.max(bestOf(p), secOf(p.high), 30)));
  const gap = [15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200].find(g => shown / g <= 4) || 14400;
  const linMax = Math.ceil(shown / gap) * gap;
  if(lin){ ticks = []; for(let v = 0; v <= linMax; v += gap) ticks.push([v, v === 0 ? '0' : v < 60 ? v + ' s' : v >= 3600 ? (v / 3600) + ' h' : (v % 60 ? fmtSec(v) : (v / 60) + ' min')]); }
  const yOf = sec => lin ? floor - (floor - top) * (Math.max(0, sec) / linMax) : sec < MIN ? floor : (floor - 16) - ((floor - 16) - top) * (Math.log(sec / MIN) / Math.log(MAX / MIN));
  const xOf = k => step * (k + 0.5);
  const sel = ui.progSel && s.some(p => p.date === ui.progSel) ? s.findIndex(p => p.date === ui.progSel) : n - 1, selP = s[sel];
  let axis = '', grid = '';
  ticks.forEach(([sec, lab]) => {
    const y = yOf(sec).toFixed(1), goal = sec === 14400;
    grid += `<line x1="0" x2="${W}" y1="${y}" y2="${y}" stroke="var(--line)" stroke-width="1"${goal ? ' stroke-dasharray="4 3"' : ''}/>`;
    axis += `<text x="46" y="${(+y + 3).toFixed(1)}" text-anchor="end" font-size="9" fill="var(--ink-2)">${lab}</text>`;
  });
  let xa = `<line x1="0" x2="${W}" y1="${floor + 12}" y2="${floor + 12}" stroke="var(--ink-2)" stroke-width="1"/>`;
  // Dates: every day when they fit, otherwise every few days. The picked day and the latest day always show.
  const every = Math.max(1, Math.ceil(70 / step));
  const lx = k => Math.min(Math.max(xOf(k), 14), W - 14);
  s.forEach((p, k) => {
    const show = k === sel || ((n - 1 - k) % every === 0 && Math.abs(lx(k) - lx(sel)) >= 50);
    if(show) xa += `<text x="${lx(k).toFixed(1)}" y="${floor + 28}" text-anchor="middle" font-size="9.5" fill="${k === sel ? 'var(--ink)' : 'var(--ink-2)'}"${k === sel ? ' font-weight="700"' : ''}>${p.date.slice(8)}/${p.date.slice(5, 7)}</text>`;
  });
  // Faint bars behind the line: cues she saw without a departure that day.
  const CUE_FULL = 20;   // a bar reaching the top of the graph means 20 cues in a day
  const cueN = s.map(() => 0), cueMax = Math.max.apply(null, cueN.concat([0]));
  const bars = cueMax ? cueN.map((c, k) => c ? `<rect x="${(xOf(k) - Math.min(9, step * 0.38)).toFixed(1)}" y="${(floor + 12 - (Math.min(c, CUE_FULL) / CUE_FULL) * (floor + 12 - top)).toFixed(1)}" width="${Math.min(18, step * 0.76).toFixed(1)}" height="${((Math.min(c, CUE_FULL) / CUE_FULL) * (floor + 12 - top)).toFixed(1)}" rx="3" fill="var(--ink-2)" opacity=".22"/>` : '').join('') : '';
  // Green band behind the selected day.
  const bands = `<rect x="${(sel * step).toFixed(1)}" y="0" width="${step.toFixed(1)}" height="${H}" fill="var(--calm-bg)"/>`;
  // One line through the longest calm rep of each day. When she had to step back, the line dips to the step she restarted on that day (a small hollow dot) and climbs back to her best calm rep, so the setback and the recovery both show.
  let segs = '', starts = '';
  for(let k = 1; k < n; k++){
    const back = s[k - 1].dropped || s[k].easier;
    const prevBest = bestOf(s[k - 1]), best = bestOf(s[k]), st = secOf(s[k].start);
    const ln = (x1, y1, x2, y2, c) => `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${c}" stroke-width="2.5" stroke-linecap="round"/>`;
    if(back && st < prevBest){
      const sx = xOf(k) - Math.min(step * 0.32, 12);
      segs += ln(xOf(k - 1), yOf(prevBest), sx, yOf(st), 'var(--upset)') + ln(sx, yOf(st), xOf(k), yOf(best), 'var(--calm)');
      starts += `<circle cx="${sx.toFixed(1)}" cy="${yOf(st).toFixed(1)}" r="${n > 24 ? 2.2 : 3}" fill="var(--surface)" stroke="var(--upset)" stroke-width="1.8"/>`;
    } else {
      segs += ln(xOf(k - 1), yOf(prevBest), xOf(k), yOf(best), back ? 'var(--upset)' : 'var(--calm)');
    }
  }
  // Last day dropped and nothing after it yet: a short red tail down to the step she was moved to.
  const lp = s[n - 1];
  if(lp.dropped) segs += `<line x1="${xOf(n - 1).toFixed(1)}" y1="${yOf(bestOf(lp)).toFixed(1)}" x2="${(xOf(n - 1) + step * 0.35).toFixed(1)}" y2="${yOf(secOf(lp.dropTo)).toFixed(1)}" stroke="var(--upset)" stroke-width="2.5" stroke-linecap="round"/>`;
  // A held day is a diamond, so it differs from a calm day and a step back by shape as well as colour.
  const dots = s.map((p, k) => { const x = xOf(k), y = yOf(bestOf(p)), r = k === sel ? (n > 24 ? 4 : 5) : (n > 24 ? 2.5 : 3.5);
    if(p.stalled){ const d = r * 1.35; return `<path d="M${x.toFixed(1)} ${(y - d).toFixed(1)}L${(x + d).toFixed(1)} ${y.toFixed(1)}L${x.toFixed(1)} ${(y + d).toFixed(1)}L${(x - d).toFixed(1)} ${y.toFixed(1)}Z" fill="var(--wobble)"/>`; }
    return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r}" fill="${p.maxCalm == null ? 'var(--surface)' : 'var(--calm)'}" stroke="var(--calm)" stroke-width="${p.maxCalm == null ? 2 : 0}"/>`; }).join('');
  const tri = '';
  const hits = s.map((p, k) => `<rect x="${(k * step).toFixed(1)}" y="0" width="${step.toFixed(1)}" height="${H}" fill="transparent" data-progday="${p.date}" style="cursor:pointer"/>`).join('');
  const last = s[n - 1];
  const desc = `Longest calm rep each day. Working step now: ${stepLabel(last.end)}.`;
  const nm = x => x === 0 ? 'front door' : fmtSec(x);
  const short = lv => stepLabel(lv).replace(/^Out for /, '');
  const tags = (selP.stalled ? `<span class="tg stall">Held: no step-up after this day</span>` : '') + (selP.dropped ? `<span class="tg drop">Stepped back from ${esc(short(selP.dropFrom))} to ${esc(short(selP.dropTo))}</span>` : '')
    + (selP.easier ? `<span class="tg drop">Started easier${selP.easier === 'break' ? ' after a break' : ' after a step back'}</span>` : '');
  const cap1 = `<b>${esc(fmtDay(selP.date).replace(/\/\d{4}$/, ''))}</b> · ${esc(short(selP.start))}${selP.end !== selP.start ? ' → ' + esc(short(selP.end)) : ''} · best calm ${selP.maxCalm == null ? 'none' : nm(selP.maxCalm)} · ${selP.calm} calm${selP.alert ? ', ' + selP.alert + ' stress signs' : ''}${selP.mild ? ', ' + selP.mild + ' wobble' + (selP.mild === 1 ? '' : 's') : ''}${selP.esc ? ', ' + selP.esc + ' upset' + (selP.esc === 1 ? '' : 's') : ''}${cueMax ? ' · ' + cueN[sel] + ' cue' + (cueN[sel] === 1 ? '' : 's') : ''}${tags ? '<div class="tgs">' + tags + '</div>' : ''}`;
  return head + `<div class="pgwrap" role="img" aria-label="${esc(desc)}"><svg class="pgaxis" viewBox="0 0 50 ${H}" width="50" height="${H}">${axis}</svg><div class="pgscroll"><svg viewBox="0 0 ${W.toFixed(1)} ${H}" width="${W.toFixed(1)}" height="${H}">${bands}${bars}${grid}${xa}${segs}${dots}${starts}${tri}${hits}</svg></div></div>
    <div class="progcap" aria-live="polite">${cap1}</div>
    <div class="legend"><span><i class="lg-dot"></i>Longest calm rep</span><span><i class="lg-ring"></i>Stepped back</span>${s.some(p => p.stalled) ? '<span><i class="lg-stall"></i>Held</span>' : ''}${cueMax ? '<span><i class="lg-bar"></i>Cues</span>' : ''}</div>
`;
}
function moreSec(id, title, body, forceOpen){
  if(!body) return '';
  const open = forceOpen || (ui.moreOpen && ui.moreOpen[id]);
  return `<details class="msec" data-sec="${id}"${open ? ' open' : ''}><summary>${esc(title)}</summary><div class="stack">${body}</div></details>`;
}
function renderMore(){
  const a = ui.alone;
  const perm = ('Notification' in window) ? Notification.permission : 'unsupported';
  let alone;
  if(!a) alone = `<div class="hint">For absences outside training (a sitter cancelled, an errand). It never changes your step.</div><button class="btn sm" data-action="aloneopen">Log time she was really alone</button>`;
  else alone = `<div class="hint">For absences outside training (a sitter cancelled, an errand). It never changes your step.</div>
      <input class="txt" id="aloneMin" type="number" inputmode="numeric" min="1" placeholder="Minutes" value="${esc(a.minutes || '')}">
      <div class="chips">${['calm','alert','mild','escalated'].map(o => `<button class="chip" data-aout="${o}" aria-pressed="${a.outcome===o}">${OUT_NAME[o]}</button>`).join('')}<button class="chip" data-action="alonetraz" aria-pressed="${!!a.trazodone}">Trazodone given</button></div>
      <textarea class="note" id="aloneNote" placeholder="What happened? Dictate if you like.">${esc(a.notes || '')}</textarea>
      <button class="btn sm primary" data-action="alonesave">Save</button><button class="link" data-action="aloneclose">Cancel</button>`;
  const step = `<div class="hint">Use this once to start where she really is, or to move by hand. Earlier reps stop counting.</div>
      <select class="txt" id="baseSel">${Array.from({length:TOP+1},(_,i) => `<option value="${i}" ${i===stateNow(ladderEntries(), place).level?'selected':''}>${i+1}. ${esc(stepLabel(i))}</option>`).join('')}</select>
      <button class="btn sm" data-action="setbase">Set step for ${esc(PLACE_NAME[place])}</button>`;
  const notif = `<div class="hint">${pushOn ? 'On for this device.' : perm === 'denied' ? 'Blocked in iOS settings for this app.' : perm === 'unsupported' ? 'Open this from the Home Screen icon to turn them on.' : 'Off on this device.'}</div>
      ${pushOn ? '<button class="btn sm" data-action="pushtest">Send a test notification</button>' : (perm === 'denied' || perm === 'unsupported' ? '' : '<button class="btn sm primary" data-action="pushon">Turn on notifications</button>')}`;
  const pace = `<div class="hint">Gentle limits that show a "wind down" card instead of the next rep. You can always tap "Keep training" to carry on.</div>
      <div class="toggle"><div><b>Evening stop at 20:30</b></div><button class="chip" data-action="opttoggle" data-opt="eve" aria-pressed="${optOn('eve')}">${optOn('eve') ? 'On' : 'Off'}</button></div>
      <div class="toggle"><div><b>Stop after two sessions</b><span class="hint">Off by default. The daily rep limits end the day.</span></div><button class="chip" data-action="opttoggle" data-opt="2s" aria-pressed="${optOn('2s')}">${optOn('2s') ? 'On' : 'Off'}</button></div>`;
  const backup = `<button class="btn sm" data-action="export">Download backup</button>
      <label class="btn sm" style="text-align:center">Import a backup file<input type="file" id="importFile" accept="application/json,.json" hidden></label>`;
  $('moreList').innerHTML =
    moreSec('week', 'This week vs last week', weekHtml()) +
    moreSec('alone', 'Real alone time', alone, !!a) +
    moreSec('step', 'Set my step', step) +
    moreSec('claude', 'Claude link', `<div class="hint">Optional. Paste the web address of your Churro project from your Claude account (open the project, copy the address). "Request feedback" will open it. Leave empty to open a new chat.</div><input class="txt" id="claudeUrl" type="url" placeholder="https://claude.ai/project/..." value="${esc(lsGet('pt-claude-url') || '')}"><button class="btn sm" data-action="saveclaudeurl">Save link</button>`) +
    moreSec('notif', 'Notifications', notif) +
    moreSec('backup', 'Backup and import', backup) +
    `<div class="status" id="dbStatus"></div>
    <div class="status">App version ${APP_VERSION}${typeof LOGIC_VERSION !== 'undefined' && LOGIC_VERSION !== APP_VERSION ? ' · rules file ' + LOGIC_VERSION + '. Close the app completely and open it again to update.' : ''}</div>
    <button class="btn sm" data-action="signout">Sign out</button>`;
}
document.addEventListener('toggle', ev => { const d = ev.target; if(d && d.classList && d.classList.contains('msec')){ ui.moreOpen = ui.moreOpen || {}; ui.moreOpen[d.dataset.sec] = d.open; } }, true);

function render(opts){
  if(!session) return;
  if(ui.mode === 'idle') place = dayPlace();
  renderDay(); renderPlace(); renderPocket(); renderPos(); renderToday(); renderCues(); renderLog();
  if(!ui.alone || !document.activeElement || !$('moreList').contains(document.activeElement)) renderMore();
  if(ui.mode !== 'run' || (opts && opts.rep)){
    // do not wipe a note the user is typing
    const typing = document.activeElement && document.activeElement.id === 'fbNote';
    if(!typing || (opts && opts.rep)) renderRep();
  }
  setSync();
}
function setStatus(t){ const s = $('dbStatus'); if(s) s.textContent = t; }

// ---------- timer ----------
function saveActive(){
  if(ui.mode === 'idle') lsDel('pt-active');
  else lsSet('pt-active', JSON.stringify({ mode: ui.mode, rep: ui.rep }));
}
function loadActive(){
  try{
    const a = JSON.parse(lsGet('pt-active') || 'null');
    if(a && a.rep && ['prep','run','outcome'].includes(a.mode)){ ui.mode = a.mode; ui.rep = a.rep; place = a.rep.place || place; }
  }catch(e){}
}
function tick(){
  const r = ui.rep;
  if(ui.mode !== 'run' || !r) return;
  const el = (Date.now() - r.startedAt) / 1000;
  const clock = $('tClock');
  if(!clock) return;
  const timed = r.kind === 'dep' && r.step >= FIRST_OUT;
  if(timed){
    const target = DUR[r.step];
    const remaining = target - el;
    if(remaining > 0){ clock.textContent = clockStr(Math.ceil(remaining)); clock.classList.remove('over'); }
    else {
      clock.textContent = '+' + clockStr(-remaining); clock.classList.add('over');
      if(!r.alerted){
        r.alerted = true; saveActive(); beep();
        const n = $('tNote'); if(n){ n.textContent = 'Time is up. Go back in calmly.'; n.classList.add('alert'); }
      }
    }
    const f = $('tFill'); if(f) f.style.width = Math.min(100, el / target * 100) + '%';
  } else clock.textContent = clockStr(el);
}
function startTicking(){ stopTicking(); tickTimer = setInterval(tick, 250); acquireWake(); }
function stopTicking(){ if(tickTimer){ clearInterval(tickTimer); tickTimer = null; } releaseWake(); }
function acquireWake(){ try{ if(navigator.wakeLock) navigator.wakeLock.request('screen').then(l => { wakeLock = l; }).catch(()=>{}); }catch(e){} }
function releaseWake(){ try{ if(wakeLock){ wakeLock.release(); wakeLock = null; } }catch(e){} }
function beep(){
  try{
    if(!audio) audio = new (window.AudioContext || window.webkitAudioContext)();
    const t = audio.currentTime;
    [0, 0.3, 0.6].forEach(o => { const os = audio.createOscillator(), g = audio.createGain(); os.frequency.value = 880; g.gain.value = 0.15; os.connect(g); g.connect(audio.destination); os.start(t + o); os.stop(t + o + 0.18); });
  }catch(e){}
  try{ if(navigator.vibrate) navigator.vibrate([200,100,200]); }catch(e){}
}
function primeAudio(){ try{ if(!audio) audio = new (window.AudioContext || window.webkitAudioContext)(); if(audio.state === 'suspended') audio.resume(); }catch(e){} }
let lastWaitUntil = 0, notifiedFor = 0, baseTitle = document.title;
function readyAlert(){
  beep();
  try{ document.title = 'Ready: next rep'; setTimeout(() => { document.title = baseTitle; }, 60000); }catch(e){}
}

// ---------- actions ----------
async function flushNote(){
  const f = ui.feedback;
  if(!f || !f.id) return;
  const noteEl = $('fbNote');
  if(noteEl) f.note = noteEl.value;
  const e = repMap.get(f.id); if(!e) return;
  const patch = {};
  const note = (f.note || '').trim();
  if(note !== (e.notes || '')) patch.notes = note;
  const pk = f.pocket.join(', ');
  if(pk !== (e.pocket || '')) patch.pocket = pk;
  if(JSON.stringify(f.tags) !== JSON.stringify(e.tags || [])) patch.tags = f.tags.slice();
  if(!!f.walked !== !!e.walked) patch.walked = !!f.walked;
  if(!!f.partner !== !!e.partner) patch.partner = !!f.partner;
  if(!Object.keys(patch).length) return;
  putEntry(Object.assign({}, e, patch));
  const s = $('fbSaved'); if(s) s.textContent = 'Saved.';
}
let noteTimer = null;
function noteChanged(){ clearTimeout(noteTimer); noteTimer = setTimeout(flushNote, 700); }

async function saveRep(outcome){
  const r = ui.rep;
  if(!r) return;
  await flushNote();
  const date = todayStr();
  const live = ladderEntries();
  const before = stateNow(live, r.place);
  const base = { v:3, id: uuid(), place:r.place, date, actualSec:r.actualSec, outcome, notes:'', createdAt: Date.now() };
  if(isMedicated()) base.medicated = true;
  let data, msg;
  if(r.kind === 'rest'){
    data = Object.assign(base, { kind:'rest', minutes: Math.round(r.actualSec/60) });
    msg = outcome === 'escalated' ? ['Rest block was rough.', 'Shorten the next one or do it with the door open.'] : ['Logged.', 'Rest blocks do not change your step.'];
  } else {
    data = Object.assign(base, { kind:'dep', ladderVer: LADDER_VER, level: before.level, step:r.step, early: !!r.early });
    if(DUR[r.step] != null) data.targetSec = DUR[r.step];
    if(r.byPlan) data.byPlan = true;
    if(DUR[r.step] != null && r.step >= FIRST_OUT && DUR[r.step] <= UNTIMED_MAX){ data.actualSec = DUR[r.step]; data.byPlan = true; }   // short reps: the planned time, never the time between taps
    if(r.warm) data.warm = true;
    if(data.medicated) msg = ['Logged as medicated.', 'It does not move your step.'];
    else {
      const after = stateNow(live.concat([data]), r.place);
      msg = coachMsg(after.lastEvent, after);
    }
  }
  if(r.kind === 'dep' && r.pre) data.tags = [r.pre];
  ui.feedback = { outcome, msg, id:data.id, kind:r.kind, medicated:!!data.medicated, open:false, note:'', pocket:[], tags:(data.tags || []).slice(), walked:false, partner:false, pre:r.pre || null };
  const timeId = r.queueId; const forgotId = r.forgotId;
  ui.mode = 'idle'; ui.rep = null; saveActive(); stopTicking();
  putEntry(data);
  qCancelId(timeId); qCancelId(forgotId);
  render({ rep:true });
  if(r.kind === 'dep') scheduleReady();
}

async function scheduleForgot(r, planSec){
  const id = await qInsert({ fire_at: new Date(r.startedAt + (planSec + 20 * 60) * 1000).toISOString(), kind:'forgot', tag:'forgot', title:rnd(FORGOT_MSGS)[0], body:'', open:'' });
  if(id && ui.rep && ui.rep === r){ r.forgotId = id; saveActive(); }
}
// Steps shorter than 5 minutes have no timer: she watches the camera, and the planned time is logged. From 5 minutes on there is a timer, which can be skipped.
const UNTIMED_MAX = 299;
function startRep(step){
  flushNote();
  ui.feedback = null; ui.override = false;
  qCancelKind('ready');
  const rep = { kind:'dep', step, place, startedAt:null, alerted:false, pre: ui.pre || null };
  ui.pre = null;
  { // Remember whether this is the app's warm-up rep: warm-ups do not use up the day's longer-rep limit.
    const live = ladderEntries(), st0 = stateNow(live, place);
    const nx0 = pickFor(live, place, Date.now(), effPocket(st0), ceilingFor(new Date(), dayType()));
    if(nx0.kind === 'warmup' && nx0.step === step) rep.warm = true;
  }
  if(step >= FIRST_OUT && DUR[step] > UNTIMED_MAX){ ui.mode = 'prep'; ui.rep = rep; }
  else if(step >= FIRST_OUT){ rep.untimed = true; rep.startedAt = Date.now(); ui.mode = 'run'; ui.rep = rep; primeAudio(); startTicking(); scheduleForgot(rep, 60); scheduleTimeup(rep, DUR[step]); }
  else { rep.startedAt = Date.now(); ui.mode = 'run'; ui.rep = rep; primeAudio(); startTicking(); scheduleForgot(rep, 60); }
  saveActive(); render({ rep:true });
}
async function goOut(){
  primeAudio();
  const r = ui.rep;
  r.startedAt = Date.now(); ui.mode = 'run';
  saveActive(); startTicking(); render({ rep:true });
  const target = DUR[r.step];
  scheduleForgot(r, target || 60);
  if(target > 300) scheduleTimeup(r, target);
}
// Push notification when the time is up (works while you are in the Furbo app).
async function scheduleTimeup(r, target){
  const tm = rnd(TIMEUP_MSGS);
  const id = await qInsert({ fire_at: new Date(r.startedAt + target * 1000).toISOString(), kind:'timeup', tag:'timeup', urgent:true, title:tm[0], body:tm[1] + ' ' + stepLabel(r.step) + ' done.', open:'' });
  if(id && ui.rep){ ui.rep.queueId = id; saveActive(); }
}
function finishRun(early){
  const r = ui.rep; if(!r) return;
  r.actualSec = Math.round((Date.now() - r.startedAt) / 1000);
  if(r.untimed && !early){ r.actualSec = DUR[r.step]; r.byPlan = true; }
  stopTicking();
  if(early){ r.early = true; saveRep('escalated'); return; }
  qCancelId(r.queueId);
  ui.mode = 'outcome'; saveActive(); render({ rep:true });
}
function cancelRep(){
  if(ui.rep){ qCancelId(ui.rep.queueId); qCancelId(ui.rep.forgotId); }
  ui.mode = 'idle'; ui.rep = null; saveActive(); stopTicking(); render({ rep:true });
  scheduleReady();
}
function undoLast(){
  const f = ui.feedback; if(!f || !f.id) return;
  const e = repMap.get(f.id);
  if(e) putEntry(Object.assign({}, e, { voided:true }));
  ui.feedback = null; render({ rep:true }); scheduleReady();
}

// ---------- push ----------
function b64ToU8(s){
  const p = '='.repeat((4 - s.length % 4) % 4), b = (s + p).replace(/-/g,'+').replace(/_/g,'/'), raw = atob(b);
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}
async function swReg(){ if(!('serviceWorker' in navigator)) return null; try{ return await navigator.serviceWorker.ready; }catch(e){ return null; } }
async function checkPush(){
  try{
    const reg = await swReg();
    const sub = reg && reg.pushManager ? await reg.pushManager.getSubscription() : null;
    pushOn = !!sub && Notification.permission === 'granted';
    if(pushOn && sub && session) savePushSub(sub);
  }catch(e){ pushOn = false; }
}
async function savePushSub(sub){
  if(!sb || !session || !online) return;
  try{ await sb.from('pt_push_subs').upsert({ user_id: session.user.id, endpoint: sub.endpoint, sub: sub.toJSON() }, { onConflict:'endpoint' }); }catch(e){}
}
async function enablePush(){
  try{
    const perm = await Notification.requestPermission();
    if(perm !== 'granted'){ setStatus('Notifications were not allowed.'); renderMore(); return; }
    const reg = await swReg();
    if(!reg){ setStatus('Notifications need the Home Screen app.'); return; }
    const sub = await reg.pushManager.subscribe({ userVisibleOnly:true, applicationServerKey: b64ToU8(CFG.VAPID_PUBLIC) });
    await savePushSub(sub);
    pushOn = true; renderMore(); setStatus('Notifications are on. Send a test to check.');
  }catch(e){ setStatus('Could not turn on notifications: ' + (e && e.message || e)); }
}
async function testPush(){
  const tt = rnd(TEST_MSGS);
  const id = await qInsert({ fire_at: new Date().toISOString(), kind:'test', tag:'test', urgent:true, title:tt[0], body:tt[1], open:'' });
  setStatus(id ? 'Test queued. It should arrive within a minute.' : 'Could not queue the test. Are you online?');
}

// ---------- import / export ----------
function exportBackup(){
  const payload = { exportedAt: new Date().toISOString(), reps: entries.map(e => Object.assign({}, e, e.kind === 'dep' ? { stepId: idOf(e.step), levelId: e.level != null ? idOf(e.level) : undefined } : {})), days };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type:'application/json' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'churro-backup-' + todayStr() + '.json';
  document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
async function importFile(file){
  try{
    const j = JSON.parse(await file.text());
    const byLegacy = new Map();
    repMap.forEach(e => { if(e.legacyId) byLegacy.set(e.legacyId, e); });
    let n = 0;
    (j.reps || []).forEach(x => {
      const lid = x.legacyId || x.id;
      const e = normalizeEntry(Object.assign({}, x));
      e.legacyId = lid;
      if(!e.date || !e.kind) return;
      if(!e.createdAt) e.createdAt = Date.parse(e.date + 'T12:00:00');
      const ex = lid && byLegacy.get(lid);
      if(ex){
        // same entry imported before: update it in place (so a corrected file never makes duplicates)
        if(JSON.stringify(rowOf(Object.assign({}, e, { id: ex.id })).data) === JSON.stringify(rowOf(ex).data) && ex.kind === e.kind) return;
        e.id = ex.id; if(ex.voided) e.voided = true;
      } else e.id = uuid();
      repMap.set(e.id, e); outbox.push({ t:'rep', row: rowOf(e) }); n++;
    });
    if(j.days){ Object.keys(j.days).forEach(d => { if(!days[d]) putDay(d, j.days[d]); }); }
    rebuild(); cacheSave(); flushOutbox(); render();
    setStatus(n ? 'Imported or updated ' + n + ' entries.' : 'Nothing new to import. Everything in the file is already here.');
  }catch(e){ setStatus('That file could not be read.'); }
}

// ---------- events ----------
document.addEventListener('click', ev => {
  const t = ev.target.closest('button');
  if(!t) return;
  if(t.id === 'dayChip'){ openDaySheet(); return; }
  if(t.dataset.daytype){ putDay(todayStr(), { day_type: t.dataset.daytype, place: dayState().place || 'home' }); openDaySheet(); render(); return; }
  if(t.dataset.place){ putDay(todayStr(), { place: t.dataset.place }); if(ui.mode === 'idle') place = t.dataset.place; ui.feedback = null; openDaySheet(); render({ rep:true }); return; }
  if(t.dataset.pocket){ if(ui.mode === 'idle'){ pocket = parseInt(t.dataset.pocket, 10); lsSet('pt-pocket', String(pocket)); render({ rep:true }); } return; }
  if(t.dataset.out){ saveRep(t.dataset.out); return; }
  if(t.dataset.tag){ if(ui.feedback){ const f = ui.feedback; f.note = ($('fbNote') && $('fbNote').value) || f.note; const k = t.dataset.tag; f.pocket = f.pocket.includes(k) ? f.pocket.filter(x => x !== k) : f.pocket.concat(k); flushNote(); renderRep(); } return; }
  if(t.dataset.pre){ if(ui.feedback){ const f = ui.feedback; f.note = ($('fbNote') && $('fbNote').value) || f.note; const k = t.dataset.pre; const had = f.tags.includes(k); f.tags = f.tags.filter(x => !PRE_STATES.some(p => p[0] === x)); if(!had) f.tags.push(k);
    flushNote().then(() => {
      // The tag can change how the rep counts (a restless start), so refresh the advice for the rep she just logged.
      const e = repMap.get(f.id);
      if(e && e.kind === 'dep' && !e.medicated){ const after = stateNow(ladderEntries(), e.place); const last = depsFor(ladderEntries(), e.place).slice(-1)[0]; if(last && last.id === e.id) f.msg = coachMsg(after.lastEvent, after); }
      renderRep(); renderToday();
    }); } return; }
  if(t.dataset.tgroup){ ui.tgOpen = ui.tgOpen || {}; const g = t.dataset.tgroup; ui.tgOpen[g] = !ui.tgOpen[g]; if(ui.feedback){ ui.feedback.note = ($('fbNote') && $('fbNote').value) || ui.feedback.note; } renderRep(); return; }
  if(t.dataset.rtag){ if(ui.feedback){ const f = ui.feedback; f.note = ($('fbNote') && $('fbNote').value) || f.note; const k = t.dataset.rtag; f.tags = f.tags.includes(k) ? f.tags.filter(x => x !== k) : f.tags.concat(k); flushNote(); renderRep(); } return; }
  if(t.dataset.setout){ const e = repMap.get(t.dataset.id); if(e){ putEntry(Object.assign({}, e, { outcome: t.dataset.setout })); render({ rep:true }); } return; }
  if(t.dataset.aout){ ui.alone.outcome = t.dataset.aout; ui.alone.minutes = $('aloneMin').value; ui.alone.notes = $('aloneNote').value; renderMore(); return; }
  switch(t.dataset.action){
    case 'start': startRep(parseInt(t.dataset.step, 10)); break;
    case 'go': goOut(); break;
    case 'back': finishRun(false); break;
    case 'skiptimer': { const r = ui.rep; if(r){ r.actualSec = DUR[r.step]; r.byPlan = true; stopTicking(); qCancelId(r.queueId); ui.mode = 'outcome'; saveActive(); render({ rep:true }); } break; }
    case 'useplan': { const r = ui.rep; if(r){ r.actualSec = DUR[r.step]; r.byPlan = true; saveActive(); render({ rep:true }); } break; }
    case 'early': finishRun(true); break;
    case 'cancel': case 'discard': cancelRep(); break;
    case 'cueadd': cuesAdd(1); renderCues(); renderProgressBox(); break;
    case 'cuesub': cuesAdd(-1); renderCues(); renderProgressBox(); break;
    case 'override': ui.override = true; renderRep(); break;
    case 'fbsame': if(ui.feedback){ const d = lastRepDetails(); if(d){ const f = ui.feedback; f.note = ($('fbNote') && $('fbNote').value) || f.note; f.tags = Array.from(new Set(f.tags.concat(d.tags))); f.pocket = d.pocket.slice(); f.walked = d.walked; f.partner = d.partner; flushNote(); renderRep(); } } break;
    case 'fbopen': if(ui.feedback){ ui.feedback.note = ($('fbNote') && $('fbNote').value) || ui.feedback.note; ui.feedback.open = true; renderRep(); } break;
    case 'walked': if(ui.feedback){ ui.feedback.note = ($('fbNote') && $('fbNote').value) || ui.feedback.note; ui.feedback.walked = !ui.feedback.walked; flushNote(); renderRep(); } break;
    case 'partner': if(ui.feedback){ ui.feedback.note = ($('fbNote') && $('fbNote').value) || ui.feedback.note; ui.feedback.partner = !ui.feedback.partner; flushNote(); renderRep(); } break;
    case 'undo': undoLast(); break;
    case 'fbdone': flushNote().then(() => { ui.feedback = null; renderRep(); }); break;
    case 'fbdiscard': {
      const f = ui.feedback; const e = f && f.id && repMap.get(f.id);
      if(e){ const c = Object.assign({}, e); c.notes = ''; delete c.pocket; delete c.tags; delete c.walked; delete c.partner; putEntry(c); }
      ui.feedback = null; renderRep(); break;
    }
    case 'toggleall': ui.showAll = !ui.showAll; renderLog(); break;
    case 'void': { const e = repMap.get(t.dataset.id); if(e){ putEntry(Object.assign({}, e, { voided: !e.voided })); render({ rep:true }); scheduleReady(); } break; }
    case 'edit': ui.editId = ui.editId === t.dataset.id ? null : t.dataset.id; ui.confirmDel = null; renderLog(); break;
    case 'editsave': { const e = repMap.get(t.dataset.id); const n = $('editNote'); if(e && n) putEntry(Object.assign({}, e, { notes: n.value.trim() })); ui.editId = null; render({ rep:true }); break; }
    case 'del': { const id = t.dataset.id; if(ui.confirmDel !== id){ ui.confirmDel = id; renderLog(); } else { ui.confirmDel = null; ui.editId = null; removeEntry(id); render({ rep:true }); } break; }
    case 'daysheet': openDaySheet(); break;
    case 'steps': openSteps(); break;
    case 'helpdismiss': lsSet('pt-help-dismiss', todayStr()); renderRep(); break;
    case 'medtoggle': putDay(todayStr(), { medicated: !isMedicated() });
      // stamp today's existing reps so the ladder ignores (or counts) them consistently
      liveEntries().filter(e => e.kind === 'dep' && e.date === todayStr()).forEach(e => { const m = isMedicated(); if(!!e.medicated !== m) putEntry(Object.assign({}, e, { medicated: m })); });
      openDaySheet(); render({ rep:true }); break;
    case 'medother': {
      const d = ($('medDate') || {}).value; if(!d || d > todayStr()) break;
      ui.medDate = d;
      const m = !(days[d] && days[d].medicated);
      putDay(d, { medicated: m });
      liveEntries().filter(e => e.kind === 'dep' && e.date === d).forEach(e => { if(!!e.medicated !== m) putEntry(Object.assign({}, e, { medicated: m })); });
      openDaySheet(); render({ rep:true }); break;
    }
    case 'closesheet': $('daySheet').close(); $('eodSheet').close(); $('stepsSheet').close(); break;
    case 'eod': openEod(); render({ rep:true }); break;
    case 'reopenday': reopenDay(); break;
    case 'restok': lsSet('pt-rest-ok', todayStr()); render({ rep:true }); break;
    case 'sesok': lsSet('pt-ses-ok', todayStr()); render({ rep:true }); break;
    case 'eveok': lsSet('pt-eve-ok', todayStr()); render({ rep:true }); break;
    case 'opttoggle': { const k = t.dataset.opt; lsSet('pt-opt-' + k, optOn(k) ? '0' : '1'); renderMore(); render({ rep:true }); break; }
    case 'eodsend': sendEod(); break;
    case 'saveclaudeurl': { const v = ($('claudeUrl').value || '').trim(); if(v && !/^https:\/\/claude\.ai\//.test(v)){ setStatus('That does not look like a claude.ai link.'); break; } lsSet('pt-claude-url', v); setStatus(v ? 'Saved.' : 'Cleared. It will open a new chat.'); break; }
    case 'aloneopen': ui.alone = { minutes:'', outcome:'calm', notes:'' }; renderMore(); break;
    case 'alonetraz': ui.alone.minutes = $('aloneMin').value; ui.alone.notes = $('aloneNote').value; ui.alone.trazodone = !ui.alone.trazodone; renderMore(); break;
    case 'aloneclose': ui.alone = null; renderMore(); break;
    case 'alonesave': {
      const m = parseInt($('aloneMin').value, 10);
      if(!m){ setStatus('Enter the minutes.'); break; }
      putEntry({ v:3, id: uuid(), kind:'alone', date: todayStr(), createdAt: Date.now(), minutes: m, outcome: ui.alone.outcome, notes: $('aloneNote').value.trim(), trazodone: !!ui.alone.trazodone });
      ui.alone = null; render({ rep:true }); setStatus('Logged.'); break;
    }
    case 'setbase': { const lv = parseInt($('baseSel').value, 10); if(!confirm('Set your step for ' + PLACE_NAME[place] + ' to: ' + stepLabel(lv) + '? Reps before now stop counting.')) break; putEntry({ v:3, id: uuid(), kind:'baseline', place, date: todayStr(), createdAt: Date.now(), level: lv, from: stateNow(ladderEntries(), place).level, outcome:'baseline', notes:'' }); render({ rep:true }); setStatus('Step set.'); break; }
    case 'pushon': enablePush(); break;
    case 'pushtest': testPush(); break;
    case 'export': exportBackup(); break;
    case 'signout': if(sb) sb.auth.signOut(); break;
  }
});
document.addEventListener('input', ev => { if(ev.target.id === 'fbNote' && ui.feedback){ ui.feedback.note = ev.target.value; noteChanged(); } });
document.addEventListener('focusout', ev => { if(ev.target.id === 'fbNote') flushNote(); });
document.addEventListener('change', ev => { if(ev.target.id === 'medDate'){ ui.medDate = ev.target.value; openDaySheet(); return; } if(ev.target.id === 'importFile' && ev.target.files[0]) importFile(ev.target.files[0]); });
window.addEventListener('online', () => { online = true; setSync(); flushOutbox().then(pullAll); });
window.addEventListener('offline', () => { online = false; setSync(); });
document.addEventListener('visibilitychange', () => {
  if(document.visibilityState === 'visible'){ if(ui.mode === 'run') { acquireWake(); tick(); } flushOutbox().then(pullAll); checkPush(); }
});
if('serviceWorker' in navigator){
  navigator.serviceWorker.addEventListener('message', ev => {
    if(ev.data && ev.data.open === 'day') openDaySheet();
    if(ev.data && ev.data.open === 'eod') openEod();
    if(ev.data && ev.data.open === 'more') openMore();
  });
}

// ---------- boot ----------
function showLogin(msg){ $('app').hidden = true; $('loginView').hidden = false; $('loginErr').textContent = msg || ''; }
async function onSession(s){
  session = s;
  if(!s){ showLogin(); return; }
  $('loginView').hidden = true; $('app').hidden = false;
  cacheLoad(); render({ rep:true });
  try{ await sb.from('pt_settings').upsert({ user_id: s.user.id, tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Zurich' }, { onConflict:'user_id' }); }catch(e){}
  await flushOutbox(); await pullAll(); subscribeRealtime(); checkPush();
}
async function boot(){
  loadActive();
  if('serviceWorker' in navigator){ try{ navigator.serviceWorker.register('sw.js'); }catch(e){} }
  if(!CFG.SUPABASE_URL || !CFG.SUPABASE_KEY || /PASTE/.test(CFG.SUPABASE_KEY)){ showLogin('This app is not configured yet (config.js).'); return; }
  sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_KEY);
  $('loginForm').addEventListener('submit', async ev => {
    ev.preventDefault(); $('loginErr').textContent = 'Signing in…';
    const { error } = await sb.auth.signInWithPassword({ email: $('email').value.trim(), password: $('password').value });
    if(error) $('loginErr').textContent = error.message;
  });
  sb.auth.onAuthStateChange((_e, s) => { if(!session || !s || s.user.id !== session.user.id) onSession(s); else session = s; });
  const { data } = await sb.auth.getSession();
  if(data && data.session && !session) onSession(data.session);
  else if(!data.session) showLogin();
  if(ui.mode === 'run') startTicking();
  setInterval(() => {
    if(!session || ui.mode !== 'idle') return;
    const w = waitInfo(), c = $('waitClock');
    if(w){ lastWaitUntil = w.until; if(c) c.textContent = clockStr(w.remaining / 1000); }
    else if(c){ renderRep(); }
    if(!w && lastWaitUntil && lastWaitUntil !== notifiedFor){ notifiedFor = lastWaitUntil; readyAlert(); }
  }, 1000);
}
boot();
document.addEventListener('keydown', ev => { const c2 = ev.target && ev.target.classList && ev.target.classList.contains('tapbox'); if(c2 && (ev.key === 'Enter' || ev.key === ' ')){ ev.preventDefault(); ui.showSteps = !ui.showSteps; renderRep(); } });
document.addEventListener('keydown', ev => { const c = ev.target && ev.target.id === 'posCard'; if(c && (ev.key === 'Enter' || ev.key === ' ')){ ev.preventDefault(); openSteps(); } });
document.addEventListener('click', ev => { if(ev.target.closest('#posCard') && !ev.target.closest('button')) openSteps(); });
document.addEventListener('click', ev => { if(ev.target.closest('.tapbox') && !ev.target.closest('button')){ ui.showSteps = !ui.showSteps; renderRep(); } });
// Tap outside a sheet (on the dimmed background) to close it.
document.addEventListener('click', ev => {
  const d = ev.target;
  if(!d || d.tagName !== 'DIALOG' || !d.open) return;
  const r = d.getBoundingClientRect();
  if(ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom) d.close();
});
// Tap a day on the progress graph to see it. Opening the card scrolls the graph to today unless she has scrolled it herself.
document.addEventListener('click', ev => { const d = ev.target.closest && ev.target.closest('[data-progday]'); if(d){ ui.progSel = d.getAttribute('data-progday'); ui.progUser = true; renderProgressBox(); } });
// Graph range: Recent or All, remembered on this device.
try { ui.pgAll = localStorage.getItem('pgAll') === '1'; } catch(e){}
document.addEventListener('click', ev => { const b = ev.target.closest && ev.target.closest('[data-pgview]'); if(b){ ui.pgAll = b.getAttribute('data-pgview') === 'all'; try { localStorage.setItem('pgAll', ui.pgAll ? '1' : '0'); } catch(e){} ui.progSel = null; ui.progUser = false; renderProgressBox(); } });
