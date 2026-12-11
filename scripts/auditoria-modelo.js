#!/usr/bin/env node
/**
 * Auditoría del modelo de alpha.html (modelo-ft.js + modelo-poisson.js) contra el mercado.
 *
 * Usa los CSV de football-data.co.uk (ligas principales, 3 temporadas), que traen, por partido:
 *   - resultado final
 *   - Bet365 antes del partido (B365H/D/A, B365>2.5/<2.5): lo que se puede apostar de verdad
 *   - Pinnacle antes (PSH…, P>2.5) y al cierre (PSCH…, PC>2.5): la referencia «sharp»
 *
 * Uso:
 *   mkdir fd && cd fd
 *   for c in E0 E1 E2 E3 EC SC0 SC1 SC2 SC3 D1 D2 I1 I2 SP1 SP2 F1 F2 N1 B1 P1 T1 G1; do
 *     for s in 2324 2425 2526; do curl -sL -o ${c}_$s.csv https://www.football-data.co.uk/mmz4281/$s/$c.csv; done; done
 *   node scripts/auditoria-modelo.js <carpeta con CODIGO_TEMP.csv>
 *
 * Cada partido se predice SOLO con partidos anteriores (backtestLeague de la app), igual que en Precisión.
 * Se evalúan las temporadas 2024-25 y 2025-26 (la 2023-24 queda como historial inicial).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const T = require('../modelo-poisson.js');
const F = require('../modelo-ft.js');

const DIR = process.argv[2];
if (!DIR) { console.error('Falta la carpeta con los CSV'); process.exit(1); }
const LEAGUES = { E0: 39, E1: 40, E2: 41, E3: 42, EC: 43, SC0: 179, SC1: 180, SC2: 181, SC3: 182, D1: 78, D2: 79, I1: 135, I2: 136, SP1: 140, SP2: 141, F1: 61, F2: 62, N1: 88, B1: 144, P1: 94, T1: 203, G1: 197 };
const TEST_FROM_SEASON = 2024;

/* ---------------- lectura ---------------- */
function parseCsv(text) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter(l => l.trim());
  const head = lines.shift().split(',').map(h => h.trim());
  return lines.map(l => { const v = l.split(','); const o = {}; head.forEach((h, i) => { if (h) o[h] = (v[i] || '').trim(); }); return o; });
}
const num = x => { const n = Number(x); return Number.isFinite(n) && n > 1 ? n : null; };
function fair(odds) { // probabilidades sin margen (proporcional)
  if (!odds || odds.some(x => !x)) return null;
  const inv = odds.map(x => 1 / x), s = inv.reduce((a, b) => a + b, 0);
  return s > 0.98 && s < 1.3 ? inv.map(x => x / s) : null;
}
function load() {
  const out = {};
  for (const [code, lid] of Object.entries(LEAGUES)) {
    const games = [];
    for (const s of ['2324', '2425', '2526']) {
      const f = path.join(DIR, `${code}_${s}.csv`);
      if (!fs.existsSync(f)) continue;
      const season = 2000 + Number(s.slice(0, 2));
      for (const r of parseCsv(fs.readFileSync(f, 'utf8'))) {
        const m = String(r.Date || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
        if (!m) continue;
        let y = Number(m[3]); if (y < 100) y += 2000;
        const [hh, mm] = String(r.Time || '15:00').split(':').map(Number);
        const ts = Date.UTC(y, Number(m[2]) - 1, Number(m[1]), hh || 15, mm || 0) / 1000;
        const hg = Number(r.FTHG), ag = Number(r.FTAG);
        if (!Number.isInteger(hg) || !Number.isInteger(ag) || !r.HomeTeam || !r.AwayTeam) continue;
        games.push({
          id: `${code}-${s}-${games.length}`, ts, season, h: r.HomeTeam, a: r.AwayTeam, hg, ag, leagueId: lid,
          b365: [num(r.B365H), num(r.B365D), num(r.B365A)], b365ou: [num(r['B365>2.5']), num(r['B365<2.5'])],
          max: [num(r.MaxH), num(r.MaxD), num(r.MaxA)], maxou: [num(r['Max>2.5']), num(r['Max<2.5'])],
          psOpen: fair([num(r.PSH), num(r.PSD), num(r.PSA)]), psClose: fair([num(r.PSCH), num(r.PSCD), num(r.PSCA)]),
          ouOpen: fair([num(r['P>2.5']), num(r['P<2.5'])]), ouClose: fair([num(r['PC>2.5']), num(r['PC<2.5'])]),
          b365Fair: fair([num(r.B365H), num(r.B365D), num(r.B365A)])
        });
      }
    }
    games.sort((a, b) => a.ts - b.ts);
    if (games.length > 200) out[code] = games;
  }
  return out;
}

/* ---------------- modelo (igual que computePrecision de alpha.html) ---------------- */
function runModels(games, opts) {
  const o = Object.assign({ shape: F.FT_PRIOR.shape, total: F.FT_PRIOR.total }, opts || {});
  const goals = F.backtestLeague(games, T, { priorMatches: o.shape, totalPriorMatches: o.total, halfLifeDays: 240, xgWeight: 0 });
  // Modelo de mercado: partidos anteriores con su cuota de cierre de Pinnacle (lo que hace data/fd-1x2.json).
  const mkt = new Map();
  for (const g of games) if (g.psClose) mkt.set(String(g.id), g.psClose);
  const M = F.MARKET_FIT;
  const market = F.backtestLeague(F.marketGames(games, mkt, -0.06, new Map()), T, { xgWeight: M.weight, halfLifeDays: M.halfLifeDays, priorMatches: M.priorMatches, minTeamEffective: M.minTeamEffective });
  return { goals, market };
}
const pOver25 = r => { const t = r.goals; return 1 - t[0] - t[1] - t[2]; };

/* ---------------- métricas ---------------- */
const rps = F.rps, o1x2 = F.outcome1x2;
function summary(rows, byId) {
  let n = 0, m = 0, pc = 0, po = 0, b3 = 0, ouN = 0, ouM = 0, ouC = 0, ouB = 0, gN = 0, gM = 0, gB = 0;
  for (const r of rows) {
    const g = byId.get(r.id);
    if (g.season < TEST_FROM_SEASON) continue;
    const y = o1x2(g.hg, g.ag);
    if (g.psClose && g.psOpen && g.b365Fair) { n++; m += rps(r.p1x2, y); pc += rps(g.psClose, y); po += rps(g.psOpen, y); b3 += rps(g.b365Fair, y); }
    const ov = g.hg + g.ag > 2 ? 1 : 0, pm = pOver25(r);
    if (g.ouClose) { ouN++; ouM += (pm - ov) ** 2; ouC += (g.ouClose[0] - ov) ** 2; const bt = r.baseGoals; ouB += ((1 - bt[0] - bt[1] - bt[2]) - ov) ** 2; }
    gN++; gM += F.goalsRps(r.goals, g.hg + g.ag); gB += F.goalsRps(r.baseGoals, g.hg + g.ag);
  }
  return {
    n, rpsModel: m / n, rpsPinClose: pc / n, rpsPinOpen: po / n, rpsB365: b3 / n,
    ouN, brierModel: ouM / ouN, brierPinClose: ouC / ouN, brierLeagueAvg: ouB / ouN,
    goalsSkillVsLeagueAvg: 1 - gM / gB, skill1x2VsClose: 1 - m / pc, skillOUvsClose: 1 - ouM / ouC
  };
}

// Apuestas a precio real (Bet365 antes del partido). Regla de la app: EV = p·cuota − 1 > 0 (A_EV = 0,0001).
// CLV = cuota tomada × probabilidad de cierre de Pinnacle − 1 (si es negativo, la apuesta ya perdía contra el cierre).
function aScore(ev, p) { if (!(ev > 0) || !(p > 0)) return 0; return Math.round(100 * Math.pow(Math.tanh(ev / 0.08), 0.6) * Math.pow(p, 0.7) * Math.min(1, p / 0.55)); }
function bets(rows, byId, priceKey, evMin, scoreMin) {
  const out = [];
  for (const r of rows) {
    const g = byId.get(r.id);
    if (g.season < TEST_FROM_SEASON) continue;
    const y = o1x2(g.hg, g.ag);
    const pr1 = priceKey === 'max' ? g.max : g.b365;
    if (pr1.every(Boolean) && g.psClose) for (let k = 0; k < 3; k++) {
      const ev = r.p1x2[k] * pr1[k] - 1;
      if (ev > evMin && aScore(ev, r.p1x2[k]) >= (scoreMin || 0)) out.push({ mk: '1x2', profit: k === y ? pr1[k] - 1 : -1, clv: pr1[k] * g.psClose[k] - 1, ev, price: pr1[k] });
    }
    const pou = priceKey === 'max' ? g.maxou : g.b365ou, po = pOver25(r), ov = g.hg + g.ag > 2;
    if (pou.every(Boolean) && g.ouClose) [[po, pou[0], ov, g.ouClose[0]], [1 - po, pou[1], !ov, g.ouClose[1]]].forEach(([p, pr, win, q]) => {
      const ev = p * pr - 1;
      if (ev > evMin && aScore(ev, p) >= (scoreMin || 0)) out.push({ mk: 'ou', profit: win ? pr - 1 : -1, clv: pr * q - 1, ev, price: pr });
    });
  }
  return out;
}
function betStats(bs) {
  const n = bs.length; if (!n) return { n: 0 };
  const mean = bs.reduce((a, b) => a + b.profit, 0) / n;
  const sd = Math.sqrt(bs.reduce((a, b) => a + (b.profit - mean) ** 2, 0) / Math.max(1, n - 1));
  return { n, roi: mean, ci95: [mean - 1.96 * sd / Math.sqrt(n), mean + 1.96 * sd / Math.sqrt(n)], clv: bs.reduce((a, b) => a + b.clv, 0) / n, beatClose: bs.filter(b => b.clv > 0).length / n, evPromedio: bs.reduce((a, b) => a + b.ev, 0) / n };
}

/* ---------------- ejecución ---------------- */
const data = load();
const byId = new Map();
for (const gs of Object.values(data)) for (const g of gs) byId.set(g.id, g);
console.log(`Partidos: ${byId.size} de ${Object.keys(data).length} ligas`);

const per = {}, allG = [], allM = [], selRows = { inSample: [], honest: [] };
const persist = { res: [0, 0, 0], ou: [0, 0, 0], goals: [0, 0, 0] }; // [pasaron en 24-25, siguieron en 25-26, ligas]
for (const [code, games] of Object.entries(data)) {
  const t0 = Date.now();
  const v = runModels(games);
  // Variantes como computePrecision: (goles | mercado) × (rho 0 | rho ajustado con TODAS las filas).
  const variants = [];
  for (const [name, rows] of Object.entries(v)) {
    if (rows.length < 20) continue;
    const rho = F.fitRho(rows).rho;
    for (const r of [0, rho]) variants.push({ name, rho: r, pr: F.withProbs(rows, r) });
  }
  // a) Como la app: elige la variante con el error de TODAS las filas (incluye las que después evalúa).
  const errOf = (pr, f) => F.backtestError(pr.filter(f));
  const inS = variants.reduce((b, x) => { const e = errOf(x.pr, () => true); return !b || e < b.e ? { x, e } : b; }, null).x;
  // b) Honesto: elige con la temporada 24-25 (rho también) y se evalúa solo en 25-26.
  const s24 = r => byId.get(r.id).season === 2024, s25 = r => byId.get(r.id).season === 2025;
  const hon = variants.reduce((b, x) => { const e = errOf(x.pr, s24); return !b || e < b.e ? { x, e } : b; }, null).x;
  const inS25 = inS.pr.filter(s25), hon25 = hon.pr.filter(s25);
  selRows.inSample.push(...inS25); selRows.honest.push(...hon25);

  const sg = F.withProbs(v.goals, F.fitRho(v.goals).rho), sm = F.withProbs(v.market, F.fitRho(v.market).rho);
  allG.push(...sg); allM.push(...sm);
  per[code] = { goals: summary(sg, byId), market: summary(sm, byId), elegida: inS.name + (inS.rho ? ' rho' : '') };

  // ¿El ✓ de una temporada se repite en la siguiente? (mismo criterio de la app: skill > 0 con n ≥ 30)
  const sk = (rows, season) => summary(rows.filter(r => byId.get(r.id).season === season), byId);
  const a = sk(inS.pr, 2024), b = sk(inS.pr, 2025);
  persist.res[2]++;
  if (a.n >= 30 && a.skill1x2VsClose > 0) { persist.res[0]++; if (b.skill1x2VsClose > 0) persist.res[1]++; }
  if (a.ouN >= 30 && a.skillOUvsClose > 0) { persist.ou[0]++; if (b.skillOUvsClose > 0) persist.ou[1]++; }
  if (a.goalsSkillVsLeagueAvg > 0) { persist.goals[0]++; if (b.skillOUvsClose > 0) persist.goals[1]++; }
  process.stderr.write(`${code} ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);
}

const fmt = x => typeof x === 'number' ? +x.toFixed(4) : x;
const clean = o => JSON.parse(JSON.stringify(o, (k, v) => typeof v === 'number' ? fmt(v) : v));
const result = {
  total: { goles: summary(allG, byId), mercado: summary(allM, byId) },
  porLiga: per,
  seleccionDeVariante: { comoLaApp_2526: summary(selRows.inSample, byId), honesta_2526: summary(selRows.honest, byId) },
  persistenciaDelTilde: {
    '1x2 vs cierre Pinnacle': { pasaron2425: persist.res[0], siguieron2526: persist.res[1], ligas: persist.res[2] },
    'Más/Menos 2,5 vs cierre Pinnacle': { pasaron2425: persist.ou[0], siguieron2526: persist.ou[1] },
    'Goles vs promedio de liga (el ✓ de la app) → ¿gana al cierre en 25-26?': { pasaron2425: persist.goals[0], ganaronAlMercado2526: persist.goals[1] }
  },
  apuestas: {}
};
for (const [name, rows] of [['goles', allG], ['mercado', allM]]) {
  const r = {};
  for (const [lab, pk, ev, sc] of [['Bet365, EV>0 (regla de la app)', 'b365', 0.0001, 0], ['Bet365, EV>0 y Score≥60 (lectura sellada)', 'b365', 0.0001, 60], ['Bet365, EV>5%', 'b365', 0.05, 0], ['Bet365, EV>10%', 'b365', 0.10, 0], ['Mejor cuota del mercado (Max), EV>0', 'max', 0.0001, 0]]) {
    const bs = bets(rows, byId, pk, ev, sc);
    r[lab] = { todo: betStats(bs), '1x2': betStats(bs.filter(b => b.mk === '1x2')), 'más/menos 2,5': betStats(bs.filter(b => b.mk === 'ou')) };
  }
  result.apuestas[name] = r;
}
// Referencia: apostar TODO a Bet365 sin modelo (lo que cuesta el margen).
{
  const bs = [];
  for (const g of byId.values()) if (g.season >= TEST_FROM_SEASON && g.b365.every(Boolean) && g.psClose) { const y = o1x2(g.hg, g.ag); for (let k = 0; k < 3; k++) bs.push({ profit: k === y ? g.b365[k] - 1 : -1, clv: g.b365[k] * g.psClose[k] - 1, ev: 0 }); }
  result.apuestas.referencia = { 'Todo el 1X2 en Bet365 (sin modelo)': betStats(bs) };
}
const outFile = path.join(DIR, 'auditoria-resultado.json');
fs.writeFileSync(outFile, JSON.stringify(clean(result), null, 1));
console.log(JSON.stringify(clean({ total: result.total, seleccionDeVariante: result.seleccionDeVariante, persistenciaDelTilde: result.persistenciaDelTilde, apuestas: result.apuestas }), null, 1));
console.log('Detalle por liga en', outFile);
