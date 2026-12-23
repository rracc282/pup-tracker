const LOGIC_VERSION = '124';
// Pure training logic. No DOM, no network. Loaded by index.html and tested in node.
// One ladder. Steps 0-5: a cue while she watches. 6-12: cues while she is behind the closed door. 13 and up: seconds spent outside.
// Time outside per step. Every step has a stable id ('out.<seconds>'), so inserting steps never changes saved history.
// Jumps between steps are mostly 25-40% (from 12% to 50% at the extremes) so the ladder moves in small increments.
const BASE_DUR = [null,null,null,null,null,null,null,null,null,null,null,null,0,2,3,4,5,7,10,12,15,20,25,30,40,50,60,75,90,120,150,180,240,300,360,420,480,600,750,900,1200,1500,1800,2220,2700,3600,4500,5400,7200,9000,10800,14400];
// From 31 Oct 2026 the time outside moves in small steps of about 8 to 10%. The old steps are all still on the list (so history never changes);
// extra whole-second steps are inserted between them wherever the gap is more than 10%.
const FINE_MAX = 1.08;
function fineUnit(s){ return s < 100 ? 1 : s < 400 ? 5 : s < 1200 ? 15 : s < 3600 ? 30 : 60; }
function buildDur(){
  const out = BASE_DUR.slice();
  const res = [];
  for(let i = 0; i < out.length; i++){
    res.push(out[i]);
    const a = out[i], b = out[i + 1];
    if(a == null || b == null || a < 2 || b / a <= FINE_MAX + 1e-9) continue;
    const n = Math.ceil(Math.log(b / a) / Math.log(FINE_MAX) - 1e-9);
    let last = a;
    for(let k = 1; k < n; k++){
      const u = fineUnit(a), v = Math.round(a * Math.pow(b / a, k / n) / u) * u;
      if(v > last && v < b){ res.push(v); last = v; }
    }
  }
  return res;
}
const DUR_V1 = buildDur();   // the set of times before the finer set was added
// A finer set of times: wherever two neighbouring times are more than 3% apart, whole-second (or 5 s, 15 s ...) times are added in between. All the earlier times stay, so saved reps keep their names.
const FINE2_MAX = 1.03;
function buildDur2(){
  const res = [];
  for(let i = 0; i < DUR_V1.length; i++){
    res.push(DUR_V1[i]);
    const a = DUR_V1[i], b = DUR_V1[i + 1];
    if(a == null || b == null || a < 2 || b / a <= FINE2_MAX + 1e-9) continue;
    const n = Math.ceil(Math.log(b / a) / Math.log(FINE2_MAX) - 1e-9);
    let last = a;
    for(let k = 1; k < n; k++){
      const u = a < 40 ? 1 : fineUnit(a), v = Math.round(a * Math.pow(b / a, k / n) / u) * u;
      if(v > last && v < b){ res.push(v); last = v; }
    }
  }
  return res;
}
const PT_LADDER = (typeof process !== 'undefined' && process.env) ? process.env.PT_LADDER : null;   // 'base' and 'v1': older sets of times, only for the old tests
const DUR = PT_LADDER === 'base' ? BASE_DUR.slice() : PT_LADDER === 'v1' ? DUR_V1 : buildDur2();
const IS_V1 = DUR.map(x => DUR_V1.indexOf(x) >= 0);   // true for the times that existed before the finer set
const COARSE_SET = new Set(BASE_DUR.map((s, i) => i < 13 ? 'c' + i : 'o' + s));
function isCoarse(i){ return i < 13 ? true : COARSE_SET.has('o' + DUR[i]); }
// The step before this one on the old (coarse) ladder. Used to replay history exactly as it happened.
function prevCoarse(i){ let j = i - 1; while(j > 0 && !isCoarse(j)) j--; return Math.max(0, j); }
function nextCoarse(i){ let j = i + 1; while(j < DUR.length - 1 && !isCoarse(j)) j++; return Math.min(DUR.length - 1, j); }
function downCoarse(i, n){ for(let k = 0; k < n; k++) i = prevCoarse(i); return i; }
// The highest step that is at most `ratio` times this step's time (never below the front-door step, and always lower than the step itself).
function downRatio(i, ratio, date){
  if(i <= FIRST_OUT) return Math.max(0, i - 1);
  const t = DUR[i] * ratio + 1e-9; let j = FIRST_OUT;
  const old = date != null && !planOn(date);   // before the daily plan the earlier set of times is used, so past days read the same as before
  for(let k = FIRST_OUT; k < i; k++) if(DUR[k] <= t && (!old || IS_V1[k])) j = k;
  return Math.min(j, i - 1);
}
function nextV1(i){ let j = i + 1; while(j < TOP && !IS_V1[j]) j++; return j; }
// The ladder before the extra steps were added. Only used to read old saved step numbers that have no step name.
const OLD_DUR = [null,null,null,null,null,null,null,null,null,null,null,null,0,2,4,7,10,15,20,30,45,60,90,120,180,240,300,420,600,900,1200,1800,2700,3600,5400,7200,10800,14400];
function fromOldIndex(i){ return i < 14 ? i : (OLD_DUR[i] != null ? DUR.indexOf(OLD_DUR[i]) : i); }
const TOP = DUR.length - 1;
const FIRST_OUT = 13;
const LAST_CUE = FIRST_OUT - 1;      // open and close the front door
const TOTAL_CEILING = 15;            // all reps in a day, short and longer together
const QUICK_CEILING = 15;            // cues and out-steps up to 60 s
function isQuick(i){ return i < FIRST_OUT || DUR[i] <= 60; }
const POCKETS = [[2,'2 min'],[5,'5 min'],[15,'15 min'],[30,'30 min'],[60,'1 h'],[120,'2 h'],[270,'4 h+']];
const STEP_NAMES = [
  'Coat, she watches','Shoes, she watches','Bag, she watches','Keys, she watches','Bolt, she watches','Coat, shoes, bag, keys, bolt, she watches',
  'Coat, behind the door','Shoes, behind the door','Bag, behind the door','Keys, behind the door','Bolt, behind the door','Coat, shoes, bag, keys, bolt, behind the door',
  'Open and close the front door'];
// Stable names for every step, so history survives any future change to the ladder.
const CUE_IDS = ['watch.coat','watch.shoes','watch.bag','watch.keys','watch.bolt','watch.stack',
  'door.coat','door.shoes','door.bag','door.keys','door.bolt','door.stack','door.open'];
function idOf(i){ return i < FIRST_OUT ? CUE_IDS[i] : 'out.' + DUR[i]; }
function indexOfId(id){
  if(!id) return -1;
  const c = CUE_IDS.indexOf(id);
  if(c >= 0) return c;
  if(id.indexOf('out.') === 0){ const s = parseInt(id.slice(4), 10); return DUR.indexOf(s); }
  return -1;
}

function fmtSec(s){
  if(s === 0) return '0 s';
  if(s < 60) return s + ' s';
  if(s < 3600){
    const m = Math.floor(s/60), r = s % 60;
    return r ? (m + ' min ' + r + ' s') : (m + ' min');
  }
  const h = s/3600;
  return (Number.isInteger(h) ? h : h.toFixed(1)) + ' h';
}
function stepLabel(i){ return i < FIRST_OUT ? STEP_NAMES[i] : 'Out for ' + fmtSec(DUR[i]); }
function stepTag(i){ return i <= 5 ? 'She watches' : i <= 12 ? 'Behind the door' : 'You leave'; }
function stepEst(i){ return i < FIRST_OUT ? 60 : DUR[i] + 90; }       // seconds one rep takes, including setup
function isTiny(i){ return i >= LAST_CUE && DUR[i] <= 7; }   // the front door and the first departures, up to 7 s
function gapSec(i){ return isTiny(i) ? 90 : i < FIRST_OUT ? 120 : DUR[i] <= 60 ? 180 : DUR[i] <= 300 ? 600 : DUR[i] <= 900 ? 1200 : 1800; } // calm-rep recovery gap
function fits(i, minutes){ return stepEst(i) <= minutes * 60; }
// Calm reps in a row needed to move up from this step, and the most step-ups allowed per day.
// Slow where it matters most: the front-door step and the first real departures (steps up to 60 s).
const GATE = 12;      // "Open and close the front door": the last step before real departures
const GATE_DAYS = 2;  // calm reps there must come from at least this many different days
function need(level){ return level <= 2 ? 2 : level <= 11 ? 3 : level === GATE ? 4 : 3; }
// Until 22 Oct 2026, departures from 75 s to 4 min needed only 2 calm reps. Reps logged on those days are still replayed that way.
function needV2a(level){ return level <= 2 ? 2 : level <= 11 ? 3 : level === GATE ? 4 : DUR[level] <= 60 ? 3 : DUR[level] <= 240 ? 2 : 3; }
function capFor(level){ return level <= 11 ? 3 : level > GATE && DUR[level] <= 10 ? 2 : DUR[level] <= 60 ? 1 : DUR[level] <= 240 ? 2 : 1; }
// Until 23 Oct 2026, the steps behind the door allowed only 2 step-ups a day. Reps from those days are still replayed that way.
const CAP3_FROM = '2026-10-24';
// From this day: a wobble or alert on a rep tagged "Restless before" says more about the start than about the step. It is kept in the log but does not count against her.
const RESTLESS_FROM = '2026-10-30';
// From this day: one alert repeats the step, a second alert in a row makes the next rep easier (the count stays), a third in a row counts as a wobble.
const ALERT2_FROM = '2026-10-30';
const WOBBLE1_FROM = '2026-12-08';   // from here one wobble on a working rep sends her back to her last fully good working time, not a flat 25% down
const ASLEEP_FINAL_FROM = '2026-12-09';   // asleep on a short finishing rep still counts, so the day can end
const SIGNS_FROM = '2026-12-02';   // from here a working rep with stress signs ("Alert") still counts as a good rep for the day, and the step-up is the smaller one
// From this day, on every departure step: she moves up once 5 reps at the working step are done and at least 4 of the last 5 were calm and awake.
// A wobble, an alert or a calm rep while asleep is the one allowed slip. Repeat as long as needed.
let WIN_FROM = '2026-10-31';
const WIN_SIZE = 5, WIN_GOOD = 4;
// With the daily plan each day has 4 working reps and 3 good ones (one slip allowed) move her up tomorrow.
// A good day moves her up between 8 and 15%: closer to 15% when every rep was calm (no alert, wobble or upset), closer to 8% when it had a blip.
// Any whole-second time works; the nearest time in the set is used.
function upRung(level, target){
  const t = target || 1.08;
  if(level < FIRST_OUT || DUR[level] <= 0) return level + 1;
  let best = level + 1, bd = Infinity;
  for(let j = level + 1; j <= TOP && DUR[j] <= DUR[level] * 1.2 + 1e-9 && (j === level + 1 || DUR[j] - DUR[level] <= (DUR[level] < 3600 ? 300 : 900)); j++){   // never more than 5 min at once under an hour (DeMartini), 15 min above
    const d = Math.abs(DUR[j] / DUR[level] - t);
    if(d <= bd + 1e-9){ bd = d; best = j; }   // a tie goes to the longer one
  }
  return best;
}
const PLAN_GOOD = 3;   // good working reps in a day (3 or 4 are planned) for tomorrow to go up
function winSize(date){ return planOn(date) ? 4 : WIN_SIZE; }
function winGood(date){ return planOn(date) ? 3 : WIN_GOOD; }
function setWinFrom(d){ WIN_FROM = d; }
// From this date each day follows one planned session (see planFor). Before it the old mix of working and shorter reps applies.
let PLAN_FROM = '2026-11-02';
function setPlanFrom(d){ PLAN_FROM = d; }
function planOn(date){ return !!date && date >= PLAN_FROM; }
// From WIN_FROM on, departures work in time: a rep within 90% of her working time counts as a working rep, she moves up one small step (about 8%) per five reps,
// at most about 20% a day. A wobble takes the working time down a quarter, a second one in a row to about half of where it was, an upset to half.
const HARD_FRAC = 0.9, DAY_RATIO = 1.2;
function isFineDate(d){ return d >= WIN_FROM; }
function countsAsHard(e, level){ return e.step >= level || (isFineDate(e.date) && level >= FIRST_OUT && e.step >= FIRST_OUT && DUR[e.step] >= HARD_FRAC * DUR[level] - 1e-9); }   // for the tests only
function runText(st){ if(st.planDay) return Math.min(st.dayGood, st.planNeed) + ' of ' + st.planNeed + ' working reps calm and awake today' + (st.dayBad ? ' · a wobble today, so no step-up tomorrow' : '');
  const G = st.winGood || WIN_GOOD, Z = st.winSize || WIN_SIZE; return st.winOn ? Math.min(st.win.good, G) + ' of ' + G + ' calm and awake, ' + Math.min(st.win.n, Z) + ' of ' + Z + ' working reps' : st.run + ' of ' + st.need + ' calm in a row'; }
function restlessSkip(e){ return !!e && e.date >= RESTLESS_FROM && (e.tags || []).includes('Restless before') && (e.outcome === 'mild' || e.outcome === 'alert'); }
function capV2a(level){ return level <= 5 ? 3 : level <= 11 ? 2 : level > GATE && DUR[level] <= 10 ? 2 : DUR[level] <= 60 ? 1 : DUR[level] <= 240 ? 2 : 1; }
// The stricter rules above apply from this day on. Reps logged before it are replayed under the rules she trained with,
// so changing the rules never rewrites her history or moves her back.
// From the front door on, a calm rep while she is asleep does not teach her about the cue. At least this many of the calm reps must be awake.
// A day counts toward the front door step only with at least this many calm reps while she was awake or dozing.
const GATE_DAY_REPS = 2;
function gateDays(dayAw){ return Object.keys(dayAw).filter(d => dayAw[d] >= GATE_DAY_REPS).length; }
function awakeNeed(n){ return Math.min(2, n - 1); }
const RULES_V2_FROM = '2026-10-13';
// From this day a small wobble no longer blocks step-ups for the rest of the day (it only restarts the count). An upset still does.
const WOBBLE_OK_FROM = '2026-10-18';
// From this day, a day's climb on departure steps is limited: she can end the day at most this many times higher than the step she
// started it on, and only 1 step-up on the first day back after 2 or more days without training (departure steps only, never the cues).
const CLIMB_FROM = '2026-10-23', CLIMB_RATIO = 1.5, AWAY_DAYS = 2;
// From this day: 3 calm reps on every departure step, and after 7 or more days without training at Home she starts one step easier.
const NEED3_FROM = '2026-10-23', BREAK_FROM = '2026-10-23', BREAK_DAYS = 7;
function dayNum(d){ return Math.round(Date.parse(d + 'T00:00:00Z') / 86400000); }
// Version of the step list. Every rep records the step list it was logged on. If steps are ever inserted, bump this number:
// reps from an older list then keep the step they were actually on, so her position never shifts.
const LADDER_VER = 4;
function needV1(level){ return level <= 2 ? 2 : level <= 12 ? 3 : (DUR[level] <= 240) ? 2 : 3; }
function capV1(level){ return level <= 12 ? 3 : (DUR[level] <= 240) ? 2 : 1; }

function sortedByDate(list){
  return list.slice().sort((a,b)=> (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) || ((a.createdAt||0)-(b.createdAt||0)) || (a.id > b.id ? 1 : -1));
}

// A rep that has not been voided.
function isLive(e){ return !e.voided; }
// depList: ladder entries for ONE place, already sorted. Pure and replayable from the log.
// A day she chose to start from an easier working time (seconds), after a hard session.
const LEVEL_HOLD = { '2026-12-22': 645 };
function holdRung(sec){ let b = FIRST_OUT; for(let j = FIRST_OUT; j <= TOP; j++){ if(DUR[j] <= sec + 1e-9) b = j; } return b; }
// From LONG_FROM, long sessions have fewer long reps, as in Julie's sample plans: two from 10 to 15 minutes, one above that. 0 = the older plan.
const LONG_FROM = '2026-12-24';
const SMALL_STEP_FROM = '2026-12-23';   // days from here move up 10% after a clean day, 5% after stress signs
function longCount(date, sec){ return date >= LONG_FROM ? (sec > 900 ? 1 : sec >= 600 ? 2 : 0) : 0; }
function computeState(depList, startLevel, asOf){
  let level = depList.length && depList[0].level != null ? depList[0].level : startLevel, prevDate = null, alertRun = 0, alertConv = false, eased = null, restlessRun = 0;
  const dayStart = {}, backDay = {};
  let win = [], rough = {}, dayAw = {}, run = 0, runDates = new Set(), runAwake = 0, wob = 0, wobMin = null, badStep = null, nextEasy = false, lastEvent = null, lastEasy = false;
  const adv = {}, drops = [];
  // Daily plan (Julie): a day done well moves her up for the next day. Good = calm and awake working reps; any wobble or upset that day blocks it.
  const dg = {}, db = {}, da = {}, dh = {};
  let goodLevel = null;   // her working time on the last day she was fully good (3 good working reps, no wobble)
  const settle = (d) => {
    if(d != null && (dg[d] || 0) >= (longCount(d, DUR[level]) || PLAN_GOOD) && !db[d] && !dh[d] && level >= FIRST_OUT && level < TOP){
      goodLevel = level;
      level = upRung(level, d >= SMALL_STEP_FROM ? (da[d] ? 1.05 : 1.10) : (da[d] ? 1.08 : 1.15)); run = 0; runDates = new Set(); runAwake = 0; dayAw = {}; win = []; wob = 0; wobMin = null; badStep = null; lastEvent = 'advance'; nextEasy = false; lastEasy = false;
    }
  };
  for(const e of depList){
    if(prevDate != null && e.date !== prevDate) settle(prevDate);
    if((e.ladderVer == null ? LADDER_VER : e.ladderVer) !== LADDER_VER && e.level != null) level = e.level;   // reps from an older step list keep their recorded step
    // Back after a long break (Home only): start one step easier.
    if(prevDate != null && e.date !== prevDate && (e.place || 'home') === 'home' && e.date >= BREAK_FROM && dayNum(e.date) - dayNum(prevDate) >= BREAK_DAYS && level > 0){
      level = isFineDate(e.date) && level >= FIRST_OUT ? downRatio(level, 0.8, e.date) : prevCoarse(level); run = 0; runDates = new Set(); runAwake = 0; dayAw = {}; win = []; wob = 0; wobMin = null; alertRun = 0;
    }
    if(dayStart[e.date] === undefined && LEVEL_HOLD[e.date] && (e.place || 'home') === 'home' && level > holdRung(LEVEL_HOLD[e.date])){ level = holdRung(LEVEL_HOLD[e.date]); run = 0; runDates = new Set(); runAwake = 0; dayAw = {}; win = []; wob = 0; wobMin = null; badStep = null; }
    if(dayStart[e.date] === undefined){ dayStart[e.date] = level; backDay[e.date] = prevDate != null && dayNum(e.date) - dayNum(prevDate) - 1 >= AWAY_DAYS; }
    const planRep = planOn(e.date) && (e.place || 'home') === 'home' && level >= FIRST_OUT;
    if(planRep && prevDate != null && e.date !== prevDate) win = [];
    prevDate = e.date;
    const fine = isFineDate(e.date) && level >= FIRST_OUT, hard = countsAsHard(e, level);
    lastEasy = !hard;
    nextEasy = false; lastEvent = null; badStep = null; alertConv = false;
    // "Alert": quiet, but early stress signs. It does not count and does not reset the count. A second one in a row counts as a wobble.
    let oc = e.outcome;
    const rsk = restlessSkip(e);
    if(rsk){ restlessRun++; } else { restlessRun = 0; }
    if(rsk){ /* restless start: no change to the counts */ }
    else if(oc === 'alert'){ alertRun++; if(alertRun >= (e.date >= ALERT2_FROM ? 3 : 2)){ oc = 'mild'; alertRun = 0; alertConv = true; } }
    else alertRun = 0;
    if(rsk){
      lastEvent = 'restless';
    } else if(oc === 'alert'){
      lastEvent = (e.date >= ALERT2_FROM && alertRun === 2) ? 'alert2' : 'alert';
      if(planRep) da[e.date] = 1;
      if(planRep && hard && e.date >= SIGNS_FROM && !(e.tags||[]).includes('Asleep before')){
        if(e.date >= SMALL_STEP_FROM && DUR[level] >= 600) dh[e.date] = 1;   // stress signs on a long rep hold her time: there are too few to move up on
        else dg[e.date] = (dg[e.date] || 0) + 1;   // stress signs do not hold the day back
      }
      if(hard && e.date >= WIN_FROM && level >= FIRST_OUT){ win.push('n'); if(win.length > winSize(e.date)) win.shift(); run = win.filter(x => x === 'g').length; }
    } else if(oc === 'calm'){
      wob = 0; wobMin = null;
      if(hard && planRep){
        const aw = !(e.tags||[]).includes('Asleep before');
        if(aw) dg[e.date] = (dg[e.date] || 0) + 1;
        lastEvent = aw ? 'calmProgress' : 'calmAsleep';
      } else if(hard){
        const useWin = e.date >= WIN_FROM && level >= FIRST_OUT;
        const awake = !(e.tags||[]).includes('Asleep before');
        let ready = false;
        if(useWin){ win.push(awake ? 'g' : 'n'); if(win.length > winSize(e.date)) win.shift(); run = win.filter(x => x === 'g').length; ready = win.length >= winSize(e.date) && run >= winGood(e.date); }
        else { run++; runDates.add(e.date); if(awake){ runAwake++; dayAw[e.date] = (dayAw[e.date] || 0) + 1; } }
        const v2 = e.date >= RULES_V2_FROM, needNow = !v2 ? needV1(level) : (e.date >= NEED3_FROM ? need(level) : needV2a(level)), capNow = !v2 ? capV1(level) : (e.date >= CAP3_FROM ? capFor(level) : capV2a(level));
        if(useWin ? ready : run >= needNow){
          const used = adv[e.date] || 0;
          if(level >= TOP){ run = 0; runDates = new Set(); runAwake = 0; dayAw = {}; win = []; lastEvent = 'top'; }
          else if(v2 && level === GATE && gateDays(dayAw) < GATE_DAYS){ lastEvent = 'gate'; }   // needs awake calm reps on two different days
          else if(!useWin && v2 && level > GATE && runAwake < awakeNeed(needNow)){ lastEvent = 'awake'; }   // calm, but too many asleep reps
          else if(v2 && rough[e.date]){ if(!useWin) run = needNow; lastEvent = 'roughDay'; }   // a wobble or upset earlier today: no step-up until tomorrow
          else if(used < (fine ? 2 : capNow) && !(e.date >= CLIMB_FROM && ((backDay[e.date] && used >= 1 && level >= FIRST_OUT) || (level >= FIRST_OUT && DUR[dayStart[e.date]] > 0 && (fine ? (used >= 1 && DUR[nextV1(level)] > DAY_RATIO * DUR[dayStart[e.date]] + 1e-9) : DUR[level + 1] > CLIMB_RATIO * DUR[dayStart[e.date]] + 1e-9))))){ level = fine ? nextV1(level) : nextCoarse(level); run = 0; runDates = new Set(); runAwake = 0; dayAw = {}; win = []; adv[e.date] = used + 1; lastEvent = 'advance'; }
          else { if(!useWin) run = needNow; lastEvent = 'capped'; }
        } else {
          lastEvent = (useWin && !awake) ? 'calmAsleep' : 'calmProgress';
          nextEasy = (run === 1 && level >= FIRST_OUT);
        }
      } else {
        lastEvent = 'easyOk';
      }
    } else if(oc === 'mild'){
      if(planRep) db[e.date] = 1;
      if(e.date < WOBBLE_OK_FROM) rough[e.date] = true;
      if(hard && e.date >= WIN_FROM && level >= FIRST_OUT){ win.push('w'); if(win.length > winSize(e.date)) win.shift(); run = win.filter(x => x === 'g').length; }   // one allowed slip
      else { run = 0; runDates = new Set(); runAwake = 0; dayAw = {}; win = []; }
      wob++; badStep = e.step; wobMin = wobMin == null ? e.step : Math.min(wobMin, e.step);
      // Two wobbles in a row: drop one step, or two when the wobbles happened on easier steps than the working one,
      // so the new working step is never above where she actually struggled.
      if(fine){
        const f = level;
        if(wob >= 2){ level = Math.min(downRatio(level, 0.67, e.date), downRatio(wobMin, HARD_FRAC, e.date)); level = Math.max(FIRST_OUT, level); wob = 0; wobMin = null; win = []; run = 0; lastEvent = 'wobbleDrop'; }
        else if(hard){ let nl = downRatio(level, 0.75, e.date); if(e.date >= WOBBLE1_FROM && goodLevel != null && goodLevel < level) nl = Math.max(nl, goodLevel); level = nl; win = []; run = 0; lastEvent = 'wobble'; }
        else lastEvent = 'wobble';
        if(level < f) drops.push({ from: f, to: level, why: 'wobbles' });
      }
      else if(wob >= 2){ const f = level; level = Math.max(0, Math.min(prevCoarse(level), Math.max(downCoarse(level, 2), prevCoarse(wobMin)))); wob = 0; wobMin = null; win = []; run = 0; lastEvent = 'wobbleDrop'; if(level < f) drops.push({ from: f, to: level, why: 'wobbles' }); }
      else lastEvent = 'wobble';
    } else if(oc === 'escalated'){
      if(planRep) db[e.date] = 1;
      rough[e.date] = true;
      { const f = level; level = fine ? Math.max(FIRST_OUT, downRatio(level, 0.5, e.date)) : Math.max(0, downCoarse(level, 2)); run = 0; runDates = new Set(); runAwake = 0; dayAw = {}; win = []; wob = 0; wobMin = null; badStep = e.step; lastEvent = 'upset'; if(level < f) drops.push({ from: f, to: level, why: 'upset' }); }
    }
  }
  if(asOf && prevDate != null && asOf > prevDate) settle(prevDate);
  if(asOf && LEVEL_HOLD[asOf] && prevDate != null && asOf > prevDate && level > holdRung(LEVEL_HOLD[asOf])){ level = holdRung(LEVEL_HOLD[asOf]); run = 0; runDates = new Set(); runAwake = 0; dayAw = {}; win = []; wob = 0; wobMin = null; badStep = null; }
  // Today has no rep yet and the last training day was 7 or more days ago: show the easier start already.
  if(asOf && prevDate != null && asOf > prevDate && asOf >= BREAK_FROM && dayNum(asOf) - dayNum(prevDate) >= BREAK_DAYS && level > 0){
    eased = { from: level, days: dayNum(asOf) - dayNum(prevDate) };
    level = (asOf >= WIN_FROM && level >= FIRST_OUT) ? downRatio(level, 0.8, asOf) : prevCoarse(level); run = 0; runDates = new Set(); runAwake = 0; dayAw = {}; win = []; wob = 0; wobMin = null; badStep = null; nextEasy = false; lastEasy = false; lastEvent = null;
  }
  const winOn = level >= FIRST_OUT && ((asOf && asOf >= WIN_FROM) || (prevDate != null && prevDate >= WIN_FROM));
  if(winOn) run = win.filter(x => x === 'g').length;
  const fineNow = (asOf && asOf >= WIN_FROM) || (prevDate != null && prevDate >= WIN_FROM);
  return { fine: !!fineNow, eased, level, run, runDays: level === GATE ? gateDays(dayAw) : runDates.size, gate: level === GATE, wob, nextEasy, lastEasy, lastEvent, alertConv, restlessRun, badStep, need: winOn ? winGood(asOf || prevDate) : need(level), winGood: winGood(asOf || prevDate), winSize: winSize(asOf || prevDate), planDay: level >= FIRST_OUT && planOn(asOf || prevDate), dayGood: dg[asOf || prevDate] || 0, dayBad: !!db[asOf || prevDate], planNeed: longCount(asOf || prevDate || '', DUR[level]) || PLAN_GOOD, drops, winOn, win: { n: win.length, good: win.filter(x => x === 'g').length } };
}

// A "baseline" entry says: my step is N from here on (set by hand). Reps before it no longer count.
function baselineFor(list, place){
  const b = list.filter(e => e.kind === 'baseline' && isLive(e) && (e.place || 'home') === place);
  return b.length ? sortedByDate(b).pop() : null;
}
// Reps that count toward the ladder: live, a ladder rep, this place, not medicated, after the last baseline.
function depsFor(list, place){
  const b = baselineFor(list, place);
  const out = sortedByDate(list.filter(e => e.kind === 'dep' && isLive(e) && !e.medicated && (e.place || 'home') === place && (!b || e.createdAt > b.createdAt)));
  // A new place starts from scratch: ignore the starting step stored on its first rep by the older "three below Home" rule.
  if(place !== 'home' && !b && out.length && out[0].level != null) out[0] = Object.assign({}, out[0], { level: undefined });
  return out;
}
// Step ranges that were set forward by hand (not earned by reps). Each baseline remembers the step she was on before.
function skippedRanges(list, place){
  return list.filter(e => e.kind === 'baseline' && isLive(e) && (e.place || 'home') === place && e.from != null && e.level > e.from)
    .map(e => ({ from: e.from, to: e.level }));
}

// Everything the progress bar needs besides the current step:
//  skipped: steps set forward by hand (orange), regressed: steps she stepped back from by hand (dark green, until re-earned),
//  marks: steps where she dropped back by the rules (wobbles or an upset) and has not yet got past again (red).
function barInfo(list, place){
  const st = stateFrom(list, place);
  const bl = list.filter(e => e.kind === 'baseline' && isLive(e) && (e.place || 'home') === place).sort((a, b) => (a.createdAt||0) - (b.createdAt||0));
  const skipped = skippedRanges(list, place);
  const regressed = bl.filter(e => e.from != null && e.level < e.from).map(e => ({ from: e.level, to: e.from }))
    .map(r => ({ from: Math.max(r.from, st.level), to: r.to })).filter(r => r.to > r.from);
  const deps = sortedByDate(list.filter(e => e.kind === 'dep' && isLive(e) && !e.medicated && (e.place || 'home') === place));
  const drops = [];
  let seg = [];
  const flush = (start) => { if(seg.length){ const s = computeState(seg, start); (s.drops || []).forEach(d => drops.push(d)); } seg = []; };
  const bounds = bl.map(b => b.createdAt || 0);
  let startLevel = deps.length && deps[0].level != null ? deps[0].level : 0, bi = 0;
  deps.forEach(e => {
    while(bi < bounds.length && (e.createdAt || 0) > bounds[bi]){ flush(startLevel); startLevel = bl[bi].level; bi++; }
    seg.push(e);
  });
  flush(startLevel);
  const marks = Array.from(new Set(drops.filter(d => d.from >= st.level).map(d => d.from))).sort((a, b) => a - b);
  return { skipped, regressed, marks };
}
function startFor(list, place){
  const b = baselineFor(list, place);
  if(b) return b.level;
  return 0; // every place, including a new one, starts from the first step
}
function stateFrom(list, place, asOf){
  const own = depsFor(list, place);
  const st = computeState(own, startFor(list, place), place === 'home' ? asOf : null);
  if(place !== 'home') st.newPlace = own.length === 0 && !baselineFor(list, place);
  return st;
}
// Level after each rep in a sorted list, for the end-of-day summary.
function levelsAfter(depList, startLevel){
  const out = [];
  for(let i = 0; i < depList.length; i++) out.push(computeState(depList.slice(0, i + 1), startLevel).level);
  return out;
}

function rand01(seed){
  let h = 1779033703 ^ seed.length;
  for(let i = 0; i < seed.length; i++){ h = Math.imul(h ^ seed.charCodeAt(i), 3432918353); h = (h << 13) | (h >>> 19); }
  h = Math.imul(h ^ (h >>> 16), 2246822507); h = Math.imul(h ^ (h >>> 13), 3266489909); h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
// Mix at the departure steps: after a working-step rep there is a 40% chance the next is shorter on purpose (about 3 in 10 reps overall). After a wobble the next one is easier.
// "Shorter" is always a real, shorter departure and scales with the working step: from about a tenth to three quarters of it.
// (At 2 s there is nothing shorter than 2 s, so those reps stay at the working step.)
// A rep that does not count (warm-up or shorter) is always followed by a working-step rep, so she never gets stuck on easy ones.
// Warm-ups: 1 or 2 per session (see warmupPlan). While the working step is a few seconds, a warm-up may be just opening and closing the door.
// Same log gives the same pick on every device, until the next rep is logged. Never harder than the working step.
function shorterStep(level, f, fine){
  const t = DUR[level] * f; let s = level > FIRST_OUT ? FIRST_OUT : level;   // a shorter rep is always a real departure
  for(let i = FIRST_OUT; i < level; i++) if(DUR[i] <= t && (fine || isCoarse(i))) s = i;
  return s;
}
function localDateOf(ms){ const d = new Date(ms); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
// Is the next rep a warm-up, and which one? deps: this place's live ladder reps, sorted. Returns { no, of } or null.
// Warm-ups start the day: one or two before her first rep of the day, then at most one more after a gap of 3 hours or more.
// Shorter gaps (a meeting, lunch) carry on as normal reps. Two warm-ups instead of one when: the last training day had a wobble or
// upset, she has been away from training for 3+ days, her working step is new (no rep at it yet), or she is one calm rep from moving up (so the deciding rep comes after she has settled in).
const WARM_GAP_MS = 3 * 3600 * 1000;
function warmupPlan(deps, st, now){
  if(st.level < GATE || st.lastEvent === 'wobble' || st.lastEvent === 'wobbleDrop') return null;
  const today = localDateOf(now);
  const todays = deps.filter(e => e.date === today), before = deps.filter(e => e.date < today);
  let two = st.need >= 2 && st.run === st.need - 1;
  if(before.length){
    const lastDate = before[before.length - 1].date;
    if(before.some(e => e.date === lastDate && e.outcome !== 'calm')) two = true;
    if((Date.parse(today + 'T12:00:00Z') - Date.parse(lastDate + 'T12:00:00Z')) / 86400000 >= 3) two = true;
  }
  // a step she has never done a rep at (the first day after a step-up): two warm-ups
  if(!deps.some(e => countsAsHard(e, st.level))) two = true;
  const of = two ? 2 : 1;
  if(!todays.length) return { no: 1, of };
  const warmedUp = todays.every(e => e.level != null && !countsAsHard(e, e.level));
  if(warmedUp && todays.length < of) return { no: todays.length + 1, of };
  const last = deps[deps.length - 1];
  if(now - (last.createdAt || 0) >= WARM_GAP_MS) return { no: 1, of: 1 };
  return null;
}
function pickNext(st, minutes, seed, opts){
  let target = st.level, kind = 'hard', warmNo = 0, warmOf = 0, light = false;
  const plan = opts && (opts.warm || (opts.sessionStart ? { no: 1, of: 1 } : null));
  const warm = !!plan && st.level >= GATE && st.lastEvent !== 'wobble' && st.lastEvent !== 'wobbleDrop';
  if(warm){
    // Warm-up: one or two steps easier, so she settles in before the real test.
    kind = 'warmup'; warmNo = plan.no; warmOf = plan.of;
    const back = 2 + Math.floor(rand01(seed + '|w') * 2);
    const floor = DUR[st.level] <= 7 ? LAST_CUE : FIRST_OUT;   // door-only warm-ups until she is past a few seconds
    target = st.level === GATE ? 10 + Math.floor(rand01(seed + '|w') * 2) : (st.fine && st.level >= FIRST_OUT ? Math.max(floor, shorterStep(st.level, 0.5 + 0.25 * rand01(seed + '|w'), true)) : Math.max(floor, downCoarse(st.level, back)));
  }
  else if(st.level >= FIRST_OUT){
    const r = rand01(seed + '|a');
    const fine = !!st.fine;
    // In time mode a wobble has already taken the working time down, so only a second alert (and the light rep after an upset) is easy on purpose.
    const wob = fine ? st.lastEvent === 'alert2' : (st.lastEvent === 'wobble' || st.lastEvent === 'wobbleDrop' || st.lastEvent === 'alert2');
    if(fine && st.lastEvent === 'upset'){ kind = 'easy'; light = true; }
    else if(wob) kind = 'easy';
    else if(st.lastEasy || st.lastEvent === 'alert' || st.lastEvent === 'restless') kind = 'hard';   // after an alert, repeat the working step
    else kind = r < 0.60 ? 'hard' : 'easy';
    if(kind === 'easy'){
      const f = light ? 0.3 + 0.2 * rand01(seed + '|b') : fine ? 0.6 + 0.2 * rand01(seed + '|b') : 0.10 + 0.65 * rand01(seed + '|b');
      target = shorterStep(st.level, f, fine);
      if(target >= st.level) kind = 'hard';   // nothing shorter to offer: repeat the working step
    } else if(fine){
      // Working reps vary a little: anything from 90% to 100% of her working time counts the same.
      const cand = []; for(let i = st.level; i >= FIRST_OUT && DUR[i] >= HARD_FRAC * DUR[st.level] - 1e-9; i--) cand.push(i);
      target = cand[Math.floor(rand01(seed + '|c') * cand.length)];
    }
  }
  else if(st.level >= 2){
    // Cue stage: 75% working step, 25% one or two rungs easier (never harder). Easier after a wobble.
    const r = rand01(seed + '|a');
    if(st.lastEvent === 'wobble' || st.lastEvent === 'wobbleDrop' || st.lastEvent === 'alert2' || (!st.lastEasy && st.lastEvent !== 'alert' && st.lastEvent !== 'restless' && r < 0.25)){
      kind = 'easy';
      target = Math.max(0, st.level - (1 + Math.floor(rand01(seed + '|b') * 2)));
    }
  }
  // Never harder than the step that just wobbled or upset her.
  if(st.badStep != null && target > st.badStep){ target = st.badStep; if(kind === 'hard') kind = 'easy'; }
  let s = target;
  while(s > 0 && !fits(s, minutes)) s = st.fine ? s - 1 : prevCoarse(s);
  return { light, step: s, targetStep: target, kind, easy: s < st.level, fitted: s < target, afterWobble: st.lastEvent === 'wobble' || st.lastEvent === 'wobbleDrop', afterAlert2: st.lastEvent === 'alert2', warmNo, warmOf };
}


// ---------- the daily plan (from PLAN_FROM) ----------
// One session a day, planned from the working time she starts the day on: a warm-up, 3 reps at the working time, 2 just under it (90 to 100%),
// 3 easier ones (60 to 80%) mixed in, and a short easy rep to finish. The working time never ends the session. A step-up earned during the day
// shows up in tomorrow's plan. A wobble makes the next rep easy and lowers the rest; an upset ends the plan with one light rep.
// How many reps the day has. It varies a little from day to day (8 to 12 now) and shrinks as the working time grows (6 to 8 from 15 minutes, 6 from 30),
// like Julie's advice to cut the number of steps once the target passes about 15 minutes.
const PLAN_COUNT_SET = { '2026-12-15': 9 };
function planCount(date, dur0){
  // Julie's sample plans: 10 steps up to 7 min, 8 at 10 min, 6 from 15 to 25 min, 5 at 30 min. Fewer reps as the time grows.
  const long = longCount(date, dur0);
  const lo = long === 1 ? 5 : long === 2 ? 6 : dur0 >= 1800 ? 5 : dur0 >= 900 ? 6 : dur0 >= 600 ? 7 : 8, hi = long === 1 ? 5 : long === 2 ? 7 : dur0 >= 1800 ? 5 : dur0 >= 900 ? 6 : dur0 >= 600 ? 8 : 10;
  const range = hi - lo + 1;
  if(PLAN_COUNT_SET[date] != null && PLAN_COUNT_SET[date] >= lo && PLAN_COUNT_SET[date] <= hi) return PLAN_COUNT_SET[date];   // a day she chose herself
  const raw = d => lo + Math.floor(rand01(d + '|cnt') * range);
  let n = raw(date);
  // never the same number two days in a row
  const prevN = date > PLAN_FROM ? planCount(dateAdd(date, -1), dur0) : raw(dateAdd(date, -1));   // the chain back to the first plan day
  if(range > 1 && n === prevN) n = lo + ((n - lo) + 1 + Math.floor(rand01(date + '|cnt2') * (range - 1))) % range;
  return n;
}
// Julie's later exercises: a couple of short warm-up steps, 3 or 4 steps in the target range, mixed with some in-between ones,
// and the last two much shorter. The working reps (4) sit in the middle, never first and never last.
function planSlots(date, cap, dur0){
  const N = planCount(date, dur0);
  const long = longCount(date, dur0);
  if(long){
    // Short reps first, then the long one at the end. With two long reps, the other sits after the warm-ups.
    const short = (role, f, i) => ({ role, f: f * (0.8 + 0.4 * rand01(date + '|s' + i)) });
    const slots = [short('warm', 0.02, 0), short('warm', 0.08, 1)];
    if(long === 2) slots.push({ role: 'T', f: 1 });
    // Between 15 and 30 minutes a second big rep shrinks little by little, so the time out of the flat does not suddenly fall.
    else if(dur0 < 1800) slots.push({ role: 'E', f: 1 - 0.9 * (dur0 - 900) / 900 });
    const mid = [0.2, 0.04, 0.12];
    for(let i = 0; slots.length < N - 1; i++) slots.push(short('E', mid[i % mid.length], i + 2));
    slots.push({ role: 'T', f: 1 });
    return slots;
  }
  const nWarm = N >= 8 ? 2 : 1, nEnd = N >= 6 ? 2 : 1, nWork = N >= 9 && rand01(date + '|nw') < 0.5 ? 4 : 3, nMix = Math.max(0, N - nWarm - nEnd - nWork);
  const slots = [];
  for(let i = 0; i < nWarm; i++) slots.push({ role: 'warm', f: 0.2 + 0.3 * rand01(date + '|f' + i) });
  // working reps: 2 at the working time, 2 just under it, in a seeded order
  const work = (nWork === 4 ? ['T','T','N','N'] : ['T','T','N']).map((r, i) => ({ r, k: rand01(date + '|w' + i) })).sort((x, y) => x.k - y.k).map(x => x.r);
  // spread them over nMix + 1 groups, with the in-between reps (60 to 80%) separating the groups
  const groups = nMix + 1, sizes = Array(groups).fill(0);
  for(let i = 0; i < nWork; i++) sizes[(i + Math.floor(rand01(date + '|g') * groups)) % groups]++;
  let wi = 0;
  sizes.forEach((sz, g) => {
    for(let j = 0; j < sz; j++){ const r = work[wi++]; slots.push({ role: r, f: r === 'N' ? 0.95 : 1 }); }
    if(g < nMix) slots.push({ role: 'E', f: 0.6 + 0.2 * rand01(date + '|e' + g) });
  });
  for(let i = 0; i < nEnd; i++) slots.push({ role: 'final', f: 0.25 + 0.25 * rand01(date + '|ff' + i) });
  // Longer reps (over a minute) per day are limited: drop the in-between ones first.
  const longer = () => slots.filter(x => x.role !== 'warm' && x.f * dur0 > 60).length;
  while(cap != null && longer() > cap){
    let i = slots.findIndex(x => x.role === 'E' && x.f * dur0 > 60);
    if(i < 0) break;
    slots.splice(i, 1);
  }
  return slots;
}
function slotStep(slot, i, eff, date){
  if(slot.role === 'T') return eff;
  if(slot.role === 'N'){
    const cand = []; for(let j = eff; j >= FIRST_OUT && DUR[j] >= HARD_FRAC * DUR[eff] - 1e-9; j--) cand.push(j);
    return cand[Math.floor(rand01(date + '|n' + i) * cand.length)];
  }
  const s = shorterStep(eff, slot.f, true);
  if(slot.role === 'warm') return Math.max(DUR[eff] <= 7 ? LAST_CUE : FIRST_OUT, s);
  return s;
}
// list: every live entry; returns null when the plan does not apply (other place, before PLAN_FROM, still at cues).
function planFor(list, place, now, cap){
  const date = localDateOf(now);
  if(place !== 'home' || !planOn(date)) return null;
  const own = depsFor(list, place), start = startFor(list, place);
  const st0 = computeState(own.filter(e => e.date < date), start, date);
  const st = computeState(own, start, date);
  if(!st.fine || st0.level < FIRST_OUT || st.level < FIRST_OUT) return null;
  const eff = Math.min(st.level, st0.level);
  const slots = planSlots(date, cap, DUR[eff]);
  // A rep she slept through does not use up a slot (it is repeated), except a short finisher: asleep there is fine, so the day can end.
  const todays = [];
  own.filter(e => e.date === date).forEach(e => {
    const asleep = (e.tags || []).includes('Asleep before');
    const sl = slots[Math.min(todays.length, slots.length - 1)];
    if(!asleep || (date >= ASLEEP_FINAL_FROM && sl.role === 'final')) todays.push(e);
  });
  let light = false, done = false, reason = null;
  let esc = -1; todays.forEach((e, i) => { if(e.outcome === 'escalated') esc = i; });
  if(esc >= 0){ if(todays.length - 1 > esc){ done = true; reason = 'upset'; } else light = true; }
  else if(todays.length >= slots.length){ done = true; reason = 'complete'; }
  const idx = todays.length;
  let slot = slots[Math.min(idx, slots.length - 1)];
  const eased = st.lastEvent === 'wobble' || st.lastEvent === 'wobbleDrop' || st.lastEvent === 'alert2';
  if(eased && idx > 0 && (slot.role === 'T' || slot.role === 'N')) slot = { role: 'E', f: 0.7, adj: true };
  return { date, eff, st, slots, idx, slot, light, done, reason, todays };
}
function pickPlanned(st, minutes, pl){
  const { eff, slot, idx, date } = pl;
  let kind = 'hard', target = eff, warmNo = 0, warmOf = 0, light = false;
  if(pl.light){ light = true; kind = 'easy'; target = shorterStep(eff, 0.3 + 0.2 * rand01(date + '|lt'), true); }
  else if(slot.adj){ kind = 'easy'; target = shorterStep(eff, 0.7, true); }
  else {
    target = slotStep(slot, idx, eff, date);
    if(slot.role === 'warm'){ kind = 'warmup'; warmNo = 1; warmOf = 1; }
    else if(target < eff && DUR[target] < HARD_FRAC * DUR[eff] - 1e-9) kind = 'easy';
  }
  if(kind === 'easy' && target >= eff) kind = 'hard';
  if(st.badStep != null && target > st.badStep){ target = st.badStep; if(kind === 'hard') kind = 'easy'; }
  let s = target;
  while(s > 0 && !fits(s, minutes)) s--;
  return { light, step: s, targetStep: target, kind, easy: s < eff, fitted: s < target, afterWobble: st.lastEvent === 'wobble' || st.lastEvent === 'wobbleDrop', afterAlert2: st.lastEvent === 'alert2', warmNo, warmOf, role: slot.role, planned: true };
}
// The next rep for this place: from the plan when it applies, else the older mix.
function pickFor(list, place, now, minutes, cap){
  const pl = planFor(list, place, now, cap);
  const st = stateFrom(list, place, localDateOf(now));
  const seed = place + '|' + depsFor(list, place).length + '|' + st.level;
  if(pl && !pl.done){ const nx = pickPlanned(st, minutes, pl); nx.plan = pl; nx.st = st; return nx; }
  const nx = pickNext(st, minutes, seed, { warm: warmupPlan(depsFor(list, place), st, now) });
  nx.plan = pl; nx.st = st;
  return nx;
}
// For the plan view: one row per slot, done or still to come.
function planView(list, place, now, cap){
  const pl = planFor(list, place, now, cap);
  if(!pl) return null;
  const rows = pl.slots.map((sl, i) => {
    const e = pl.todays[i];
    if(e) return { done: true, step: e.step, outcome: e.outcome, role: sl.role, warm: !!e.warm };
    return { done: false, step: slotStep(sl, i, pl.eff, pl.date), role: sl.role, next: i === pl.idx && !pl.done };
  });
  return { rows, eff: pl.eff, done: pl.done, reason: pl.reason, light: pl.light, st: pl.st };
}

// True when this would be the first rep of a session: no ladder rep yet, or the last one was 45+ minutes before `at`.
function isSessionStart(entries, at){
  const deps = entries.filter(e => e.kind === 'dep' && isLive(e));
  if(!deps.length) return true;
  const last = Math.max.apply(null, deps.map(e => e.createdAt || 0));
  return (at - last) >= SESSION_GAP_MS;
}
// Longer reps per day. dayType: 'home' | 'sitter' | 'weekend' | null (then the weekday decides).
function ceilingFor(dateObj, dayType){
  if(dayType !== 'rest' && planOn(localDateOf(dateObj.getTime()))) return 10;   // daily plan: every day follows the same plan, sitter days too
  if(dayType === 'home') return 10;
  if(dayType === 'weekend') return 8;
  if(dayType === 'sitter') return 5;
  if(dayType === 'rest') return 5;
  if(planOn(localDateOf(dateObj.getTime()))) return 10;
  const d = dateObj.getDay();
  if(d === 3) return 10;
  if(d === 0 || d === 6) return 8;
  return 5;
}

// Recovery: how long she rests after a rep before the next one.
// The rest between reps grows smoothly with the time she was out, and varies by 0 to 50% so it is never a fixed script.
// Never shorter than the old fixed gap. Derived from the rep's timestamp, so every device agrees.
function restSec(step, ts){
  const base = gapSec(step);
  const grown = (step < FIRST_OUT || isTiny(step)) ? base : Math.min(1800, 120 + 150 * Math.sqrt((DUR[step] || 0) / 60));
  return Math.round(Math.max(base, grown) * (1 + 0.5 * hash01((ts || 0) + 31)));
}
function cooldownMs(e){
  if(e.outcome === 'escalated') return 3 * 3600 * 1000;
  let sec = restSec(e.step, e.createdAt);
  if(planOn(e.date) && (e.place || 'home') === 'home' && e.step >= FIRST_OUT){
    // Julie: about 30 to 60 s between steps, varied, and more if she is agitated. Here 30 to 90 s up to 1 minute, then a little more
    // as the reps get longer (about +40 s each time the rep doubles): about 1 to 2 min at 2 min, 2 to 4 min at 30 min.
    const d = DUR[e.step] || 0;
    sec = 30 + Math.round(60 * hash01((e.createdAt || 0) + 31)) + (d > 60 ? Math.round(40 * Math.log2(d / 60)) : 0);
  }
  if(restlessSkip(e)) sec *= 1.5;
  else if(e.outcome === 'mild') sec *= 2;
  else if(e.outcome === 'alert') sec *= 1.5;
  return sec * 1000;
}
// Sessions vary on purpose so the day is not a fixed script: 3 to 6 reps, then a 45 to 90 min break.
// Both are derived from timestamps, so every device agrees and a reload does not change them.
const SESSION_MIN = 3, SESSION_MAX = 6, SESSION_GAP_MS = 45 * 60 * 1000;
function hash01(n){ let x = (Math.floor(n / 1000) ^ 0x9e3779b9) >>> 0; x = Math.imul(x ^ (x >>> 16), 0x45d9f3b) >>> 0; x = Math.imul(x ^ (x >>> 16), 0x45d9f3b) >>> 0; x = (x ^ (x >>> 16)) >>> 0; return x / 4294967296; }
// Tiny exposures (front door up to 7 s) are short and low-stakes, so a session can hold more of them: 5 to 8.
function sessionSizeFor(startTs, tiny){ const lo = tiny ? 5 : SESSION_MIN, hi = tiny ? 8 : SESSION_MAX; return lo + Math.floor(hash01(startTs) * (hi - lo + 1)); }
function breakMinFor(lastTs){ return 45 + 5 * Math.floor(hash01(lastTs + 7919) * 10); }
// How many separate sessions (reps less than 45 min apart belong together) are in this list of reps.
function sessionCount(reps){
  const t = reps.map(e => e.createdAt || 0).sort((a, b) => a - b);
  let n = 0;
  t.forEach((x, i) => { if(i === 0 || x - t[i - 1] >= SESSION_GAP_MS) n++; });
  return n;
}
// depAll: every live ladder rep, any place. Returns null when no rep has been done yet.
function waitUntil(depAll){
  if(!depAll.length) return null;
  const list = depAll.slice().sort((a,b)=> (a.createdAt||0) - (b.createdAt||0));
  const last = list[list.length - 1];
  let until = (last.createdAt || 0) + cooldownMs(last);
  let reason = last.outcome === 'escalated' ? 'upset' : 'settle';
  let run = 1;
  for(let i = list.length - 1; i > 0; i--){
    if((list[i].createdAt - list[i-1].createdAt) < SESSION_GAP_MS) run++; else break;
  }
  const size = sessionSizeFor(list[list.length - run].createdAt || 0, isTiny(last.step));
  const breakMin = breakMinFor(last.createdAt || 0);
  if(run >= size && last.outcome !== 'escalated' && !planOn(last.date)){
    const brk = (last.createdAt || 0) + breakMin * 60 * 1000;
    if(brk > until){ until = brk; reason = 'session'; }
  }
  return { until, run, reason, size, breakMin };
}

function coachMsg(ev, st){
  switch(ev){
    case 'advance': return ['Calm. Moving up a little.', 'Next: ' + stepLabel(st.level) + '.'];
    case 'top': return ['Calm at the top step.', 'This is the goal. Keep it regular and varied.'];
    case 'calmAsleep': return ['Calm, but she was asleep.', 'It counts as one of the 5 reps, but 4 of the 5 at this step must be calm and awake. Aim for the next rep while she is awake.'];
    case 'calmProgress':
      if(st && st.winOn) return ['Calm.', st.win.good + ' of 4 calm and awake so far, ' + st.win.n + ' of 5 reps. Repeat this step until 4 of 5 are calm and awake, then you move up.' + ' Some reps in between are easier on purpose and do not count.'];
      return ['Calm.', (st.need - st.run) + ' more calm in a row at this step and you move up.' + (st.level >= 2 ? ' Some reps in between are easier on purpose and do not count.' : '')];
    case 'easyOk': return ['Good.', 'Easier reps keep her confident. They do not count toward moving up.'];
    case 'roughDay': return ['Calm, but not a step-up day.', 'She had an upset earlier today, so you stay at this step and move up tomorrow.'];
    case 'capped': return ['Calm. No more step-ups today.', 'More reps at this step are fine, up to today\'s limit. Some will be shorter on purpose.'];
    case 'awake': return ['Calm, but she was asleep.', 'From the front door on, some of the calm reps need to happen while she is awake, so she actually notices the cue. Do the next rep while she is awake or dozing.'];
    case 'gate': return ['Calm, but not yet.', 'The front door is the last step before real departures. It needs at least 2 calm reps with her awake or dozing on each of two different days, so come back tomorrow.'];
    case 'restless': return st && st.restlessRun >= 2
      ? ['Restless again. Stop for now.', 'Two reps in a row started with her restless. Neither counts against her. Meet her needs first (a sniff walk, a chew, some play), then try again later when she settles on her own.']
      : ['She was restless before this rep.', 'It does not count against her and your count stays. Wait until she lies down and settles on her own before the next rep. If it happens again, stop for now.'];
    case 'alert': if(st && st.planDay && DUR[st.level] >= 600) return ['Stress signs.', 'Quiet, but she showed a sign. If this was a long rep, her time stays the same tomorrow. You can carry on if she has settled.'];
      if(st && st.planDay) return ['Stress signs.', 'Quiet, but she showed a sign (yawning, lip licking, water out of the blue, moving to the edge). The day carries on. A working rep like this still counts as good, and tomorrow\'s step-up is the smaller one (about 5%).'];
      return st && st.winOn ? ['Alert.', 'Quiet, but she showed early stress signs. It counts as one of the 5 reps but not as a calm one. Repeat this step. If it happens again, the next rep is easier.'] : ['Alert.', 'Quiet, but she showed early stress signs. This rep does not count and your count stays. Repeat this step. If it happens again, the next rep is easier.'];
    case 'alert2': return ['Second alert in a row.', 'This rep does not count and your count stays. The next rep is easier, as a breather. A third alert in a row counts as a wobble.'];
    case 'wobble': if(st && st.fine && st.level >= FIRST_OUT) return [st.alertConv ? 'Third alert in a row.' : 'Wobble.', 'Her working time went back to ' + fmtSec(DUR[st.level]) + ' (about a quarter down, or back to her last fully good working time if that is closer). Repeat there for a few reps, and build back up slowly. This is what her edge looks like.'];
      return st && st.alertConv ? ['Third alert in a row.', 'That counts as a wobble: the count restarts and the next rep is easier. This is what her edge looks like.'] : ['Small wobble.', 'Repeat this step. This is what her edge looks like.'];
    case 'wobbleDrop': if(st && st.fine) return ['Two wobbles in a row.', 'Her working time is now about half of where it was, ' + fmtSec(DUR[st.level]) + '. Take a longer break, then rebuild slowly.'];
      return [st && st.alertConv ? 'Third alert, and two wobbles in a row.' : 'Two wobbles in a row.', 'You drop a step or two, to below where she struggled, and build back up. The next rep is easier.'];
    case 'upset': if(st && st.fine) return ['Rough one.', 'Her working time is now half, ' + fmtSec(DUR[st.level]) + '. Pause for at least 3 hours. After the pause, one light, easy rep to end on a good note, then stop for the day.'];
      return ['Rough one.', 'You dropped two steps. Pause for a few hours or until tomorrow.'];
    default: return ['Logged.', ''];
  }
}

// Turn a stored entry into what the logic expects. Steps are stored by name; old rows only have a number.
function normalizeEntry(e){
  if(e.kind === 'dep'){
    const s = indexOfId(e.stepId); if(s >= 0) e.step = s; else if(e.step != null) e.step = fromOldIndex(e.step);
    const l = indexOfId(e.levelId); if(l >= 0) e.level = l; else if(e.level != null) e.level = fromOldIndex(e.level);
  } else if(e.kind === 'baseline'){
    const l = indexOfId(e.levelId); if(l >= 0) e.level = l; else if(e.level != null) e.level = fromOldIndex(e.level);
    const f = indexOfId(e.fromId); if(f >= 0) e.from = f; else if(e.from != null) e.from = fromOldIndex(e.from);
  }
  return e;
}

// ---- end-of-day summary, pasted into Claude ----
function fmtDay(iso){
  const [y,m,d] = iso.split('-').map(Number);
  const wd = new Date(y, m-1, d).toLocaleDateString('en-GB',{weekday:'short'});
  return wd + ' ' + String(d).padStart(2,'0') + '/' + String(m).padStart(2,'0') + '/' + y;
}
function hhmm(ms){ const d = new Date(ms); return String(d.getHours()).padStart(2,'0') + ':' + String(d.getMinutes()).padStart(2,'0'); }
const PLACE_LABEL = { home:'Home (Geneva)', zurich:'Zurich', other:'Elsewhere' };
const DAY_NAME = { home:'Home day', sitter:'Sitter day', weekend:'Weekend', rest:'Rest day' };
const OUT_LABEL = { calm:'Calm', alert:'Stress signs', mild:'Wobble', escalated:'Upset' };

// ---------- watch-outs, weekly comparison, progress line ----------
function dateAdd(ds, n){ const d = new Date(ds + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
// "Get help" triggers. They never change the ladder. Medicated, voided and rest reps are ignored.
function helpAlerts(entries, date, place){
  const deps = sortedByDate(entries.filter(e => e.kind === 'dep' && isLive(e) && !e.medicated));
  const out = [];
  const from7 = dateAdd(date, -6);
  const ups = deps.filter(e => e.outcome === 'escalated' && e.date >= from7 && e.date <= date).length;
  if(ups >= 3) out.push(ups + ' upsets in the last 7 days.');
  const last3 = deps.slice(-3);
  if(last3.length === 3 && last3.every(e => e.outcome === 'mild' || e.outcome === 'escalated')) out.push('The last 3 reps were all wobbles or upsets.');
  const from10 = dateAdd(date, -9);
  const mine = depsFor(entries, place);
  if(mine.length){
    const lv = levelsAfter(mine, startFor(entries, place));
    const inWin = []; let upStep = false;
    mine.forEach((e, i) => {
      if(e.date >= from10 && e.date <= date){
        inWin.push(e.date);
        const prev = i > 0 ? lv[i - 1] : startFor(entries, place);
        if(lv[i] > prev) upStep = true;
      }
    });
    const days = new Set(inWin).size;
    if(days >= 5 && !upStep && lv[lv.length - 1] < TOP) out.push('No step up in 10 days, even with training on ' + days + ' of them.');
  }
  return out;
}
function windowStats(entries, place, from, to){
  const deps = sortedByDate(entries.filter(e => e.kind === 'dep' && isLive(e) && e.date >= from && e.date <= to));
  const calm = deps.filter(e => e.outcome === 'calm').length, alert = deps.filter(e => e.outcome === 'alert').length, mild = deps.filter(e => e.outcome === 'mild').length, esc = deps.filter(e => e.outcome === 'escalated').length;
  const mine = depsFor(entries, place);
  const lv = levelsAfter(mine, startFor(entries, place));
  let start = startFor(entries, place), end = null, high = null;
  mine.forEach((e, i) => {
    if(e.date < from) start = lv[i];
    else if(e.date <= to){ end = lv[i]; high = high == null ? lv[i] : Math.max(high, lv[i]); }
  });
  return { reps: deps.length, calm, alert, mild, esc, days: new Set(deps.map(e => e.date)).size, start, end: end == null ? start : end, high: high == null ? start : high, trained: end != null };
}
function weekCompare(entries, date, place){
  return { cur: windowStats(entries, place, dateAdd(date, -6), date), prev: windowStats(entries, place, dateAdd(date, -13), dateAdd(date, -7)) };
}
// One point per training day, only once real departures have started.
// start = the working step she began the day on (what she was asked to do), end = where she finished it (after any step-up).
function progressSeries(entries, place){
  if(!entries.some(e => e.kind === 'dep' && isLive(e) && e.step >= FIRST_OUT)) return null;
  const mine = depsFor(entries, place);
  if(!mine.length) return null;
  const first = mine[0].level != null ? mine[0].level : startFor(entries, place);
  const lv = levelsAfter(mine, startFor(entries, place));
  const byDay = new Map();
  mine.forEach((e, i) => {
    const d = byDay.get(e.date) || { date: e.date, start: i ? computeState(mine.slice(0, i), startFor(entries, place), place === 'home' ? e.date : null).level : first, level: 0, end: 0, maxCalm: null, reps: 0, calm: 0, alert: 0, mild: 0, esc: 0 };
    d.level = d.end = lv[i]; d.low = Math.min(d.low == null ? d.start : d.low, d.start, lv[i]); d.high = Math.max(d.high == null ? d.start : d.high, d.start, lv[i]);
    { const pe = i ? mine[i - 1] : null, pl = i ? lv[i - 1] : null; if(pe && pe.date === e.date && lv[i] < pl){ d.dropFrom = Math.max(d.dropFrom == null ? -1 : d.dropFrom, pl); d.dropTo = d.dropTo == null ? lv[i] : Math.min(d.dropTo, lv[i]); } }
    d.reps++; if(e.outcome === 'calm') d.calm++; else if(e.outcome === 'alert') d.alert++; else if(e.outcome === 'mild') d.mild++; else if(e.outcome === 'escalated') d.esc++;
    // longest time outside that she managed calmly that day (0 = only the front door)
    if(e.outcome === 'calm' && e.step >= LAST_CUE && DUR[e.step] != null) d.maxCalm = Math.max(d.maxCalm == null ? 0 : d.maxCalm, DUR[e.step]);
    byDay.set(e.date, d);
  });
  // The graph starts on the first day she actually did the front door step (or beyond), not with the early cue work.
  const firstDoor = mine.find(e => e.step >= LAST_CUE);
  const all = Array.from(byDay.values());
  const out = firstDoor ? all.filter(d => d.date >= firstDoor.date) : all;
  // easier: she started this day on a lower step than where she finished the day before ('break', after a long break)
  // or lower than the step she started the day before on ('drop', after a wobble or upset).
  out.forEach((d, k) => { d.easier = null; if(k){ const q = out[k - 1]; if(d.start < q.end) d.easier = 'break'; else if(d.start < q.start) d.easier = 'drop'; } });
  // dropped: she stepped back during this day (wobbles or an upset). dropFrom/dropTo are the steps.
    out.forEach((d, k) => { d.dropped = d.dropFrom != null; });
  // stalled: a planned day with an alert or wobble that did not earn a step-up (and no step back). The next day starts at the same working time.
  out.forEach((d, k) => {
    d.stalled = false;
    if(place !== 'home' || !planOn(d.date) || d.dropped || d.easier || !(d.alert + d.mild + d.esc)) return;
    const nextStart = k < out.length - 1 ? out[k + 1].start : computeState(mine, startFor(entries, place), dateAdd(d.date, 1)).level;
    d.stalled = nextStart <= d.start;
  });
  return out;
}

function buildSummary(entries, days, date, place){
  const live = entries.filter(isLive);
  const dayDeps = sortedByDate(live.filter(e => e.kind === 'dep' && e.date === date));
  const rests = live.filter(e => e.kind === 'rest' && e.date === date);
  const alone = live.filter(e => e.kind === 'alone' && e.date === date);
  const ds = days[date] || {};
  const st = stateFrom(live, place);
  const all = depsFor(live, place);
  const lv = levelsAfter(all, startFor(live, place));
  const levelAfterId = {}; all.forEach((e, i) => { levelAfterId[e.id] = lv[i]; });
  const c = dayDeps.filter(e => e.outcome === 'calm').length, al = dayDeps.filter(e => e.outcome === 'alert').length, w = dayDeps.filter(e => e.outcome === 'mild').length, u = dayDeps.filter(e => e.outcome === 'escalated').length;
  const L = [];
  L.push('End-of-day review for my dog. Please review as the CSAT panel: what the data shows, whether to call it a day, what to change for tomorrow, and any signal that she is stalling or regressing.');
  L.push('');
  L.push('Date: ' + fmtDay(date) + ' · Day type: ' + (DAY_NAME[ds.day_type] || 'not set') + ' · Medicated today: ' + (ds.medicated ? 'YES (reps do not count)' : 'no') + ' · Place: ' + place);
  L.push('Working step now, by place:');
  const placesUsed = Array.from(new Set(live.filter(e => (e.kind === 'dep' || e.kind === 'baseline')).map(e => e.place || 'home')));
  if(placesUsed.indexOf(place) < 0) placesUsed.unshift(place);
  placesUsed.forEach(p => {
    const sp = stateFrom(live, p, date);
    L.push('- ' + (PLACE_LABEL[p] || p) + (p === place ? ' (today)' : '') + ': ' + stepLabel(sp.level) + (sp.level < FIRST_OUT ? ' (step ' + (sp.level + 1) + ' of 13)' : '') + ', ' + runText(sp) + (sp.level === GATE ? ', on ' + sp.runDays + ' of ' + GATE_DAYS + ' days needed' : '') + '.');
  });
  L.push('Today: ' + dayDeps.length + ' reps (' + c + ' calm, ' + al + ' stress signs, ' + w + ' wobble, ' + u + ' upset), ' + rests.length + ' rest blocks' + (rests.length ? ' (' + rests.map(r => (r.minutes != null ? r.minutes : '?') + ' min ' + (OUT_LABEL[r.outcome] || '')).join(', ') + ')' : '') + ', alone time: ' + (alone.length ? alone.map(a => a.minutes + ' min ' + (OUT_LABEL[a.outcome] || '') + (a.trazodone ? ' (trazodone given)' : '')).join(', ') : 'none') + '.');
  const cuesOf = d => { const c = live.find(e => e.kind === 'cues' && e.date === d); return c ? (c.count || 0) : 0; };
  const anyCues = live.some(e => e.kind === 'cues' && (e.count || 0) > 0);
  if(anyCues) L.push('Cues without leaving today (coat, keys, bag, door, no departure): ' + cuesOf(date) + '.');
  L.push('');
  L.push('Reps:');
  dayDeps.forEach((e, i) => {
    const kind = e.medicated ? 'medicated' : (countsAsHard(e, e.level != null ? e.level : e.step) ? 'working' : 'easier');
    const short = e.step >= FIRST_OUT && DUR[e.step] != null && DUR[e.step] <= 299;   // short reps are always the planned time, never the time between taps
    const dur = e.step >= FIRST_OUT && e.actualSec != null ? ' (' + fmtSec(short ? DUR[e.step] : e.actualSec) + (e.byPlan || short ? ', as planned' : '') + ')' : '';
    const extra = [(e.tags || []).join(', '), e.spot ? 'spot: ' + e.spot : '', e.partner ? 'both of us' : '', e.walked ? 'walked first' : ''].filter(Boolean).join('; ');
    L.push((i + 1) + '. ' + hhmm(e.createdAt) + ' · ' + stepLabel(e.step) + dur + ' [' + kind + '] · ' + (OUT_LABEL[e.outcome] || '?') + (restlessSkip(e) ? ' (restless start, not counted against her)' : '') + (extra ? ' · ' + extra : '') + (e.notes ? ' · "' + e.notes + '"' : ''));
  });
  rests.forEach(r => L.push('Rest block ' + hhmm(r.createdAt) + ' · ' + (r.minutes != null ? r.minutes + ' min' : '') + ' · ' + (OUT_LABEL[r.outcome] || '') + (r.notes ? ' · "' + r.notes + '"' : '')));
  alone.forEach(a => L.push('Alone time ' + hhmm(a.createdAt) + ' · ' + a.minutes + ' min · ' + (OUT_LABEL[a.outcome] || '') + (a.trazodone ? ' · trazodone given' : '') + (a.notes ? ' · "' + a.notes + '"' : '')));
  const moves = [];
  let prev = null;
  dayDeps.forEach(e => { const l = levelAfterId[e.id]; if(l != null && prev != null && l !== prev) moves.push(stepLabel(prev) + ' → ' + stepLabel(l)); if(l != null) prev = l; });
  L.push('');
  L.push('Step changes today: ' + (moves.length ? moves.join('; ') : 'none') + '.');
  const tagCount = {}; dayDeps.forEach(e => (e.tags || []).forEach(t => { tagCount[t] = (tagCount[t] || 0) + 1; }));
  const tagList = Object.keys(tagCount).map(t => t + (tagCount[t] > 1 ? ' x' + tagCount[t] : ''));
  if(tagList.length) L.push('Tags seen today: ' + tagList.join(', ') + '.');
  const alerts = helpAlerts(live, date, place);
  if(alerts.length) L.push('Watch-outs: ' + alerts.join(' ') + ' Worth discussing with a behaviourist or vet.');
  // Last 7 days, with the highest working step reached in each place that day
  const dates = Array.from(new Set(live.filter(e => e.kind === 'dep').map(e => e.date))).sort().slice(-7);
  if(dates.length){
    L.push('');
    L.push('Last days (date · day type · reps calm/alert/wobble/upset · working step at end of day, per place):');
    const perPlace = {};
    placesUsed.forEach(p => { const al = depsFor(live, p); perPlace[p] = { all: al, lv: levelsAfter(al, startFor(live, p)) }; });
    dates.forEach(d => {
      const dd = live.filter(e => e.kind === 'dep' && e.date === d);
      const cc = dd.filter(e => e.outcome === 'calm').length, aa = dd.filter(e => e.outcome === 'alert').length, ww = dd.filter(e => e.outcome === 'mild').length, uu = dd.filter(e => e.outcome === 'escalated').length;
      const steps = [];
      placesUsed.forEach(p => {
        const { all: al, lv: lvs } = perPlace[p];
        let idx = -1; al.forEach((e, i) => { if(e.date <= d) idx = i; });
        if(al.some(e => e.date === d)) steps.push((PLACE_LABEL[p] || p) + ': ' + (idx >= 0 ? stepLabel(lvs[idx]) : '-'));
      });
      L.push(fmtDay(d) + ' · ' + ((days[d] && DAY_NAME[days[d].day_type]) || 'type not set') + ' · ' + dd.length + ' reps ' + cc + '/' + aa + '/' + ww + '/' + uu + ' · ' + (steps.join('; ') || '-') + (anyCues ? ' · cues ' + cuesOf(d) : ''));
    });
  }
  // Step history: every step touched in each place, with the days she did it and when she moved on
  const hist = [];
  placesUsed.forEach(p => {
    const al = depsFor(live, p); if(!al.length) return;
    const lvs = levelsAfter(al, startFor(live, p));
    const info = {};
    al.forEach((e, i) => {
      const o = info[e.step] || (info[e.step] = { calm: 0, alert: 0, mild: 0, esc: 0, days: {}, cleared: null });
      if(e.outcome === 'calm') o.calm++; else if(e.outcome === 'alert') o.alert++; else if(e.outcome === 'mild') o.mild++; else o.esc++;
      o.days[e.date] = (o.days[e.date] || 0) + 1;
      const prev = i ? lvs[i - 1] : startFor(live, p);
      if(lvs[i] > prev && info[prev] === undefined) info[prev] = { calm: 0, alert: 0, mild: 0, esc: 0, days: {}, cleared: null };
      if(lvs[i] > prev) info[prev].cleared = e.date;
    });
    hist.push('- ' + (PLACE_LABEL[p] || p) + ':');
    Object.keys(info).map(Number).sort((x, y) => x - y).forEach(k => {
      const o = info[k];
      if(o.calm + o.alert + o.mild + o.esc === 0) return;
      const ds = Object.keys(o.days).sort().map(d => d.slice(8) + '/' + d.slice(5, 7) + (o.days[d] > 1 ? ' x' + o.days[d] : '')).join(', ');
      hist.push('   ' + stepLabel(k) + ': ' + o.calm + ' calm, ' + (o.alert ? o.alert + ' stress signs, ' : '') + o.mild + ' wobble, ' + o.esc + ' upset' + (ds ? ' · days ' + ds : '') + (o.cleared ? ' · moved on ' + o.cleared.slice(8) + '/' + o.cleared.slice(5, 7) : (k === lvs[lvs.length - 1] ? ' · working step now' : '')));
    });
  });
  if(hist.length){
    L.push('');
    L.push('Step history (reps per step, the days they happened, and when she moved up; excludes medicated and voided reps):');
    hist.forEach(h => L.push(h));
  }
  return L.join('\n');
}

if(typeof module !== 'undefined') module.exports = { BASE_DUR, isCoarse, prevCoarse, nextCoarse, downCoarse, downRatio, countsAsHard, isFineDate, HARD_FRAC, DAY_RATIO, DUR, TOP, FIRST_OUT, LAST_CUE, QUICK_CEILING, TOTAL_CEILING, isQuick, STEP_NAMES, CUE_IDS, idOf, indexOfId, stepLabel, stepTag, stepEst, gapSec, fits, need, capFor, sortedByDate, computeState, depsFor, stateFrom, baselineFor, startFor, skippedRanges, barInfo, levelsAfter, rand01, pickNext, ceilingFor, cooldownMs, waitUntil, coachMsg, normalizeEntry, buildSummary, fmtSec, sessionCount, isTiny, restSec, SESSION_MIN, SESSION_MAX, sessionSizeFor, breakMinFor, isSessionStart, warmupPlan, restlessSkip, ALERT2_FROM, setWinFrom, setPlanFrom, SIGNS_FROM, planCount, upRung, planOn, planFor, planSlots, pickFor, pickPlanned, planView, WIN_SIZE, WIN_GOOD, runText, RESTLESS_FROM, RULES_V2_FROM, CLIMB_FROM, CAP3_FROM, LADDER_VER, shorterStep, GATE, GATE_DAYS, GATE_DAY_REPS, dateAdd, helpAlerts, windowStats, weekCompare, progressSeries };
