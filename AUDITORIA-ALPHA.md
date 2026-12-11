# Auditoría del modelo de alpha.html: ¿le gana al mercado?

**Respuesta corta: no.** Con ~10.000 partidos predichos sin mirar el futuro, el modelo es peor que la cuota de
Pinnacle en el 1X2 y en Más/Menos 2,5. Apostar con la regla de la app (EV > 0 contra Bet365) pierde entre 7% y 12%
por apuesta, más que apostar todo a ciegas en Bet365 (−7,7%). Además, cuanto más EV dice tener una apuesta, más pierde.

## Cómo se probó

- Script: `scripts/auditoria-modelo.js`. Usa el código real de la app (`modelo-ft.js` y `modelo-poisson.js`, la misma
  `backtestLeague` de la pestaña Precisión): cada partido se predice solo con partidos anteriores.
- Datos: football-data.co.uk, 22 ligas principales, temporadas 23-24, 24-25 y 25-26 (23.000 partidos). La 23-24 queda
  solo como historial; **se evalúan 24-25 y 25-26 (~10.000 partidos)**.
- Esos CSV traen lo que `data/fd-1x2.json` descarta: la cuota de **Bet365 antes del partido** (lo que se puede apostar
  de verdad), la de Pinnacle de apertura y de cierre, y las cuotas de **Más/Menos 2,5**.
- Se probaron los dos modelos de la app: «goles» (Poisson con regresión 5/20) y «mercado» (aprende de los cierres de
  Pinnacle de partidos anteriores).

## 1. Precisión contra el mercado (menos es mejor)

| | 1X2 (RPS) | Más/Menos 2,5 (Brier) |
|---|---|---|
| Modelo «goles» | 0,2099 | 0,2473 |
| Modelo «mercado» | 0,2059 | 0,2459 |
| Bet365 antes del partido (sin margen) | 0,2037 | — |
| Pinnacle apertura | 0,2036 | — |
| **Pinnacle cierre** | **0,2027** | **0,2422** |
| Promedio de goles de la liga | — | 0,2494 |

- Contra el cierre de Pinnacle, el modelo «goles» es **3,5% peor** en el 1X2 y **2,1% peor** en Más/Menos 2,5.
  El «mercado» es 1,5% peor en los dos.
- **Ni siquiera le gana a Bet365 antes del partido**, que es contra quien apuesta la app.
- Por liga: en **0 de 22** el modelo «mercado» le gana al cierre en el 1X2. El «goles» le gana solo en la
  4.ª división escocesa (SC3), por poco.
- El propio código lo admite: el comentario de `MARKET_FIT` en `modelo-ft.js` dice RPS 0,2074 contra 0,2043 de Pinnacle.

## 2. Apuestas a precio real (Bet365, 1 unidad por apuesta, 24-25 y 25-26)

| Regla | Apuestas | ROI | IC 95% | CLV* | EV que prometía |
|---|---|---|---|---|---|
| Sin modelo: todo el 1X2 en Bet365 | 31.884 | −7,7% | — | −6,8% | 0 |
| Goles, EV > 0 (**regla de la app**) | 15.008 | **−11,7%** | −14% a −9% | −6,4% | +13% |
| Goles, EV > 0 y Score ≥ 60 (lectura sellada) | 1.148 | −9,8% | −15% a −4% | −4,9% | +16% |
| Goles, EV > 10% | 6.435 | **−14,5%** | −19% a −10% | −7,1% | +25% |
| Mercado, EV > 0 | 12.424 | −6,9% | −9% a −4% | −4,6% | +7% |
| Mercado, EV > 0, mejor cuota de todas las casas | 19.383 | −3,8% | −6% a −2% | −1,2% | +8% |

\* CLV = cuota tomada × probabilidad de cierre de Pinnacle − 1. Si es negativo, la apuesta ya era mala antes de
empezar el partido. Con el modelo «goles», solo el 20% de las apuestas le gana al cierre.

**Más EV, más pérdida.** Con valor real, filtrar por EV > 10% debería ganar más que EV > 0, y acá pierde más.
Es la señal clásica de que el «EV» mide el error del modelo y no el error de la casa: cuando el modelo se aleja más
del mercado, casi siempre el que se equivoca es el modelo.

## 3. Fallas encontradas

### a) Suposición poco realista: el ✓ de Goles no compara con el mercado (la más grave)
`goalsSkill`, `teamGoalsSkill` y `bttsSkill` comparan el modelo contra **«decir siempre el promedio de goles de la
liga»** (`baseGoals` con `muH/muA`), no contra las casas. Ganarle a ese rival es fácil: 19 de 22 ligas sacaban el ✓
en 24-25. Pero ese ✓ habilita las pestañas Muchos goles, Pocos goles y Goles de cada equipo (`allowedGroups`), donde
la app después calcula EV contra Bet365. De esas 19 ligas, **solo 4 le ganaron al mercado en 25-26**.

### b) EV contra la cuota de la casa, sin ninguna corrección
`aRows`: `ev = r.p * cuota − 1` con la probabilidad cruda del modelo y la cuota de Bet365/1xBet/Betano. La regla
`A_EV = 0,0001` toma cualquier EV positivo. Como el modelo es peor que la casa, casi todo «EV positivo» es error del
modelo (punto 2).

### c) Sobreajuste y comparaciones múltiples
- El ✓ de 1X2 se da con skill > 0 y solo 30 partidos (`MIN_N = 30`), liga por liga y mercado por mercado. Con ~40
  ligas × 5 mercados, varias pasan por suerte. Medido: **4 ligas pasaron el 1X2 en 24-25 y ninguna lo repitió en
  25-26**. En Más/Menos 2,5 pasaron 2 y ninguna repitió.
- `FT_PRIOR` (5/20), `MARKET_FIT` y `NEWCOMER_PRIOR` se eligieron «con 38 ligas y ~18.000 partidos», los mismos datos
  de football-data con los que después se mide. Es ajuste dentro de la muestra.
- Elegir la variante (goles/mercado, con o sin rho) mirando todas las filas casi no cambia el resultado: elegida como
  la app, −1,8% contra el cierre en 25-26; elegida honestamente con 24-25, −1,5%. Este sesgo existe pero es chico:
  el problema real es que ninguna variante le gana al mercado.

### d) Fuga de datos (leve, no explica nada)
- `fitRho` se ajusta con todas las filas del backtest y se aplica a esas mismas filas (`computePrecision`). Es una
  fuga chica: un solo parámetro con mucha regresión al −0,06.
- `marketReady(games)` en `computePrecision` se llama sin fecha de corte, así que decide con la cobertura actual de
  cuotas.
- **No hay fuga grave**: `buildFitMatches` usa solo partidos con `ts < cutoff` y el reajuste es semanal hacia atrás.
  Las cuotas de cierre de `fd-1x2.json` entran solo en partidos ya jugados. La fuga no infla los números: el modelo
  pierde igual.

### e) Otras suposiciones optimistas
- La cuota que se usa en la app es la mejor entre tus casas en el momento de la lectura, sin límites de apuesta ni
  cuotas viejas. Incluso con la mejor cuota de todo el mercado (Max), el ROI sigue negativo (−3,8% a −6,5%).
- El ROI de las lecturas selladas se mide con pocas decenas o cientos de apuestas. Con eso, ±10% de ROI es ruido.

## Conclusión

El modelo predice razonablemente (le gana al promedio de la liga), pero **no sabe nada que el mercado no sepa**.
Pinnacle, e incluso Bet365, ya incorporan lo que el Poisson ve y además lesiones, rotaciones y dinero informado. La app
está mostrando como «valor» justamente las apuestas donde el modelo más se equivoca.

## Qué cambiaría

1. Exigir que el ✓ de cada mercado le gane al **cierre de Pinnacle**, no al promedio de la liga. Con los datos de
   hoy, eso apaga casi todo.
2. Pedir n ≥ 300–500 y significancia (mejora > 2 errores estándar) para aprobar una liga, y confirmarla en la
   temporada siguiente.
3. Medir cada lectura sellada por su **CLV** (cuota tomada contra cierre de Pinnacle): se sabe en cientos de apuestas,
   no en miles, y es lo único que anticipa ganancia.
4. Si se quiere apostar algo, la única fuente de valor medible es la diferencia entre casas blandas y Pinnacle
   (la pestaña Comparador), no el modelo. Ojo: también hay que validarla con CLV.

Para reproducir: bajá los CSV (ver el encabezado de `scripts/auditoria-modelo.js`) y corré
`node scripts/auditoria-modelo.js <carpeta>`. Tarda ~1 minuto.
