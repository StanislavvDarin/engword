/* English Words — алгоритм повторения FSRS (версия 6). Чистые функции, без доступа к DOM.
 *
 * Для каждого СЛОВА хранятся (в w.f; старое поле w.b больше не используется):
 *   s   — прочность: через сколько дней вероятность вспомнить слово упадёт до 90%;
 *   d   — сложность слова для вас, от 1 (лёгкое) до 10 (трудное);
 *   at  — время последнего повторения (мс); n — сколько раз слово повторялось; lp — сколько раз его забывали;
 *   intro — номер дня, когда слово показали впервые; ks — знали слово с первого взгляда;
 *   miss / pend — слово «не добито» в занятии (были ответы «не знаю»).
 *   lv  — уровень из старой системы, остаётся нетронутым (для возврата к уровням).
 * В занятии слово показывается во всех включённых направлениях. Оценка за занятие одна на слово:
 * все направления «знаю» с первого раза → «помню» (Good), хоть одна ошибка → «забыл» (Again), а затем
 * повторы в этом же занятии, пока не будет «знаю».
 * Срок повторения: день, когда вероятность вспомнить падает до выбранного уровня (настройка «насколько хорошо помнить»).
 * Формулы и параметры — как в открытой эталонной реализации FSRS (py-fsrs 6).
 */
(function () {
  'use strict';
  const EW = (window.EW = window.EW || {});

  const MIN = 60000, HOUR = 3600000, DAY = 86400000;
  const DEFAULT_MAX_DAYS = 365;
  const DEFAULT_RETENTION = 0.9;
  const GAP = 4;
  const MASTERED_DAYS = 21; // «прочно выучено»: прочность 3 недели и больше
  const EXTRA_REST_MS = 30 * MIN; // в дополнительное повторение не берём слова, повторённые в последние полчаса

  // Параметры FSRS-6 по умолчанию (обучены на миллионах реальных повторений)
  const W = [0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542];
  const DECAY = -W[20];
  const FACTOR = Math.pow(0.9, 1 / DECAY) - 1;
  const AGAIN = 1, GOOD = 3, EASY = 4;
  const MIGRATED_D = 5; // сложность для слов из старой системы: средняя (истории ответов тогда не было)

  // Номер «учебного дня». День меняется в 4 утра.
  function dayNum(ms) {
    const d = new Date((ms == null ? Date.now() : ms) - 4 * HOUR);
    return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY);
  }
  // Начало учебного дня с номером n (4 утра по местному времени)
  function dayStart(n) {
    const dt = new Date(n * DAY);
    return new Date(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate(), 4).getTime();
  }

  const maxDaysOf = (o) => Math.max(1, Math.min(36500, Math.round((o && o.maxDays) || DEFAULT_MAX_DAYS)));
  const retentionOf = (o) => Math.max(0.7, Math.min(0.97, (o && +o.retention) || DEFAULT_RETENTION));

  /* ---------- формулы FSRS ---------- */
  const clampD = (d) => Math.min(10, Math.max(1, d));
  const clampS = (s) => Math.max(0.001, s);
  const initS = (g) => clampS(W[g - 1]);
  function initD(g, clamp) {
    const d = W[4] - Math.exp(W[5] * (g - 1)) + 1;
    return clamp === false ? d : clampD(d);
  }
  function nextD(d, g) {
    const delta = -(W[6] * (g - 3));
    const damped = d + ((10 - d) * delta) / 9;
    return clampD(W[7] * initD(EASY, false) + (1 - W[7]) * damped);
  }
  function shortS(s, g) {
    let inc = Math.exp(W[17] * (g - 3 + W[18])) * Math.pow(s, -W[19]);
    if (g >= 2) inc = Math.max(inc, 1);
    return clampS(s * inc);
  }
  function recallS(d, s, r) {
    return clampS(s * (1 + Math.exp(W[8]) * (11 - d) * Math.pow(s, -W[9]) * (Math.exp((1 - r) * W[10]) - 1)));
  }
  function forgetS(d, s, r) {
    const longTerm = W[11] * Math.pow(d, -W[12]) * (Math.pow(s + 1, W[13]) - 1) * Math.exp((1 - r) * W[14]);
    const shortTerm = s / Math.exp(W[17] * W[18]);
    return clampS(Math.min(longTerm, shortTerm));
  }
  // Вероятность вспомнить через t дней при прочности s
  const retr = (t, s) => (s > 0 ? Math.pow(1 + (FACTOR * Math.max(0, t)) / s, DECAY) : 0);
  // Через сколько дней повторять: когда вероятность упадёт до нужного уровня (не меньше 1 дня, не больше максимума)
  function intervalDays(s, o) {
    const r = retentionOf(o);
    const i = Math.round((s / FACTOR) * (Math.pow(r, 1 / DECAY) - 1));
    return Math.min(maxDaysOf(o), Math.max(1, i));
  }

  function blank() { return { s: 0, d: 0, at: 0, n: 0, lp: 0, intro: 0, ks: false, miss: 0, pend: false }; }

  // Прочность для слов из старой системы уровней: текущий интервал уровня
  function legacyS(lv) {
    if (lv <= 0) return 0;
    if (lv === 1) return 0.25;
    if (lv === 2) return 0.5;
    if (lv === 3) return 0.75;
    return lv - 3;
  }
  /*
   * Приводит карточку к текущему виду. Карточки старых версий переводятся сами, без записи в данные:
   * уровень → прочность (равна прежнему интервалу), сложность — средняя. Поле lv остаётся как было.
   */
  function norm(card) {
    if (!card) return blank();
    if (card.s > 0) return Object.assign(blank(), card);
    const c = Object.assign(blank(), card);
    let lv = card.lv;
    let at = card.at || 0;
    if (lv === undefined) { // самая первая версия (st/iv/last)
      lv = 0;
      if (card.st === 2) lv = 3 + Math.max(1, Math.min(3650, Math.round(card.iv || 1)));
      else if (card.st === 1 || card.st === 3) lv = 1;
      at = card.last || at;
    }
    c.s = legacyS(lv);
    if (c.s > 0) { c.d = MIGRATED_D; c.at = at || Date.now(); }
    return c;
  }
  const started = (c) => c.s > 0 || c.pend;
  const isNew = (c) => !started(c);
  const isMastered = (card) => norm(card).s >= MASTERED_DAYS;

  function dueAt(card, o) {
    const c = norm(card);
    if (c.pend) return 0;
    if (c.s > 0) return dayStart(dayNum(c.at) + intervalDays(c.s, o));
    return Infinity;
  }
  // Насколько хорошо слово помнится прямо сейчас (0…1)
  function recallNow(card, now) {
    const c = norm(card);
    if (!(c.s > 0)) return 0;
    return retr(((now == null ? Date.now() : now) - c.at) / DAY, c.s);
  }

  // Карточка слова (хранится в w.f; у старых данных может быть только w.b)
  const cardOf = (w) => norm(w && w.f != null ? w.f : w && w.b);
  function dirsOf(dirs) {
    const a = [];
    if (!dirs || dirs.f) a.push('f');
    if (!dirs || dirs.b) a.push('b');
    return a.length ? a : ['f'];
  }

  // Один ответ по FSRS для слова, которое уже изучается
  function review(c, g, now) {
    const t = Math.max(0, dayNum(now) - dayNum(c.at));
    if (t < 1) c.s = shortS(c.s, g);
    else {
      const r = retr(t, c.s);
      c.s = g === AGAIN ? forgetS(c.d, c.s, r) : recallS(c.d, c.s, r);
    }
    c.d = nextD(c.d, g);
    c.at = now;
  }

  /*
   * Итог занятия по слову, когда оно верно отвечено во всех направлениях. miss — сколько раз за занятие ответили «не знаю».
   * Без ошибок — оценка «помню». С ошибками — «забыл», затем каждый следующий «не знаю» и финальное «знаю» в этом же занятии.
   */
  function finish(card, miss, now, o) {
    now = now == null ? Date.now() : now;
    const c = norm(card);
    miss = Math.max(0, miss || 0);
    if (!(c.s > 0)) {
      const g = miss ? AGAIN : GOOD;
      c.s = initS(g); c.d = initD(g); c.at = now;
      for (let i = 1; i < miss; i++) review(c, AGAIN, now);
      if (miss) review(c, GOOD, now);
      c.intro = c.intro || dayNum(now);
      c.ks = !miss;
    } else {
      review(c, miss ? AGAIN : GOOD, now);
      for (let i = 1; i < miss; i++) review(c, AGAIN, now);
      if (miss) { review(c, GOOD, now); c.lp = (c.lp || 0) + 1; }
    }
    c.n = (c.n || 0) + 1;
    c.miss = 0; c.pend = false; c.at = now;
    return c;
  }
  // «Не знаю» в занятии: слово не добито. Прочность пока не меняется — итог считается, когда слово будет пройдено.
  function failed(card, miss, now) {
    now = now == null ? Date.now() : now;
    const c = norm(card);
    if (!(c.s > 0)) Object.assign(c, { intro: c.intro || dayNum(now), ks: false });
    return Object.assign(c, { miss, pend: true });
  }
  // Ручная смена прочности (в днях). 0 — слово снова становится новым.
  function setStrength(card, days, now) {
    now = now == null ? Date.now() : now;
    days = Math.max(0, Math.min(36500, +days || 0));
    const c = norm(card);
    if (!days) { const b = blank(); if (c.lv !== undefined) b.lv = c.lv; return b; }
    return Object.assign(c, { s: days, d: c.d || initD(GOOD), at: now, pend: false, miss: 0, intro: c.intro || dayNum(now), ks: c.intro ? c.ks : true });
  }

  function fmtInterval(ms) {
    const m = Math.max(1, Math.round(ms / MIN));
    if (m < 60) return m + ' мин';
    const h = Math.round(m / 60);
    if (h < 24) return h + ' ч';
    const d = Math.round(ms / DAY);
    if (d < 60) return d + ' д';
    if (d < 365) return Math.round(d / 30) + ' мес';
    return (Math.round((d / 365) * 10) / 10).toString().replace('.', ',') + ' г';
  }
  const fmtDays = (days) => (days < 1 ? 'меньше суток' : fmtInterval(days * DAY));
  // Когда слово «созреет»: «сейчас» или «через …» (сроки считаются днями, день начинается в 4 утра)
  function fmtDue(card, now, o) {
    now = now == null ? Date.now() : now;
    const d = dueAt(card, o);
    if (d === Infinity) return '';
    if (d <= now) return 'сейчас';
    const days = dayNum(d) - dayNum(now);
    return days <= 1 ? 'завтра' : 'через ' + fmtInterval(days * DAY);
  }
  // Подписи под кнопками. miss — ошибок по слову в этом занятии; more — осталось ли ещё направление
  function preview(card, miss, more, now, o) {
    if (more) return { yes: 'ещё в другую сторону', no: 'ещё раз сегодня' };
    const next = finish(JSON.parse(JSON.stringify(norm(card))), miss, now, o);
    const days = intervalDays(next.s, o);
    return { yes: days <= 1 ? 'повтор завтра' : 'повтор через ' + fmtInterval(days * DAY), no: 'ещё раз сегодня' };
  }

  /* Сколько новых слов уже «потрачено» сегодня: показанные впервые сегодня, кроме тех, что сразу ответили «знаю». */
  function introducedToday(words, today) {
    let n = 0;
    for (const w of words) {
      if (w.d) continue;
      const c = cardOf(w);
      if (started(c) && c.intro === today && !c.ks) n++;
    }
    return n;
  }

  function shuffle(arr, rnd) {
    rnd = rnd || Math.random;
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
    }
    return arr;
  }

  // Слова для дополнительного повторения: уже изучаемые, не «пора повторять», не повторённые за последние полчаса,
  // начиная с тех, что помнятся хуже всего
  function extraPool(words, o) {
    const now = o.now == null ? Date.now() : o.now;
    const out = [];
    for (const w of words) {
      if (w.d) continue;
      const c = cardOf(w);
      if (!(c.s > 0) || c.pend) continue;
      if (dueAt(c, o) <= now) continue;
      if (now - c.at < EXTRA_REST_MS) continue;
      out.push({ w, r: retr((now - c.at) / DAY, c.s) });
    }
    out.sort((a, b) => a.r - b.r);
    return out;
  }

  /*
   * Очередь занятия. o.mode: 'review' — недоученные и подошедшие повторения; 'new' — новые слова в пределах дневного лимита
   * (или o.extraNew штук сверх лимита); 'extra' — дополнительное повторение (o.extra штук слов, которые помнятся хуже всего);
   * без режима — повторение и новые вместе. Каждое слово даёт карточку на каждое включённое направление,
   * порядок полностью случайный, карточки одного слова не стоят рядом.
   */
  function buildQueue(words, o) {
    const now = o.now == null ? Date.now() : o.now;
    const today = dayNum(now);
    const D = dirsOf(o.dirs);
    const mode = o.mode;
    const pend = [], rev = [], fresh = [];
    for (const w of words) {
      if (w.d) continue;
      const c = cardOf(w);
      if (c.pend) pend.push({ w });
      else if (c.s > 0) { if (dueAt(c, o) <= now) rev.push({ w }); }
      else fresh.push({ w });
    }
    shuffle(fresh, o.rnd);
    const limit = o.extraNew != null ? Math.max(0, Math.floor(o.extraNew)) : Math.max(0, (o.newPerDay == null ? 10 : o.newPerDay) - introducedToday(words, today));
    const news = fresh.slice(0, limit);
    const units = [];
    const U = (arr, kind) => arr.forEach((x) => units.push({ id: x.w.id, kind }));
    const pool = extraPool(words, o);
    if (mode === 'extra') {
      U(pool.slice(0, Math.max(0, Math.floor(o.extra || 0))), 'extra');
    } else {
      if (mode !== 'new') { U(pend, 'learn'); U(rev, 'review'); }
      if (mode !== 'review') U(news, 'new');
    }
    shuffle(units, o.rnd);
    const items = [];
    for (const u of units) for (const k of D) items.push({ id: u.id, k, kind: u.kind });
    spread(shuffle(items, o.rnd), o.rnd);
    return {
      items,
      stats: { learn: pend.length, review: rev.length, newLeft: news.length, newEligible: fresh.length, reviewTotal: pend.length + rev.length, newTotal: news.length, extraEligible: pool.length },
    };
  }

  // Расталкивает карточки одного слова: между ними должно быть хотя бы несколько других (если очередь достаточно длинная)
  function spread(items, rnd) {
    rnd = rnd || Math.random;
    const n = items.length;
    const gap = Math.min(3, Math.floor(n / 4));
    if (gap < 1) return items;
    const bad = (i) => { for (let d = 1; d <= gap; d++) { if (i - d >= 0 && items[i - d].id === items[i].id) return true; if (i + d < n && items[i + d].id === items[i].id) return true; } return false; };
    for (let pass = 0; pass < 50; pass++) {
      let fixed = true;
      for (let i = 0; i < n; i++) {
        if (!bad(i)) continue;
        fixed = false;
        for (let t = 0; t < 30; t++) {
          const j = Math.floor(rnd() * n);
          if (j === i) continue;
          const a = items[i]; items[i] = items[j]; items[j] = a;
          if (!bad(i) && !bad(j)) break;
          const b = items[i]; items[i] = items[j]; items[j] = b;
        }
      }
      if (fixed) break;
    }
    return items;
  }

  /*
   * Вставляет карточки слова в очередь в случайные места так, чтобы между двумя карточками одного слова стояли другие.
   * maxAhead — если задано, место ищется не дальше этого числа карточек от начала (для возврата после «не знаю»).
   */
  function insertCards(queue, cards, rnd, maxAhead) {
    rnd = rnd || Math.random;
    for (const c of shuffle(cards.slice(), rnd)) {
      const twins = [];
      queue.forEach((x, i) => { if (x.id === c.id) twins.push(i); });
      const gap = Math.min(3, Math.max(1, Math.floor(queue.length / 3)));
      const okAt = (k) => twins.every((p) => k <= p - gap || k > p + gap);
      let cand = [];
      const hi = maxAhead == null ? queue.length : Math.min(queue.length, maxAhead);
      const lo = maxAhead == null ? 0 : Math.min(2, hi);
      for (let k = lo; k <= hi; k++) if (okAt(k)) cand.push(k);
      if (!cand.length && maxAhead != null) for (let k = 0; k <= queue.length; k++) if (okAt(k)) cand.push(k);
      if (!cand.length) {
        let best = -1, bd = -1;
        for (let k = 0; k <= queue.length; k++) { const d = Math.min.apply(null, twins.map((p) => Math.abs(k - p - 0.5))); if (d > bd) { bd = d; best = k; } }
        cand = [best];
      }
      queue.splice(cand[Math.floor(rnd() * cand.length)], 0, c);
    }
    return queue;
  }

  // Ещё одно новое слово для занятия (когда прежнее оказалось знакомым). exclude — множество id слов, которые уже в очереди.
  function nextNew(words, o, exclude) {
    const pool = [];
    for (const w of words) {
      if (w.d) continue;
      if (exclude && exclude.has(w.id)) continue;
      if (isNew(cardOf(w))) pool.push(w);
    }
    if (!pool.length) return null;
    const w = pool[Math.floor((o.rnd || Math.random)() * pool.length)];
    return dirsOf(o.dirs).map((k) => ({ id: w.id, k, kind: 'new' }));
  }

  function stats(words, o) {
    const q = buildQueue(words, o);
    let total = 0, mastered = 0, startedTotal = 0;
    for (const w of words) {
      if (w.d) continue;
      total++;
      const c = cardOf(w);
      if (isMastered(c)) mastered++;
      if (c.s > 0) startedTotal++;
    }
    return Object.assign({ total, mastered, startedTotal }, q.stats);
  }

  // Прогресс по набору слов: начато — слово уже показывали; изучено — прочность 3 недели и больше
  function progress(words) {
    let total = 0, st = 0, learned = 0;
    for (const w of words) {
      if (w.d) continue;
      total++;
      const c = cardOf(w);
      if (started(c)) st++;
      if (isMastered(c)) learned++;
    }
    return { total, started: st, learned };
  }

  // Состояние слова для списка: new — не показывалось; due — пора повторить; learning — прочность меньше недели; review — закрепляется
  function wordState(w, now, o) {
    now = now == null ? Date.now() : now;
    const c = cardOf(w);
    if (!started(c)) return 'new';
    if (c.pend || dueAt(c, o) <= now) return 'due';
    if (c.s < 7) return 'learning';
    return 'review';
  }
  const wordStrength = (w) => cardOf(w).s;

  EW.srs = {
    dayNum, dayStart, blank, norm, cardOf, dirsOf, finish, failed, setStrength, isNew, started, dueAt, recallNow, isMastered,
    intervalDays, retr, maxDaysOf, retentionOf, fmtInterval, fmtDays, fmtDue, preview, introducedToday, buildQueue, insertCards,
    nextNew, extraPool, stats, progress, wordState, wordStrength,
    GAP, DEFAULT_MAX_DAYS, DEFAULT_RETENTION, MASTERED_DAYS, W, DECAY, FACTOR,
    _f: { initS, initD, nextD, shortS, recallS, forgetS, review, legacyS },
  };
})();
