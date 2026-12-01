/*
 * Modelo de player props NBA: errores de cuota y de línea.
 *
 * Idea:
 *  1. Para cada jugador+mercado se juntan los pares Más/Menos de todas las casas
 *     y se les quita el margen (devig) -> probabilidad justa de "Más de X" por casa.
 *  2. Por cada línea se toma la mediana entre casas, y se fuerza que la probabilidad
 *     baje cuando la línea sube (regresión isotónica). Eso arma la "escalera" justa.
 *  3. Con la escalera se calcula la probabilidad justa de CUALQUIER línea
 *     (interpolando en escala logit), así se puede evaluar una línea que solo
 *     ofrece una casa (error de línea) o un precio mal puesto (error de cuota).
 *
 * Funciones puras: sin red ni DOM, para poder testearlas y usarlas en el navegador.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ModeloPropsNBA = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DFS_BOOKS = new Set(['underdog', 'parlayplay', 'prizepicks', 'pick6', 'sleeper', 'dabble', 'betr', 'dst_propbuilder']);

  const DEFAULTS = {
    minEv: 0.04,            // valor mínimo para marcar un pick (4%)
    minFair: 0.15,          // descartar probabilidades extremas
    maxFair: 0.85,
    maxOdds: 6,             // cuota decimal máxima
    minBooksMain: 4,        // casas mínimas en la línea principal
    minExchangeLiquidity: 20,
    maxAgeMinutes: 30,      // precio más viejo que esto se descarta
    maxLineDistance: 2,     // cuánto se puede alejar una línea de las que tienen consenso
    minBooksPoint: 2,       // casas mínimas para que una línea entre en la escalera
    altMinFair: 0.25,       // en líneas alternativas solo probabilidades "del medio",
    altMaxFair: 0.75        // donde la escalera es confiable
  };

  function americanToDecimal(a) {
    if (typeof a !== 'number' || !isFinite(a) || a === 0) return null;
    return a > 0 ? 1 + a / 100 : 1 + 100 / Math.abs(a);
  }

  function median(xs) {
    const s = xs.slice().sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  const logit = p => Math.log(p / (1 - p));
  const expit = x => 1 / (1 + Math.exp(-x));
  const clampP = p => Math.min(0.995, Math.max(0.005, p));

  /** Quita el margen de un par Más/Menos (método multiplicativo). Devuelve P(Más). */
  function devig(overDec, underDec) {
    const po = 1 / overDec, pu = 1 / underDec;
    const sum = po + pu;
    if (!(sum > 1.0 && sum < 1.15)) return null; // par incoherente o sin margen
    return po / sum;
  }

  /**
   * Regresión isotónica decreciente ponderada (pool adjacent violators).
   * points: [{line, p, w}] ordenados por línea ascendente.
   */
  function isotonicDecreasing(points) {
    const blocks = points.map(pt => ({ lines: [pt.line], p: pt.p, w: pt.w }));
    let i = 0;
    while (i < blocks.length - 1) {
      if (blocks[i].p < blocks[i + 1].p) {
        const a = blocks[i], b = blocks[i + 1];
        const w = a.w + b.w;
        blocks.splice(i, 2, { lines: a.lines.concat(b.lines), p: (a.p * a.w + b.p * b.w) / w, w });
        if (i > 0) i--;
      } else i++;
    }
    const out = [];
    for (const b of blocks) for (const line of b.lines) {
      const orig = points.find(pt => pt.line === line);
      out.push({ line, p: b.p, w: orig.w, books: orig.books });
    }
    return out;
  }

  /**
   * Normaliza las salidas de PropLine a filas planas.
   * event: respuesta de /sports/{sport}/events/{id}/odds
   */
  function flattenPropLine(event, opts) {
    const o = Object.assign({}, DEFAULTS, opts);
    const now = o.now ? new Date(o.now) : new Date();
    const rows = [];
    for (const b of event.bookmakers || []) {
      if (DFS_BOOKS.has(b.key)) continue;
      for (const m of b.markets || []) {
        if (m.period || m.suspended_at) continue;
        for (const oc of m.outcomes || []) {
          if (oc.dfs_odds_type || (oc.payout_multiplier != null && oc.payout_multiplier !== 1)) continue;
          let side = oc.name, line = oc.point;
          // Escalones tipo "20+ Points" = Más de 19.5
          const mm = typeof side === 'string' && side.match(/^(\d+)\+/);
          if (line == null && mm) { line = Number(mm[1]) - 0.5; side = 'Over'; }
          if ((side !== 'Over' && side !== 'Under') || line == null) continue;
          const dec = americanToDecimal(oc.price);
          if (!dec) continue;
          if (oc.liquidity != null && oc.liquidity < o.minExchangeLiquidity) continue;
          const seen = oc.last_seen_at || b.last_update;
          if (seen && (now - new Date(seen)) / 60000 > o.maxAgeMinutes) continue;
          rows.push({
            eventId: String(event.id),
            game: `${event.away_team} @ ${event.home_team}`,
            start: event.commence_time,
            player: oc.description,
            playerKey: oc.player_id || oc.description,
            team: oc.player_team || null,
            market: m.key,
            line, side, book: b.key, odds: dec,
            milestone: m.line_type === 'milestone' || !!mm
          });
        }
      }
    }
    return rows;
  }

  /** Arma la escalera justa por jugador+mercado. */
  function buildLadders(rows, opts) {
    const o = Object.assign({}, DEFAULTS, opts);
    const pairs = new Map(); // player|market|line|book -> {Over, Under}
    for (const r of rows) {
      if (r.milestone) continue; // sin el otro lado no se puede quitar el margen
      const k = `${r.playerKey}|${r.market}|${r.line}|${r.book}`;
      const e = pairs.get(k) || {};
      e[r.side] = r.odds;
      pairs.set(k, e);
    }
    const perLine = new Map(); // player|market -> Map(line -> [p])
    for (const [k, s] of pairs) {
      if (!s.Over || !s.Under) continue;
      const p = devig(s.Over, s.Under);
      if (p == null) continue;
      const [pk, mk, line] = k.split('|');
      const key = `${pk}|${mk}`;
      if (!perLine.has(key)) perLine.set(key, new Map());
      const lm = perLine.get(key);
      if (!lm.has(line)) lm.set(line, []);
      lm.get(line).push(p);
    }
    const ladders = new Map();
    for (const [key, lm] of perLine) {
      const pts = [...lm.entries()]
        .map(([line, ps]) => ({ line: Number(line), p: median(ps), w: ps.length, books: ps.length }))
        .sort((a, b) => a.line - b.line);
      const strong = pts.filter(p => p.books >= o.minBooksPoint);
      if (strong.length) pts.splice(0, pts.length, ...strong);
      const fitted = isotonicDecreasing(pts);
      // línea principal: la que más casas ofrecen; si empatan, la más cercana a 50/50
      const main = pts.reduce((a, b) =>
        (b.books > a.books || (b.books === a.books && Math.abs(b.p - 0.5) < Math.abs(a.p - 0.5)) ? b : a));
      ladders.set(key, { points: fitted, mainLine: main.line, mainBooks: main.books });
    }
    return ladders;
  }

  /** Probabilidad justa de "Más de line" según la escalera (interpolación logit). */
  function fairOver(ladder, line, maxDist) {
    const pts = ladder.points;
    if (!pts.length) return null;
    const exact = pts.find(p => p.line === line);
    if (exact) return clampP(exact.p);
    const lo = [...pts].reverse().find(p => p.line < line);
    const hi = pts.find(p => p.line > line);
    if (lo && hi) {
      const t = (line - lo.line) / (hi.line - lo.line);
      return expit(logit(clampP(lo.p)) + t * (logit(clampP(hi.p)) - logit(clampP(lo.p))));
    }
    // extrapolación: solo cerca y con al menos dos puntos para la pendiente
    const d = maxDist == null ? DEFAULTS.maxLineDistance : maxDist;
    if (pts.length < 2) return null;
    if (!hi && line - lo.line <= d) {
      const a = pts[pts.length - 2], b = pts[pts.length - 1];
      const slope = (logit(clampP(b.p)) - logit(clampP(a.p))) / (b.line - a.line);
      return expit(logit(clampP(b.p)) + slope * (line - b.line));
    }
    if (!lo && hi.line - line <= d) {
      const a = pts[0], b = pts[1];
      const slope = (logit(clampP(b.p)) - logit(clampP(a.p))) / (b.line - a.line);
      return expit(logit(clampP(a.p)) - slope * (a.line - line));
    }
    return null;
  }

  /**
   * Busca valor: para cada oferta (casa, línea, lado) compara con la escalera justa.
   * Devuelve el mejor precio por jugador/mercado/línea/lado con EV >= minEv.
   */
  function findValue(rows, opts) {
    const o = Object.assign({}, DEFAULTS, opts);
    const ladders = buildLadders(rows, o);
    const best = new Map();
    const allOffers = new Map(); // para confirmar con otras casas
    for (const r of rows) {
      const lad = ladders.get(`${r.playerKey}|${r.market}`);
      if (!lad || lad.mainBooks < o.minBooksMain) continue;
      const pOver = fairOver(lad, r.line, o.maxLineDistance);
      if (pOver == null) continue;
      const fair = r.side === 'Over' ? pOver : 1 - pOver;
      const ev = fair * r.odds - 1;
      const k = `${r.playerKey}|${r.market}|${r.line}|${r.side}`;
      if (!allOffers.has(k)) allOffers.set(k, []);
      allOffers.get(k).push({ book: r.book, odds: r.odds, ev });
      if (ev < o.minEv || fair < o.minFair || fair > o.maxFair || r.odds > o.maxOdds) continue;
      if (r.line !== lad.mainLine && (fair < o.altMinFair || fair > o.altMaxFair)) continue;
      const prev = best.get(k);
      if (!prev || ev > prev.ev) {
        best.set(k, Object.assign({}, r, {
          fair, fairOdds: 1 / fair, ev,
          mainLine: lad.mainLine, mainBooks: lad.mainBooks,
          type: r.line === lad.mainLine ? 'cuota' : 'línea'
        }));
      }
    }
    const picks = [...best.values()].map(p => {
      const others = allOffers.get(`${p.playerKey}|${p.market}|${p.line}|${p.side}`)
        .filter(x => x.book !== p.book).sort((a, b) => b.odds - a.odds);
      const second = others[0] || null;
      // "sola": ninguna otra casa paga al menos la cuota justa -> posible error de carga
      return Object.assign(p, {
        secondBook: second ? second.book : null,
        secondOdds: second ? second.odds : null,
        confirmed: !!second && second.ev >= 0,
        booksAtLine: others.length + 1
      });
    });
    return picks.sort((a, b) => b.ev - a.ev);
  }

  /** Extrae el valor de la estadística de un renglón de box score (API-Sports NBA). */
  const STAT_FN = {
    player_points: s => s.points,
    player_rebounds: s => s.totReb,
    player_assists: s => s.assists,
    player_threes: s => s.tpm,
    player_steals: s => s.steals,
    player_blocks: s => s.blocks,
    player_turnovers: s => s.turnovers,
    player_points_rebounds_assists: s => s.points + s.totReb + s.assists,
    player_points_rebounds: s => s.points + s.totReb,
    player_points_assists: s => s.points + s.assists,
    player_rebounds_assists: s => s.totReb + s.assists
  };

  /** Valor de la estadística de un partido: formato PropLine (g.stats) o API-Sports. */
  function statValue(g, market) {
    if (g && g.stats) {
      const v = g.stats[market.replace(/^player_/, '')];
      return v == null ? null : Number(v);
    }
    const fn = STAT_FN[market];
    return fn ? fn(g) : null;
  }

  function minutesPlayed(min) {
    if (min == null || min === '') return 0;
    const [m, s] = String(min).split(':');
    return Number(m) + (Number(s) || 0) / 60;
  }

  /**
   * Cuántas veces se cumplió la apuesta en los últimos N partidos jugados.
   * games: renglones de box score del jugador, ordenados del más viejo al más nuevo.
   */
  function hitRate(games, market, line, side, n) {
    const played = games
      .filter(g => (g.stats ? Number(g.stats.minutes) : minutesPlayed(g.min)) > 0)
      .filter(g => statValue(g, market) != null)
      .slice(-(n || 10));
    if (!played.length) return null;
    const vals = played.map(g => statValue(g, market));
    const hits = vals.filter(v => (side === 'Over' ? v > line : v < line)).length;
    return { hits, games: played.length, values: vals, avg: vals.reduce((a, b) => a + b, 0) / vals.length };
  }

  /* ---------------- Prueba sin plata (registro de picks) ---------------- */

  const entryId = p => `${p.eventId}|${p.playerKey}|${p.market}|${p.line}|${p.side}`;

  /** Agrega al registro los picks nuevos (A y B). No pisa los que ya estaban. */
  function logPicks(log, picks, now) {
    const t = (now ? new Date(now) : new Date()).toISOString();
    const have = new Set(log.entries.map(e => e.id));
    for (const p of picks) {
      if (p.grade !== 'A' && p.grade !== 'B') continue;
      const id = entryId(p);
      if (have.has(id)) continue;
      have.add(id);
      log.entries.push({
        id, loggedAt: t, eventId: p.eventId, game: p.game, start: p.start,
        player: p.player, playerKey: p.playerKey, market: p.market, line: p.line, side: p.side,
        book: p.book, odds: p.odds, fairOdds: p.fairOdds, ev: p.ev, grade: p.grade, type: p.type,
        close: null, clv: null, result: null
      });
    }
    return log;
  }

  /**
   * Mientras el partido no empezó, guarda la última cuota justa ("cierre").
   * CLV = cuota tomada / cuota justa de cierre - 1  (positivo = le ganaste al mercado).
   */
  function updateClosing(log, rows, now, opts) {
    const n = now ? new Date(now) : new Date();
    const ladders = buildLadders(rows, opts);
    for (const e of log.entries) {
      if (new Date(e.start) <= n) continue;
      if (new Date(e.loggedAt) >= n) continue; // recién registrado: el cierre se mide en corridas posteriores
      const lad = ladders.get(`${e.playerKey}|${e.market}`);
      if (!lad) continue;
      const pOver = fairOver(lad, e.line, (opts && opts.maxLineDistance) || DEFAULTS.maxLineDistance);
      if (pOver == null) continue;
      const fair = e.side === 'Over' ? pOver : 1 - pOver;
      const same = rows.find(r => r.playerKey === e.playerKey && r.market === e.market &&
        r.line === e.line && r.side === e.side && r.book === e.book);
      e.close = { at: n.toISOString(), fairOdds: 1 / fair, bookOdds: same ? same.odds : null };
      e.clv = e.odds / e.close.fairOdds - 1;
    }
    return log;
  }

  /** Liquida un pick con el historial del jugador (formato PropLine). */
  function settleEntry(e, games) {
    const start = new Date(e.start);
    const g = games.find(x => String(x.event_id) === String(e.eventId)) ||
      games.find(x => Math.abs(new Date(x.commence_time) - start) < 12 * 3600e3);
    if (!g || g.status !== 'final') return null;
    const mins = g.stats ? Number(g.stats.minutes) : 0;
    if (!(mins > 0)) return { value: null, outcome: 'void', profit: 0 }; // no jugó: las casas anulan
    const v = statValue(g, e.market);
    if (v == null) return null;
    const win = e.side === 'Over' ? v > e.line : v < e.line;
    const push = v === e.line;
    return { value: v, outcome: push ? 'push' : (win ? 'win' : 'loss'), profit: push ? 0 : (win ? e.odds - 1 : -1) };
  }

  /** Resumen por nivel: apuestas, ganadas, ganancia (en unidades), ROI y CLV promedio. */
  function summarize(log) {
    const out = {};
    for (const e of log.entries) {
      const s = out[e.grade] || (out[e.grade] = { picks: 0, settled: 0, wins: 0, losses: 0, profit: 0, clvSum: 0, clvN: 0, beatClose: 0 });
      s.picks++;
      if (e.clv != null) { s.clvSum += e.clv; s.clvN++; if (e.clv > 0) s.beatClose++; }
      if (e.result && (e.result.outcome === 'win' || e.result.outcome === 'loss')) {
        s.settled++; s.profit += e.result.profit;
        if (e.result.outcome === 'win') s.wins++; else s.losses++;
      }
    }
    for (const s of Object.values(out)) {
      s.roi = s.settled ? s.profit / s.settled : null;
      s.avgClv = s.clvN ? s.clvSum / s.clvN : null;
    }
    return out;
  }

  return { DEFAULTS, americanToDecimal, devig, median, isotonicDecreasing, flattenPropLine, buildLadders, fairOver, findValue, hitRate, statValue, minutesPlayed, STAT_FN, entryId, logPicks, updateClosing, settleEntry, summarize };
});
