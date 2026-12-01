const assert = require('node:assert/strict');
const M = require('../modelo-props-nba.js');

// Conversión americana -> decimal
assert.equal(M.americanToDecimal(165), 2.65);
assert.equal(Math.round(M.americanToDecimal(-121) * 100) / 100, 1.83);

// Devig: -110/-110 -> 50%
assert.equal(Math.round(M.devig(1.909, 1.909) * 1000) / 1000, 0.5);
assert.equal(M.devig(2.1, 2.1), null); // sin margen -> se descarta

// Isotónica: fuerza que P(Más) baje cuando sube la línea
const iso = M.isotonicDecreasing([
  { line: 6.5, p: 0.7, w: 1 }, { line: 7.5, p: 0.5, w: 1 }, { line: 8.5, p: 0.55, w: 1 }
]);
assert.ok(iso[1].p >= iso[2].p);

// Escenario: 5 casas con Poeltl Más/Menos 8.5 a -110/-110 y 7.5 a -150/+125.
// Una casa (softbook) paga Menos de 7.5 a +165 -> error de cuota.
const now = '2026-12-01T00:00:00Z';
function ev(books) {
  return {
    id: 1, away_team: 'Denver Nuggets', home_team: 'Toronto Raptors', commence_time: '2026-12-01T01:00:00Z',
    bookmakers: books.map(([key, outcomes]) => ({
      key, last_update: now,
      markets: [{ key: 'player_rebounds', line_type: 'main', outcomes: outcomes.map(([name, point, price]) => ({
        name, point, price, description: 'Jakob Poeltl', player_id: 'nba:1', last_seen_at: now
      })) }]
    }))
  };
}
const base = [['Over', 8.5, -110], ['Under', 8.5, -110], ['Over', 7.5, -150], ['Under', 7.5, 125]];
const event = ev([
  ['a', base], ['b', base], ['c', base], ['d', base], ['e', base],
  ['softbook', [['Under', 7.5, 165]]],
  ['otherline', [['Under', 9.5, -105]]] // error de línea: Menos de 9.5 casi a la par
]);
const rows = M.flattenPropLine(event, { now });
const picks = M.findValue(rows, { now });

const cuota = picks.find(p => p.book === 'softbook');
assert.ok(cuota, 'detecta el error de cuota');
assert.equal(cuota.side, 'Under');
assert.equal(cuota.line, 7.5);
assert.equal(cuota.type, 'línea'); // 7.5 no es la principal: empatan en casas y 8.5 está más cerca de 50/50
assert.ok(cuota.ev > 0.1);

const linea = picks.find(p => p.book === 'otherline');
assert.ok(linea, 'detecta el error de línea (9.5 extrapolado desde la escalera)');
assert.equal(linea.confirmed, false); // ninguna otra casa la ofrece

// Precio viejo se descarta
const old = M.flattenPropLine(ev([['x', [['Over', 8.5, -110]]]]), { now: '2026-12-01T02:00:00Z' });
assert.equal(old.length, 0);

// Hit rate con box scores
const games = [
  { min: '30', totReb: 6 }, { min: '0', totReb: 0 }, { min: '28:30', totReb: 9 }, { min: '31', totReb: 7 }
];
const hr = M.hitRate(games, 'player_rebounds', 7.5, 'Under', 10);
assert.deepEqual([hr.hits, hr.games], [2, 3]);

console.log('OK: devig, escalera isotónica, errores de cuota y de línea, precios viejos, hit rate.');

// Formato PropLine (g.stats), ordenado viejo -> nuevo
const plGames = [{ stats: { minutes: 30, rebounds: 9 } }, { stats: { minutes: 0, rebounds: 0 } }, { stats: { minutes: 25, rebounds: 5 } }];
const hr2 = M.hitRate(plGames, 'player_rebounds', 7.5, 'Over', 10);
assert.deepEqual([hr2.hits, hr2.games], [1, 2]);
console.log('OK: hit rate con historial de PropLine.');

// Registro de la prueba sin plata
const log = { entries: [] };
const pick = Object.assign({}, cuota, { grade: 'A' });
M.logPicks(log, [pick, Object.assign({}, pick), Object.assign({}, linea, { grade: 'C' })], now);
assert.equal(log.entries.length, 1, 'no duplica y no guarda nivel C');

// Cierre: el mercado se movió hacia nuestro lado (Menos 7.5 ahora vale más) -> CLV positivo
const moved = ev([
  ['a', [['Over', 7.5, -110], ['Under', 7.5, -110], ['Over', 8.5, 120], ['Under', 8.5, -145]]],
  ['b', [['Over', 7.5, -110], ['Under', 7.5, -110], ['Over', 8.5, 120], ['Under', 8.5, -145]]],
  ['c', [['Over', 7.5, -110], ['Under', 7.5, -110]]], ['d', [['Over', 7.5, -110], ['Under', 7.5, -110]]]
]);
M.updateClosing(log, M.flattenPropLine(moved, { now }), now);
assert.equal(log.entries[0].close, null, 'no mide cierre en la misma corrida');
M.updateClosing(log, M.flattenPropLine(moved, { now }), '2026-12-01T00:30:00Z');
const e = log.entries[0];
assert.ok(e.close && e.clv > 0, 'CLV positivo cuando la cuota justa de cierre es menor que la tomada');

// Liquidación con historial PropLine
assert.equal(M.settleEntry(e, [{ event_id: '1', status: 'final', stats: { minutes: 30, rebounds: 6 } }]).outcome, 'win');
assert.equal(M.settleEntry(e, [{ event_id: '1', status: 'final', stats: { minutes: 30, rebounds: 9 } }]).profit, -1);
assert.equal(M.settleEntry(e, [{ event_id: '1', status: 'final', stats: { minutes: 0 } }]).outcome, 'void');
assert.equal(M.settleEntry(e, [{ event_id: '1', status: 'in_progress', stats: {} }]), null);

e.result = M.settleEntry(e, [{ event_id: '1', status: 'final', stats: { minutes: 30, rebounds: 6 } }]);
const sum = M.summarize(log).A;
assert.equal(sum.settled, 1);
assert.equal(Math.round(sum.profit * 100) / 100, 1.65);
console.log('OK: registro, CLV de cierre, liquidación y resumen.');
