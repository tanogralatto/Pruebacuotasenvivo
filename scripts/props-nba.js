#!/usr/bin/env node
/*
 * Corre el modelo de player props NBA con datos reales y lleva la prueba sin plata.
 *
 *   node scripts/props-nba.js [--hours 30] [--min-ev 0.04]
 *
 * Escribe:
 *   data/props-nba.json      picks del momento (lo lee props-nba.html)
 *   data/props-nba-log.json  registro de la prueba sin plata (picks, cierre, resultado)
 *
 * Fuente: PropLine (cuotas de 20+ casas + historial de jugadores).
 * Clave: variable PROPLINE_KEY (secreto de GitHub en Actions). En el entorno de Claude
 * la inyecta el proxy (correr con NODE_USE_ENV_PROXY=1). La clave NUNCA va en el repo.
 */
const fs = require('node:fs');
const path = require('node:path');
const M = require('../modelo-props-nba.js');

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, arr) => {
  if (a.startsWith('--')) acc.push([a.slice(2), arr[i + 1]]);
  return acc;
}, []));
const HOURS = Number(args.hours || 30);
const MIN_EV = Number(args['min-ev'] || M.DEFAULTS.minEv);
const DATA = path.join(__dirname, '..', 'data');
const OUT = args.out || path.join(DATA, 'props-nba.json');
const LOG = args.log || path.join(DATA, 'props-nba-log.json');
const MARKETS = ['player_points', 'player_rebounds', 'player_assists', 'player_threes', 'player_points_rebounds_assists'];
const RESERVE = 100; // consultas diarias que siempre se dejan libres

const PL = 'https://api.prop-line.com/v1';
const PL_KEY = process.env.PROPLINE_KEY || 'proxy-injected';
let remaining = Infinity;

async function pl(p) {
  if (remaining < RESERVE) throw new Error('reserva de consultas diarias alcanzada');
  const r = await fetch(PL + p, { headers: { 'X-API-Key': PL_KEY } });
  const rem = Number(r.headers.get('X-Daily-Remaining'));
  if (Number.isFinite(rem)) remaining = rem;
  if (!r.ok) throw new Error(`${r.status} ${p}`);
  return r.json();
}

const readJson = (f, def) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return def; } };
const cleanName = s => String(s).replace(/\s*\(.*?\)\s*/g, ' ').trim();

async function playerGames(cache, key) {
  if (!cache.has(key)) {
    try {
      const log = await pl(`/sports/basketball_nba/players/${encodeURIComponent(key)}/games?limit=15`);
      cache.set(key, (log.games || []).sort((a, b) => new Date(a.commence_time) - new Date(b.commence_time)));
    } catch (err) { cache.set(key, null); console.error(`  sin historial ${key}: ${err.message}`); }
  }
  return cache.get(key);
}

async function main() {
  const now = new Date();
  const log = readJson(LOG, { entries: [] });

  // 1. Partidos que todavía no empezaron
  const events = (await pl('/sports/basketball_nba/events')).filter(e => {
    const t = new Date(e.commence_time);
    return !e.live && t > now && t - now < HOURS * 3600e3;
  });
  console.error(`Partidos sin empezar en las próximas ${HOURS}h: ${events.length}`);

  // 2. Cuotas de todas las casas
  let rows = [];
  for (const e of events) {
    try {
      const odds = await pl(`/sports/basketball_nba/events/${e.id}/odds?markets=${MARKETS.join(',')}`);
      rows = rows.concat(M.flattenPropLine(odds, { now }));
    } catch (err) { console.error(`  sin cuotas ${e.away_team} @ ${e.home_team}: ${err.message}`); }
  }
  const picks = M.findValue(rows, { now, minEv: MIN_EV });
  console.error(`Precios analizados: ${rows.length} | picks con valor: ${picks.length}`);

  // 3. Historial de cada jugador y nivel del pick
  const cache = new Map();
  for (const p of picks) {
    const games = await playerGames(cache, p.playerKey);
    const finals = games ? games.filter(g => g.status === 'final') : null;
    p.player = cleanName(p.player);
    p.last10 = finals ? M.hitRate(finals, p.market, p.line, p.side, 10) : null;
    // El historial respalda si se cumplió al menos casi tanto como dice la prob. justa
    p.historyAgrees = !!p.last10 && p.last10.games >= 5 && p.last10.hits / p.last10.games >= p.fair - 0.1;
    // A = confirmada por otra casa + historial a favor; B = una de las dos; C = ninguna
    p.grade = p.confirmed && p.historyAgrees ? 'A' : (p.confirmed || p.historyAgrees ? 'B' : 'C');
  }
  picks.sort((a, b) => a.grade.localeCompare(b.grade) || b.ev - a.ev);

  // 4. Prueba sin plata: registrar, actualizar cierre y liquidar
  M.logPicks(log, picks, now);
  M.updateClosing(log, rows, now);
  for (const e of log.entries) {
    if (e.result || new Date(e.start) > new Date(now - 3 * 3600e3)) continue; // esperar ~3h desde el inicio
    const games = await playerGames(cache, e.playerKey);
    if (games) e.result = M.settleEntry(e, games);
  }
  log.updatedAt = now.toISOString();
  log.summary = M.summarize(log);

  // 5. Guardar
  const out = {
    generatedAt: now.toISOString(), source: 'PropLine', minEv: MIN_EV,
    games: events.map(e => ({ id: String(e.id), game: `${e.away_team} @ ${e.home_team}`, start: e.commence_time })),
    prices: rows.length, picks: picks.filter(p => p.grade !== 'C')
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
  fs.writeFileSync(LOG, JSON.stringify(log, null, 1));

  const MK = { player_points: 'Pts', player_rebounds: 'Reb', player_assists: 'Ast', player_threes: 'Triples', player_points_rebounds_assists: 'PRA' };
  for (const p of out.picks) {
    const hr = p.last10 ? `${p.last10.hits}/${p.last10.games}` : '—';
    console.log([
      p.grade, `${(p.ev * 100).toFixed(1)}%`.padStart(6), p.type.padEnd(5), p.game.padEnd(40),
      `${p.player} ${p.side === 'Over' ? 'Más' : 'Menos'} ${p.line} ${MK[p.market]}`.padEnd(44),
      `${p.odds.toFixed(2)} ${p.book}`.padEnd(22), `justa ${p.fairOdds.toFixed(2)}`,
      p.confirmed ? 'confirmada' : 'SOLA', `últ.10: ${hr}`
    ].join(' | '));
  }
  console.error(`\nRegistro: ${log.entries.length} picks | resumen ${JSON.stringify(log.summary)}`);
  console.error(`Consultas restantes hoy: ${remaining}`);
}

main().catch(e => { console.error(e); process.exit(1); });
