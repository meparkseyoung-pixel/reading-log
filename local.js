/*
 * 독서기록 휴대폰 앱(사용자 요청, 2026-12-22)
 *
 * 화면(Index.html)은 Apps Script 앱과 똑같고, 화면이 서버에 묻던 일(google.script.run)을 이 파일이 대신 답합니다.
 * - 기록, 목표, 포트폴리오 내용, 잠수네db 정리본은 휴대폰 안(IndexedDB)에 저장해 두고 바로 답합니다.
 * - 저장/삭제/시간/목표는 휴대폰에 먼저 반영하고 "보낼 일"(queue)로 쌓아 두었다가, 인터넷이 되면 차례로
 *   Apps Script 연결 창구(Code.gs의 doPost, fn: 'sync')로 보내 시트에 씁니다. 보낸 뒤 시트의 최신 내용을 받아 바꿉니다.
 * - 책 정보 조회(lookupBook)와 ↻(refreshJamsune)는 인터넷이 필요합니다.
 * - 계산 규칙은 Code.gs와 같습니다(getDay, getMonthDays, getProgress, getMonthly, 횟수). 한쪽을 고치면 다른 쪽도 고칩니다.
 * 연결 열쇠와 창구 주소는 지금 앱(나만 접근)의 목표 화면 "휴대폰 앱 연결" 링크의 # 뒤로 받습니다. 코드에는 넣지 않습니다.
 */
(function () {
  'use strict';

  const CATS = {
    listen: { label: '흘려듣기', type: 'listen', timed: true },
    focus: { label: '집중듣기', lang: 'en', type: 'book', timed: true },
    en_self: { label: '영어책', lang: 'en', type: 'book' },
    ko_self: { label: '한글책', lang: 'ko', type: 'book' },
    ko_mom: { label: '책읽맘(한글)', lang: 'ko', type: 'book' },
    en_mom: { label: '책읽맘(영어)', lang: 'en', type: 'book' },
  };
  const GOAL_ITEMS = [
    { key: 'ko_self', label: '한글책', unit: '쪽' },
    { key: 'en_self', label: '영어책', unit: '쪽' },
    { key: 'listen', label: '흘려듣기', unit: '시간' },
    { key: 'focus', label: '집중듣기', unit: '시간' },
  ];
  const SECTION_TIME = ['영어책', '한글책', '책읽맘', '수학', '기타'];
  const TEXT_SECTIONS = ['수학', '기타'];
  const TOTAL_STAGE = '전체';
  const SEND_MAX = 20; // 한 번에 보내는 일의 수

  // ───────── 글자 도우미(Code.gs와 같은 규칙) ─────────
  const str = v => (v === null || v === undefined ? '' : String(v).trim());
  const toNum = v => {
    if (v === null || v === undefined || v === '') return 0;
    if (typeof v === 'number') return v;
    const m = String(v).replace(/,/g, '').match(/-?\d+(\.\d+)?/);
    return m ? Number(m[0]) : 0;
  };
  const normTitle = s => String(s || '').normalize('NFC').toLowerCase().replace(/따듯/g, '따뜻').replace(/[^\p{L}\p{N}]/gu, '');
  const bracketStage = v => {
    const s = str(v).replace(/\s/g, '');
    if (!s) return '';
    return /^\[.*\]$/.test(s) ? s.toUpperCase() : '[' + s.toUpperCase() + ']';
  };
  const stageKey = v => str(v).replace(/[\[\]\s]/g, '').toUpperCase();
  const fmtMin = min => Math.floor(min / 60) + '시간 ' + (min % 60) + '분';
  const clone = x => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));
  const emptyJam = () => ({ en: [], ko: [], listen: [], focus: [] });
  const checkDate = d => { if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d))) throw new Error('날짜 형식이 올바르지 않습니다: ' + d); };
  const emptyBase = () => ({
    daily: { listen: [], focus: [], en_self: [], ko_self: [], ko_mom: [], en_mom: [] },
    goals: [], extras: {}, snapBuilt: '', snap: null, pulledAt: 0,
  });

  // ───────── 휴대폰 저장소(IndexedDB, 안 되면 localStorage) ─────────
  const DB_NAME = 'rlogApp', STORE = 'kv';
  let dbp = null;
  function idb() {
    if (!dbp) {
      dbp = new Promise((res, rej) => {
        const r = indexedDB.open(DB_NAME, 1);
        r.onupgradeneeded = () => r.result.createObjectStore(STORE);
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
    }
    return dbp;
  }
  async function kvGet(k) {
    try {
      const db = await idb();
      return await new Promise((res, rej) => {
        const q = db.transaction(STORE).objectStore(STORE).get(k);
        q.onsuccess = () => res(q.result);
        q.onerror = () => rej(q.error);
      });
    } catch (e) {
      try { const v = localStorage.getItem('rlogApp:' + k); return v ? JSON.parse(v) : undefined; } catch (_) { return undefined; }
    }
  }
  async function kvSet(k, v) {
    try {
      const db = await idb();
      await new Promise((res, rej) => {
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put(v, k);
        tx.oncomplete = res;
        tx.onerror = () => rej(tx.error);
      });
    } catch (e) {
      try { localStorage.setItem('rlogApp:' + k, JSON.stringify(v)); } catch (_) {}
    }
  }

  // ───────── 상태 ─────────
  let conf = { key: '', api: '' };
  let device = '';         // 이 휴대폰의 이름표(보낸 일 번호 앞에 붙여 서버가 다시 온 일을 알아보게)
  let base = emptyBase();   // 마지막으로 시트에서 받은 내용
  let queue = [];           // 아직 시트에 안 보낸 일 [{id, fn, args}]
  let nextId = 1;
  let view = null;          // base + queue를 휴대폰에서 적용한 결과(화면이 보는 내용)
  const inFlight = new Set();
  let sync = { running: false, lastOk: 0, error: '', timer: null };

  const standalone = () => !!(navigator.standalone || (window.matchMedia && matchMedia('(display-mode: standalone)').matches));

  /** 주소 # 뒤의 k(열쇠), api(창구 주소)를 읽어 저장합니다. 붙여 넣은 연결 코드도 같은 모양입니다. */
  function parseConf(s) {
    const p = new URLSearchParams(String(s || '').replace(/^.*?#/, '').replace(/^#/, ''));
    const key = p.get('k'), api = p.get('api');
    return key && api && /^https:\/\/script\.google\.com\//.test(api) ? { key, api } : null;
  }

  const ready = (async () => {
    device = (await kvGet('device')) || '';
    if (!device) { device = Math.random().toString(36).slice(2, 10); await kvSet('device', device); }
    const saved = await kvGet('conf');
    if (saved && saved.key) conf = saved;
    const fromHash = parseConf(location.hash);
    if (fromHash) {
      conf = fromHash;
      await kvSet('conf', conf);
      // 홈 화면 앱에서는 주소의 열쇠를 지웁니다. 사파리에서는 "홈 화면에 추가"가 이 주소를 쓰도록 남겨 둡니다.
      if (standalone()) history.replaceState(null, '', location.pathname + location.search);
    }
    base = Object.assign(emptyBase(), (await kvGet('base')) || {});
    queue = (await kvGet('queue')) || [];
    nextId = Math.max(1, ...queue.map(o => o.id + 1), (await kvGet('nextId')) || 1);
    compute();
    try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (e) {}
  })();

  async function persist() {
    await kvSet('base', base);
    await kvSet('queue', queue);
    await kvSet('nextId', nextId);
  }

  // ───────── 보낼 일을 휴대폰에서 적용 ─────────
  function listenHit(title) {
    const list = (base.snap && base.snap.listen) || [];
    return list.find(x => normTitle(x.title) === normTitle(title));
  }
  const APPLY = {
    saveRecord(v, [req], op) {
      const cat = CATS[req.cat];
      const f = req.fields || {};
      let title = str(f.title), stage = f.stage;
      if (cat.type === 'listen') { const hit = listenHit(title); if (hit) { title = hit.title; stage = hit.stage; } }
      const addMin = toNum(f.h) * 60 + toNum(f.m);
      const list = v.daily[req.cat];
      const same = list.filter(r => r.date === req.date && normTitle(r.title) === normTitle(title));
      if (cat.timed && same.length) {
        const r = same[0];
        const tot = (r.h || 0) * 60 + (r.m || 0) + addMin;
        r.h = Math.floor(tot / 60); r.m = tot % 60;
        return;
      }
      list.push({
        row: -op.id, date: req.date, title: title, stage: bracketStage(stage),
        pages: toNum(f.pages) || '', rating: toNum(f.rating) || '', count: toNum(f.count) || '',
        h: cat.timed ? Math.floor(addMin / 60) : 0, m: cat.timed ? addMin % 60 : 0,
      });
    },
    deleteRecord(v, [req]) {
      const list = v.daily[req.cat] || [];
      let i = list.findIndex(r => r.row === Number(req.row) && r.date === req.date);
      if (i < 0) i = list.findIndex(r => r.date === req.date && r.title === req.title);
      if (i >= 0) list.splice(i, 1);
    },
    saveSectionTime(v, [date, sec, h, m]) {
      const ex = extrasOf(v, date);
      if (h === '' && m === '') delete ex.times[sec];
      else ex.times[sec] = { h: toNum(h) + Math.floor(toNum(m) / 60), m: toNum(m) % 60 };
    },
    saveSectionTexts(v, [date, sec, lines]) {
      extrasOf(v, date).texts[sec] = (lines || []).map(s => String(s).trim()).filter(Boolean);
    },
    saveGoals(v, [list]) { v.goals = normGoals(list); },
  };
  function extrasOf(v, date) {
    const ex = (v.extras[date] = v.extras[date] || { times: {}, texts: {} });
    ex.times = ex.times || {};
    ex.texts = ex.texts || {};
    TEXT_SECTIONS.forEach(s => (ex.texts[s] = ex.texts[s] || []));
    return ex;
  }
  function normGoals(list) {
    return (list || []).map(g => {
      const item = GOAL_ITEMS.find(x => x.key === g.key);
      const stage = stageKey(g.stage);
      const goal = toNum(g.goal);
      return item && stage && goal > 0 ? { key: item.key, stage: stage, goal: goal } : null;
    }).filter(Boolean);
  }
  function compute() {
    const v = clone({ daily: base.daily, goals: base.goals, extras: base.extras });
    Object.keys(CATS).forEach(k => (v.daily[k] = v.daily[k] || []));
    queue.forEach(op => { try { APPLY[op.fn](v, op.args, op); } catch (e) { console.warn('적용 실패', op, e); } });
    view = v;
  }
  async function enqueue(fn, args) {
    const op = { id: nextId++, fn: fn, args: clone(args) };
    queue.push(op);
    compute();
    await persist();
    badge();
    scheduleSync(300);
    return op;
  }

  // ───────── 화면에 답하는 일(Code.gs의 같은 이름 함수와 같은 결과) ─────────
  const jamByDate = () => (base.snap && base.snap.jamByDate) || {};
  function collectDay(date) {
    const out = {};
    Object.keys(CATS).forEach(k => {
      out[k] = (view.daily[k] || []).filter(r => r.date === date).map(r => ({
        row: r.row, title: r.title, stage: r.stage, pages: r.pages, rating: r.rating, count: r.count, h: r.h || 0, m: r.m || 0,
      }));
    });
    return out;
  }
  function getDay(date) {
    checkDate(date);
    const ex = view.extras[date] || {};
    const texts = { 수학: [], 기타: [] };
    TEXT_SECTIONS.forEach(s => (texts[s] = ((ex.texts || {})[s] || []).slice()));
    return { date: date, records: collectDay(date), times: clone(ex.times || {}), texts: texts, jamsune: clone(jamByDate()[date] || emptyJam()) };
  }
  function getMonthDays(ym) {
    if (!/^\d{4}-\d{2}$/.test(String(ym))) throw new Error('월 형식이 올바르지 않습니다: ' + ym);
    const days = {};
    const day = d => (days[d] = days[d] || { listen: 0, focus: 0, en: 0, ko: 0, mom: 0 });
    Object.keys(CATS).forEach(k => {
      (view.daily[k] || []).forEach(r => {
        if (String(r.date).slice(0, 7) !== ym) return;
        const x = day(r.date);
        const min = (r.h || 0) * 60 + (r.m || 0);
        if (k === 'listen') x.listen += min || 1;
        else if (k === 'focus') x.focus += min || 1;
        else if (k === 'en_self') x.en += toNum(r.pages) || 1;
        else if (k === 'ko_self') x.ko += toNum(r.pages) || 1;
        else x.mom += 1;
      });
    });
    const jam = jamByDate();
    Object.keys(jam).forEach(d => {
      if (d.slice(0, 7) !== ym) return;
      const x = day(d);
      jam[d].en.forEach(r => (x.en += Number(r.pages) || 1));
      jam[d].ko.forEach(r => (x.ko += Number(r.pages) || 1));
      jam[d].listen.forEach(r => (x.listen += r.h * 60 + r.m || 1));
      jam[d].focus.forEach(r => (x.focus += r.h * 60 + r.m || 1));
    });
    return { ym: ym, days: days };
  }
  const stageOrder = s => {
    if (s === '단계 없음') return ['~', 0];
    const m = s.match(/^([A-Z]+)(\d+)/);
    return m ? [m[1], Number(m[2])] : [s, 0];
  };
  const byStage = (a, b) => {
    const x = stageOrder(a), y = stageOrder(b);
    return x[0] === y[0] ? x[1] - y[1] : x[0] < y[0] ? -1 : 1;
  };
  /** 기록마다 fn(항목, 날짜, 단계, 양)을 부릅니다. 책은 쪽(잠수네는 쪽수 × 횟수), 듣기는 분. */
  function eachAmount(fn) {
    ['ko_self', 'en_self'].forEach(k => view.daily[k].forEach(r => fn(k, r.date, r.stage, toNum(r.pages))));
    ['listen', 'focus'].forEach(k => view.daily[k].forEach(r => fn(k, r.date, r.stage, (r.h || 0) * 60 + (r.m || 0))));
    const jam = jamByDate();
    Object.keys(jam).forEach(d => {
      jam[d].ko.forEach(r => fn('ko_self', d, r.stage, (Number(r.pages) || 0) * (Number(r.count) || 1)));
      jam[d].en.forEach(r => fn('en_self', d, r.stage, (Number(r.pages) || 0) * (Number(r.count) || 1)));
      ['listen', 'focus'].forEach(k => jam[d][k].forEach(r => fn(k, d, r.stage, r.h * 60 + r.m)));
    });
  }
  function getProgress() {
    const res = {};
    GOAL_ITEMS.forEach(g => (res[g.key] = { stages: {}, noStage: { rows: 0, amount: 0 }, totalGoal: 0 }));
    eachAmount((key, d, stage, amount) => {
      if (!amount) return;
      const s = stageKey(stage);
      if (!s) { res[key].noStage.rows++; res[key].noStage.amount += amount; return; }
      const st = (res[key].stages[s] = res[key].stages[s] || { done: 0, goal: 0 });
      st.done += amount;
    });
    view.goals.forEach(g => {
      if (!res[g.key]) return;
      if (g.stage === TOTAL_STAGE) { res[g.key].totalGoal = g.goal; return; }
      const st = (res[g.key].stages[g.stage] = res[g.key].stages[g.stage] || { done: 0, goal: 0 });
      st.goal = g.goal;
    });
    const items = GOAL_ITEMS.map(g => {
      const r = res[g.key];
      const stages = Object.keys(r.stages).sort(byStage).map(s => ({ stage: s, done: r.stages[s].done, goal: r.stages[s].goal }));
      return { key: g.key, label: g.label, unit: g.unit, stages: stages, noStage: r.noStage, totalGoal: r.totalGoal };
    });
    return { items: items, settings: { includeJamsune: true } };
  }
  function getMonthly(year) {
    if (!Number(year)) {
      const now = new Date();
      year = now.getFullYear() - (now.getMonth() + 1 < 3 ? 1 : 0);
    }
    year = Number(year);
    const months = [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 1, 2];
    const res = {};
    GOAL_ITEMS.forEach(g => (res[g.key] = { data: {}, stages: {}, noStage: 0 }));
    eachAmount((key, d, stage, amount) => {
      if (!amount || !/^\d{4}-\d{2}/.test(String(d))) return;
      const mo = Number(d.slice(5, 7));
      if (Number(d.slice(0, 4)) !== (mo >= 3 ? year : year + 1)) return;
      const s = stageKey(stage) || '단계 없음';
      if (s === '단계 없음') res[key].noStage++;
      res[key].stages[s] = true;
      const m = (res[key].data[mo] = res[key].data[mo] || {});
      m[s] = (m[s] || 0) + amount;
    });
    const items = GOAL_ITEMS.map(g => {
      const r = res[g.key];
      const stages = Object.keys(r.stages).sort(byStage);
      return {
        key: g.key, label: g.label, unit: g.unit, stages: stages, noStage: r.noStage,
        months: months.map(mo => ({ month: mo, year: mo >= 3 ? year : year + 1, values: stages.map(s => (r.data[mo] && r.data[mo][s]) || 0) })),
      };
    });
    return { year: year, items: items, settings: { includeJamsune: true } };
  }
  /** 횟수 = max(잠수네 같은 제목 횟수 합, 셀프 기록 최대 횟수) + 1 (Code.gs computeCount_와 같음) */
  function localCount(cat, titles) {
    const keys = new Set(titles.filter(Boolean).map(normTitle).filter(Boolean));
    let sum = 0, max = 0;
    const cb = ((base.snap && base.snap.countBase) || {})[cat] || {};
    keys.forEach(k => { const e = cb[k]; if (e) { sum += e[0]; max = Math.max(max, e[1]); } });
    const cats = cat === 'ko_mom' || cat === 'en_mom' ? ['ko_mom', 'en_mom'] : [cat];
    cats.forEach(c => view.daily[c].forEach(r => { if (keys.has(normTitle(r.title))) max = Math.max(max, toNum(r.count) || 1); }));
    return Math.max(sum, max) + 1;
  }
  function needSnap() {
    if (!base.snap) throw new Error(conf.key ? '처음 내용을 시트에서 받는 중이에요. 잠시 뒤 다시 눌러 주세요.' : NOT_LINKED);
    return base.snap;
  }
  const NOT_LINKED = '휴대폰 앱이 아직 시트와 연결되지 않았어요. 지금 앱의 목표 화면에서 "휴대폰 앱 연결"을 눌러 주세요.';

  const SERVER = {
    getDay: getDay,
    getMonthDays: getMonthDays,
    getDayAndMonth: date => ({ day: getDay(date), month: getMonthDays(String(date).slice(0, 7)) }),
    getProgress: getProgress,
    getMonthly: getMonthly,
    getProgressAll: year => ({ progress: getProgress(), monthly: getMonthly(year) }),
    getGoals: () => clone(view.goals),
    getSettings: () => ({ includeJamsune: true }),
    getBookTitles: () => clone(needSnap().titles),
    getListenTitles: () => clone(needSnap().listen),

    async saveRecord(req) {
      const cat = CATS[req && req.cat];
      if (!cat) throw new Error('알 수 없는 항목입니다.');
      checkDate(req.date);
      const f = req.fields || {};
      let title = str(f.title);
      if (!title) throw new Error('제목이 비어 있습니다.');
      if (cat.type === 'listen') {
        needSnap();
        const hit = listenHit(title);
        if (!hit) throw new Error('"' + title + '"은(는) 흘려듣기 목록(잠수네db)에 없는 제목입니다. 목록에서 골라 주세요.');
        title = hit.title;
      }
      const addMin = toNum(f.h) * 60 + toNum(f.m);
      const same = view.daily[req.cat].filter(r => r.date === req.date && normTitle(r.title) === normTitle(title));
      let message;
      if (cat.timed && same.length) {
        if (!addMin) throw new Error('오늘 이미 기록된 제목입니다. 더할 시간을 입력해 주세요.');
        const old = (same[0].h || 0) * 60 + (same[0].m || 0);
        message = '같은 날 같은 제목이라 시간을 합쳤습니다: ' + fmtMin(old) + ' + ' + fmtMin(addMin) + ' = ' + fmtMin(old + addMin);
      } else {
        if (!cat.timed && same.length && !req.force) {
          return { ok: false, duplicate: true, message: '이 날짜에 같은 책이 이미 기록되어 있습니다. 한 번 더 읽은 것이 맞으면 "그래도 저장"을 눌러 주세요.' };
        }
        message = '"' + title + '"을(를) 저장했습니다.';
        if (cat.timed && !addMin) message += ' 시간이 비어 있습니다.';
        if (cat.type !== 'listen' && !bracketStage(f.stage)) message += ' 단계가 비어 있습니다.';
      }
      // 휴대폰에서 이미 같은 책 확인을 했으므로 시트에는 그대로 씁니다. 흘려듣기는 목록의 제목 표기로 보냅니다.
      const send = Object.assign({}, req, { force: true, fields: Object.assign({}, f, { title: title }) });
      await enqueue('saveRecord', [send]);
      return { ok: true, message: message, day: getDay(req.date) };
    },

    async deleteRecord(req) {
      if (!CATS[req && req.cat]) throw new Error('알 수 없는 항목입니다.');
      checkDate(req.date);
      const row = Number(req.row);
      if (row < 0) {
        // 아직 시트에 안 보낸 기록: 보내는 중이 아니면 보낼 일에서 뺍니다(같은 날 같은 제목에 더한 시간도 함께)
        const addOp = queue.find(o => o.id === -row);
        const related = addOp ? queue.filter(o => o === addOp || (o.id > addOp.id && o.fn === 'saveRecord' && o.args[0].cat === req.cat &&
          o.args[0].date === req.date && normTitle(o.args[0].fields && o.args[0].fields.title) === normTitle(req.title))) : [];
        if (addOp && !related.some(o => inFlight.has(o.id))) {
          queue = queue.filter(o => related.indexOf(o) < 0);
          compute();
          await persist();
          badge();
          return { ok: true, message: '"' + req.title + '" 기록을 지웠습니다.', day: getDay(req.date) };
        }
      }
      await enqueue('deleteRecord', [{ cat: req.cat, date: req.date, title: req.title, row: row }]);
      return { ok: true, message: '"' + req.title + '" 기록을 지웠습니다.', day: getDay(req.date) };
    },

    async saveSectionTime(date, sec, h, m) {
      if (SECTION_TIME.indexOf(sec) < 0) throw new Error('시간을 적을 수 없는 항목입니다.');
      checkDate(date);
      await enqueue('saveSectionTime', [date, sec, h, m]);
      return getDay(date);
    },
    async saveSectionTexts(date, sec, lines) {
      if (TEXT_SECTIONS.indexOf(sec) < 0) throw new Error('내용을 적을 수 없는 항목입니다.');
      checkDate(date);
      await enqueue('saveSectionTexts', [date, sec, (lines || []).map(s => String(s).trim()).filter(Boolean)]);
      return getDay(date);
    },
    async saveGoals(list) {
      await enqueue('saveGoals', [list]);
      return getProgress();
    },

    async lookupBook(req) {
      const r = await remote('lookupBook', [req]);
      if (r && r.fields && r.fields.title) r.fields.count = localCount(req.cat, [r.fields.title, req.matchTitle || req.title]);
      return r;
    },
    async refreshJamsune() {
      await runSync(); // 먼저 보낼 일을 보내고
      const data = await remote('refreshJamsune', []);
      await applyPull(data);
      return true;
    },
    getPhoneLink() { throw new Error('이미 휴대폰 앱이에요.'); },
  };

  // ───────── 시트와 맞추기 ─────────
  async function remote(fn, args, extra) {
    if (!conf.key || !conf.api) throw new Error(NOT_LINKED);
    if (navigator.onLine === false) throw new Error('인터넷에 연결되어 있지 않아요.');
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 120000);
    let res;
    try {
      // 글자(text/plain)로 보내야 브라우저가 미리 묻지 않고 바로 보냅니다(Apps Script는 미리 묻는 요청에 답하지 않음)
      res = await fetch(conf.api, {
        method: 'POST', body: JSON.stringify(Object.assign({ key: conf.key, fn: fn, args: args || [] }, extra || {})),
        redirect: 'follow', credentials: 'omit', signal: ctl.signal,
      });
    } catch (e) {
      throw new Error(e && e.name === 'AbortError' ? '시트 서버가 응답하지 않아요. 잠시 뒤 다시 해 주세요.' : '인터넷 연결을 확인해 주세요.');
    } finally { clearTimeout(timer); }
    let j;
    try { j = await res.json(); } catch (e) { throw new Error('시트 서버의 답을 읽지 못했어요(' + res.status + ').'); }
    if (!j.ok) { const err = new Error(j.error || '시트 서버 오류'); err.server = true; throw err; }
    return j.data;
  }

  async function applyPull(data) {
    if (!data) return;
    const before = JSON.stringify(view) + '|' + base.snapBuilt;
    base.daily = Object.assign(emptyBase().daily, data.daily || {});
    base.goals = data.goals || [];
    base.extras = data.extras || {};
    if (data.snap) { base.snap = data.snap; base.snapBuilt = data.snapBuilt; }
    base.pulledAt = Date.now();
    compute();
    await persist();
    if (JSON.stringify(view) + '|' + base.snapBuilt !== before) changed();
  }
  let changedTimer = null;
  function changed() {
    clearTimeout(changedTimer);
    changedTimer = setTimeout(() => window.dispatchEvent(new Event('rlog:changed')), 50);
  }

  /**
   * 보낼 일을 차례로(한 번에 SEND_MAX개) 보내고, 그때마다 시트의 최신 내용을 받습니다.
   * 보낼 일이 없어도 한 번은 최신 내용을 받습니다. 이미 도는 중이면 그 실행이 새로 쌓인 일까지 보냅니다.
   */
  async function runSync() {
    await ready;
    if (!conf.key || !conf.api) return;
    if (sync.running) return;
    sync.running = true;
    badge();
    try {
      for (let first = true; first || queue.length; first = false) {
        const batch = queue.slice(0, SEND_MAX);
        batch.forEach(o => inFlight.add(o.id));
        let r;
        try {
          r = await remote('sync', [], { ops: batch.map(o => ({ id: device + ':' + o.id, fn: o.fn, args: o.args })), snapBuilt: base.snapBuilt });
        } finally { batch.forEach(o => inFlight.delete(o.id)); }
        const localId = x => Number(String(x).split(':').pop());
        const gone = new Set((r.done || []).map(localId));
        (r.failed || []).forEach(f => {
          gone.add(localId(f.id));
          const op = queue.find(o => o.id === localId(f.id));
          notify('시트에 저장하지 못한 기록이 있어요' + (op ? '(' + describe(op) + ')' : '') + ': ' + f.error);
        });
        queue = queue.filter(o => !gone.has(o.id));
        await applyPull(r.data);
        if (r.retry) { sync.error = '시트가 바빠서 잠시 뒤 다시 보낼게요.'; scheduleSync(30000); return; }
        // 보냈는데 아무것도 처리되지 않았으면 멈춤(같은 일을 되풀이하지 않게)
        if (batch.length && !(r.done || []).length && !(r.failed || []).length) { scheduleSync(60000); return; }
      }
      sync.lastOk = Date.now();
      sync.error = '';
    } catch (e) {
      sync.error = (e && e.message) || String(e);
      if (e && e.server) notify(sync.error);
      scheduleSync(60000);
    } finally {
      sync.running = false;
      badge();
    }
  }
  function scheduleSync(ms) {
    clearTimeout(sync.timer);
    sync.timer = setTimeout(() => runSync(), ms);
  }
  function describe(op) {
    const a = op.args[0];
    if (op.fn === 'saveRecord') return a.date + ' ' + ((a.fields && a.fields.title) || '');
    if (op.fn === 'deleteRecord') return a.date + ' ' + a.title + ' 삭제';
    if (op.fn === 'saveGoals') return '목표';
    return op.args[0] + ' ' + op.args[1];
  }
  function notify(msg) {
    if (typeof window.toast === 'function') window.toast(msg, true);
    else console.warn(msg);
  }

  // ───────── 화면 표시: 시트와 맞추는 상태 ─────────
  function badge() {
    let el = document.getElementById('phone-sync');
    if (!el) {
      if (!document.body) return;
      el = document.createElement('div');
      el.id = 'phone-sync';
      el.style.cssText = 'position:fixed;left:8px;top:calc(env(safe-area-inset-top) + 50px);z-index:30;background:rgba(0,0,0,.72);color:#fff;font-size:12px;padding:4px 9px;border-radius:12px;pointer-events:none';
      document.body.appendChild(el);
    }
    let t = '';
    if (queue.length) {
      t = sync.running ? '시트에 보내는 중 ' + queue.length + '건…'
        : navigator.onLine === false ? '보낼 기록 ' + queue.length + '건 · 인터넷이 되면 보내요'
        : '보낼 기록 ' + queue.length + '건' + (sync.error ? ' · ' + sync.error : '');
    }
    el.textContent = t;
    el.style.display = t ? '' : 'none';
  }

  window.PHONE_APP = {
    info() {
      const when = sync.lastOk ? new Date(sync.lastOk).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' }) : '';
      return '📱 휴대폰 앱입니다. 기록은 이 휴대폰에 먼저 저장되고 인터넷이 되면 구글 시트에 맞춰요.' +
        (queue.length ? ' 아직 보내지 않은 기록 ' + queue.length + '건.' : ' 보낼 기록 없음.') +
        (when ? ' 마지막으로 맞춘 시각 ' + when + '.' : '');
    },
    status: () => ({ linked: !!conf.key, queue: queue.length, running: sync.running, error: sync.error, lastOk: sync.lastOk, pulledAt: base.pulledAt }),
    syncNow: () => runSync(),
  };

  // ───────── google.script.run 대신 ─────────
  function runner(ok, fail) {
    return new Proxy({}, {
      get(_, name) {
        if (name === 'withSuccessHandler') return h => runner(h, fail);
        if (name === 'withFailureHandler') return h => runner(ok, h);
        return (...args) => {
          ready.then(() => {
            const fn = SERVER[name];
            if (!fn) throw new Error('휴대폰 앱에서는 쓸 수 없는 기능이에요: ' + String(name));
            return fn(...clone(args));
          }).then(r => { if (ok) ok(clone(r)); }, e => { if (fail) fail(e instanceof Error ? e : new Error(String(e))); });
        };
      },
    });
  }
  window.google = {
    script: {
      run: runner(null, null),
      url: { getLocation(cb) { const q = {}; new URLSearchParams(location.search).forEach((v, k) => (q[k] = v)); cb({ parameter: q, hash: '' }); } },
      host: {},
    },
  };

  // ───────── 연결 안내(열쇠가 없을 때, 사파리에서 처음 열었을 때) ─────────
  function setupScreen() {
    if (standalone() && conf.key) return;
    if (!standalone() && conf.key && !parseConf(location.hash)) return; // 사파리에서 그냥 다시 연 경우
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;inset:0;z-index:100;background:#fff;overflow:auto;padding:calc(env(safe-area-inset-top) + 24px) 20px 40px;font-size:16px;line-height:1.6';
    const code = conf.key ? 'k=' + conf.key + '&api=' + encodeURIComponent(conf.api) : '';
    if (!standalone() && conf.key) {
      box.innerHTML = `<h2 style="margin:0 0 12px;color:#c62828">📱 연결됐어요</h2>
        <p>이제 이 화면을 홈 화면에 앱으로 추가해 주세요.</p>
        <ol style="padding-left:20px"><li>아래쪽(또는 위쪽) <b>공유 버튼</b> <span style="font-size:20px">⎙</span>을 누릅니다.</li>
        <li><b>홈 화면에 추가</b>를 누르고 <b>추가</b>를 누릅니다.</li>
        <li>홈 화면의 <b>독서기록</b> 아이콘으로 엽니다. 처음 열 때 "연결 코드"를 물으면, 아래 버튼으로 복사한 코드를 붙여 넣어 주세요.</li></ol>
        <button id="ps-copy" style="width:100%;height:48px;border-radius:10px;background:#c62828;color:#fff;font-size:16px;margin:8px 0">연결 코드 복사</button>
        <p style="color:#888;font-size:13px">연결 코드는 비밀번호와 같아요. 다른 사람에게 보내지 마세요.</p>
        <button id="ps-close" style="width:100%;height:44px;border-radius:10px;border:1px solid #ccc;font-size:15px">사파리에서 그냥 써 보기</button>`;
    } else {
      box.innerHTML = `<h2 style="margin:0 0 12px;color:#c62828">📱 시트와 연결이 필요해요</h2>
        <p>지금 쓰시는 독서기록 앱(구글)을 열고 <b>목표</b> 화면 맨 아래 <b>휴대폰 앱 연결</b>을 누르면 연결돼요.</p>
        <p>그 화면에서 복사한 <b>연결 코드</b>가 있으면 아래에 붙여 넣어 주세요.</p>
        <textarea id="ps-code" rows="4" style="width:100%;border:1px solid #bbb;border-radius:8px;padding:8px;font-size:14px" placeholder="k=...&api=..."></textarea>
        <button id="ps-save" style="width:100%;height:48px;border-radius:10px;background:#c62828;color:#fff;font-size:16px;margin-top:10px">연결</button>
        <p id="ps-msg" style="color:#c62828"></p>`;
    }
    document.body.appendChild(box);
    const q = id => box.querySelector(id);
    if (q('#ps-copy')) q('#ps-copy').onclick = async () => {
      try { await navigator.clipboard.writeText(code); q('#ps-copy').textContent = '복사했어요'; }
      catch (e) { prompt('아래 코드를 길게 눌러 복사해 주세요.', code); }
    };
    if (q('#ps-close')) q('#ps-close').onclick = () => box.remove();
    if (q('#ps-save')) q('#ps-save').onclick = async () => {
      const c = parseConf('#' + q('#ps-code').value.trim().replace(/^.*#/, ''));
      if (!c) { q('#ps-msg').textContent = '연결 코드가 올바르지 않아요. 다시 복사해 주세요.'; return; }
      conf = c;
      await kvSet('conf', conf);
      box.remove();
      runSync();
    };
  }

  // ───────── 시작 ─────────
  document.addEventListener('DOMContentLoaded', () => {
    ready.then(() => {
      setupScreen();
      badge();
      runSync();
    });
  });
  window.addEventListener('online', () => { badge(); runSync(); });
  window.addEventListener('offline', badge);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - (base.pulledAt || 0) > 60000) runSync();
  });
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
  }
})();
