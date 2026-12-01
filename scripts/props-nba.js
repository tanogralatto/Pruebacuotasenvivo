#!/usr/bin/env node
/*
 * Corre el modelo de player props NBA con datos reales.
 *
 *   node scripts/props-nba.js [--hours 30] [--min-ev 0.04] [--out data/props-nba.json]
 *
 * Fuentes:
 *   - PropLine (cuotas de 20+ casas)      clave: PROPLINE_KEY   (header X-API-Key)
 *   - Historial de jugadores: PropLine /players/{id}/games (gratis)
 * En el entorno de Claude las claves las inyecta el proxy; acá se manda un marcador.
 * Las claves NUNCA van en el repo.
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
const OUT = args.out || path.join(__dirname, '..', 'data', 'props-nba.json');
const MARKETS = ['player_points', 'player_rebounds', 'player_assists', 'player_threes', 'player_points_rebounds_assists'];

const PL = 'https://api.prop-line.com/v1';
const PL_KEY = process.env.PROPLINE_KEY || 'proxy-injected';

async function getJson(url, headers) {
  const r = await fetch(url, { headers });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}
const pl = p => getJson(PL + p, { 'X-API-Key': PL_KEY });


async function main() {
  const now = new Date();
  const events = (await pl('/sports/basketball_nba/events')).filter(e => {
    const t = new Date(e.commence_time);
    return !e.live && t > now && t - now < HOURS * 3600e3;
  });
  console.error(`Partidos sin empezar en las próximas ${HOURS}h: ${events.length}`);

  let rows = [];
  for (const e of events) {
    try {
      const odds = await pl(`/sports/basketball_nba/events/${e.id}/odds?markets=${MARKETS.join(',')}`);
      rows = rows.concat(M.flattenPropLine(odds, { now }));
    } catch (err) { console.error(`  sin cuotas ${e.away_team} @ ${e.home_team}: ${err.message}`); }
  }
  const picks = M.findValue(rows, { now, minEv: MIN_EV });
  console.error(`Precios analizados: ${rows.length} | picks con valor: ${picks.length}`);

  // Historial: últimos partidos de cada jugador (PropLine, gratis, 1 consulta por jugador)
  const logs = new Map();
  for (const p of picks) {
    if (!logs.has(p.playerKey)) {
      try {
        const log = await pl(`/sports/basketball_nba/players/${encodeURIComponent(p.playerKey)}/games?limit=15`);
        const games = (log.games || []).filter(g => g.status === 'final')
          .sort((a, b) => new Date(a.commence_time) - new Date(b.commence_time));
        logs.set(p.playerKey, games);
      } catch (err) { logs.set(p.playerKey, null); console.error(`  sin historial ${p.player}: ${err.message}`); }
    }
    const games = logs.get(p.playerKey);
    p.player = p.player.replace(/\s*\(.*?\)\s*/g, ' ').trim();
    p.last10 = games ? M.hitRate(games, p.market, p.line, p.side, 10) : null;
    // El historial respalda si se cumplió al menos casi tanto como dice la prob. justa
    p.historyAgrees = !!p.last10 && p.last10.games >= 5 && p.last10.hits / p.last10.games >= p.fair - 0.1;
    // Nivel: A = confirmada por otra casa + historial a favor; B = una de las dos; C = ninguna
    p.grade = p.confirmed && p.historyAgrees ? 'A' : (p.confirmed || p.historyAgrees ? 'B' : 'C');
  }
  picks.sort((a, b) => a.grade.localeCompare(b.grade) || b.ev - a.ev);

  const out = { generatedAt: now.toISOString(), source: 'PropLine', minEv: MIN_EV, games: events.length, prices: rows.length, picks };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));

  const MK = { player_points: 'Pts', player_rebounds: 'Reb', player_assists: 'Ast', player_threes: 'Triples', player_points_rebounds_assists: 'PRA' };
  for (const p of picks) {
    const hr = p.last10 ? `${p.last10.hits}/${p.last10.games}` : '—';
    console.log([
      p.grade, `${(p.ev * 100).toFixed(1)}%`.padStart(6), p.type.padEnd(5), p.game.padEnd(40),
      `${p.player} ${p.side === 'Over' ? 'Más' : 'Menos'} ${p.line} ${MK[p.market]}`.padEnd(44),
      `${p.odds.toFixed(2)} ${p.book}`.padEnd(22), `justa ${p.fairOdds.toFixed(2)}`,
      p.confirmed ? 'confirmada' : 'SOLA', `últ.10: ${hr}`
    ].join(' | '));
  }
  console.error(`\nGuardado en ${OUT}`);
}

main().catch(e => { console.error(e); process.exit(1); });
