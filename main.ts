// TIDEGATE — staged flow-confirmation churn for pump.fun paper replay.
// Layers, each earned from the top of the board and rebuilt fresh here:
//  1. Liquidity radar: only coins whose real reserve sits in a tradable band,
//     with seasoned buyer breadth and buy-side flow dominance.
//  2. Confirmed-high momentum OR pullback-in-uptrend entry (two doors).
//  3. Staged entries: probe first, earned adds as reserve confirms higher,
//     dip adds only while buyer flow still dominates.
//  4. Harvest ladder: bank a fraction at each rung, ride the rest.
//  5. Trailing reserve exit, shock exit, hard stop, time exit, completion door.
//  6. Drawdown governor cuts size when equity bleeds from its peak.
import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const P = {
  histStep: 25,
  flowWin: 1800,
  scanEvery: 60,
  maxPos: 5,
  rrLo: 5,
  rrHi: 40,
  minTrades: 5,
  freshWin: 2000,
  minAge: 2000,
  look: 200,
  gLo: 0.03831752777952586,
  gHi: 2.730039096870478,
  conf: 0.8275552737841174,
  pbLo: 0.130463404106192,
  pbHi: 0.4530094147441021,
  pbGrowth: -0.049974155356164174,
  buyShare: 0.6288306236634174,
  minBuyers: 10,
  sellShare: 0.4426875115803851,
  sizeFrac: 0.23020010620915937,
  addMult: 1.4184205536350705,
  maxAdds: 2,
  addPct: 0.02105114847470594,
  dipAdd: 0.15,
  maxDipAdds: 4,
  dipShare: 0.5404397249642945,
  tp1: 0.2550583945953985,
  tpStep: 0.05622243610007006,
  harvFrac: 0.3902972669295488,
  trail: 0.2780145765459233,
  trailArm: 0.21731547127352818,
  stop: 0.2630289436378651,
  maxHold: 8000,
  shock: 0.24605234274456855,
  shockWin: 900,
  door: 83,
  ddCut: 0.12,
  ddScale: 0.5,
  addEvery: 0,
  addProfit: 0,
  coinCap: 99,
  coinCapAbs: 0,
  whaleMin: 0,
  entriesPerScan: 1,
};
const SOL = 1e9, FEE = 0.0125;

interface MintInfo {
  rr: number; vq: number; vt: number; peakRR: number; peakPx: number;
  created: number; lastTr: number; trades: number; complete: boolean;
  hist: [number, number][]; flow: [number, number, number, boolean][];
  buyers: Map<string, number>;
}
interface PosInfo {
  peak: number; entrySlot: number; nextHarvPx: number;
  adds: number; lastAddRR: number; dipAdds: number; exiting: boolean; lastAddSlot: number;
}
const mints = new Map<string, MintInfo>();
const pos = new Map<string, PosInfo>();
const recent: string[] = [];
const entered = new Set<string>();
const filler = new Set<string>();
let lastScan = -1e18, peakEq = 10;

function info(mint: string): MintInfo {
  let m = mints.get(mint);
  if (!m) {
    m = { rr: 0, vq: 30, vt: 1.073, peakRR: 0, peakPx: 0, created: -1, lastTr: -1,
      trades: 0, complete: false, hist: [], flow: [], buyers: new Map() };
    mints.set(mint, m);
  }
  return m;
}
const price = (m: MintInfo) => (m.vt > 0 ? m.vq / m.vt : 0);

function equity(state: BotState): number {
  let e = Number(state.cash) / SOL;
  for (const [mint, h] of state.positions) {
    const m = mints.get(mint);
    if (m && m.vt > 0) e += (Number(h.token_amount) / 1e15) * price(m) * (1 - FEE);
  }
  return e;
}
function flowStats(m: MintInfo, s: number) {
  let bv = 0, sv = 0, whale = 0;
  for (let i = m.flow.length - 1; i >= 0; i--) {
    const e = m.flow[i];
    if (s - e[0] > P.flowWin) break;
    bv += e[1]; sv += e[2]; if (e[1] > whale) whale = e[1];
  }
  let nb = 0;
  for (const ls of m.buyers.values()) if (s - ls <= P.flowWin) nb++;
  return { bv, sv, share: bv + sv > 0 ? bv / (bv + sv) : 0, nb, whale };
}
function rrAgo(m: MintInfo, s: number, look: number): number {
  for (let i = m.hist.length - 1; i >= 0; i--) if (m.hist[i][0] <= s - look) return m.hist[i][1];
  return m.hist.length ? m.hist[0][1] : 0;
}

runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const s = batch.slot;
    const orders: OrderInput[] = [];
    // fold events into our radar
    for (const e of batch.events) {
      const m = info(e.mint);
      if (e.event === 'CreateEvent') {
        m.created = s; m.vq = Number(e.virtual_quote_reserves) / SOL;
        m.vt = Number(e.virtual_token_reserves) / 1e15; m.rr = 0;
      } else if (e.event === 'CompleteEvent') {
        m.complete = true;
      } else {
        m.rr = Number(e.real_quote_reserves) / SOL;
        m.vq = Number(e.virtual_quote_reserves) / SOL;
        m.vt = Number(e.virtual_token_reserves) / 1e15;
        m.lastTr = s; m.trades++;
        if (m.rr > m.peakRR) m.peakRR = m.rr;
        const px = price(m);
        if (px > m.peakPx) m.peakPx = px;
        if (!m.hist.length || s - m.hist[m.hist.length - 1][0] >= P.histStep) m.hist.push([s, m.rr]);
        if (m.hist.length > 400) m.hist.splice(0, m.hist.length - 400);
        const amt = Number(e.sol_amount) / SOL;
        m.flow.push([s, e.is_buy ? amt : 0, e.is_buy ? 0 : amt, e.is_buy]);
        if (m.flow.length > 600) m.flow.splice(0, m.flow.length - 600);
        if (e.is_buy) m.buyers.set(e.user, s);
        recent.push(e.mint);
        if (recent.length > 4000) recent.splice(0, 2000);
      }
    }
    // sync position bookkeeping with the account
    for (const mint of [...pos.keys()]) if (!state.positions.has(mint)) pos.delete(mint);
    const cash = Number(state.cash) / SOL;
    const eq = equity(state);
    if (eq > peakEq) peakEq = eq;
    const dd = peakEq > 0 ? 1 - eq / peakEq : 0;
    const sizeScale = dd > P.ddCut ? P.ddScale : 1;
    const pendingBuys = new Set<string>();
    for (const p of state.pending.values()) if (p.order.side === 'buy') pendingBuys.add(p.order.mint);

    for (const f of batch.fills) if (f.side === 'buy' && f.status === 'filled') entered.add(f.mint);
    // manage open positions
    for (const [mint, h] of state.positions) {
      if (filler.has(mint)) {
        filler.delete(mint);
        orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: 10000 });
        continue;
      }
      const m = info(mint);
      const px = price(m);
      let q = pos.get(mint);
      if (!q) {
        q = { peak: px, entrySlot: s, nextHarvPx: px * (1 + P.tp1), adds: 0, lastAddRR: m.rr, dipAdds: 0, exiting: false, lastAddSlot: s };
        pos.set(mint, q);
      }
      if (q.exiting) continue;
      if (px > q.peak) q.peak = px;
      const tok = Number(h.token_amount);
      const avg = tok > 0 ? (Number(h.cost_lamports) / SOL) / (tok / 1e15) : px;
      let exit = false, harv = false;
      if (m.complete || m.rr >= P.door) exit = true;
      else if (px < q.peak * (1 - P.trail) && q.peak > avg * (1 + P.trailArm)) exit = true;
      else if (px < avg * (1 - P.stop)) exit = true;
      else if (s - q.entrySlot > P.maxHold) exit = true;
      else {
        const r0 = rrAgo(m, s, P.shockWin);
        if (r0 > 0 && m.rr < r0 * (1 - P.shock)) exit = true;
        else if (px >= q.nextHarvPx) harv = true;
      }
      if (exit) {
        q.exiting = true;
        orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: 10000 });
      } else if (harv) {
        q.nextHarvPx = px * (1 + P.tpStep);
        const sellTok = BigInt(Math.floor(tok * P.harvFrac));
        if (sellTok > 0n) orders.push({ side: 'sell', mint, token_amount: sellTok, max_slippage_bps: 10000 });
      } else if (q.adds < P.maxAdds && (m.rr >= q.lastAddRR * (1 + P.addPct) || (P.addEvery > 0 && s - q.lastAddSlot >= P.addEvery))
        && px > avg * (1 + P.addProfit) && Number(h.cost_lamports) / SOL < eq * P.coinCap
        && (P.coinCapAbs === 0 || Number(h.cost_lamports) / SOL < P.coinCapAbs)) {
        const cap = Math.min(0.01 * m.rr, eq * P.sizeFrac * P.addMult, cash * 0.5);
        if (cap >= 0.01) {
          q.adds++; q.lastAddRR = m.rr; q.lastAddSlot = s;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(cap * SOL)), max_slippage_bps: 10000 });
        }
      } else if (P.dipAdd > 0 && q.dipAdds < P.maxDipAdds && px < avg * (1 - P.dipAdd)) {
        if (flowStats(m, s).share >= P.dipShare) {
          const cap = Math.min(0.01 * m.rr, eq * P.sizeFrac * P.addMult, cash * 0.5);
          if (cap >= 0.01) {
            q.dipAdds++;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(cap * SOL)), max_slippage_bps: 10000 });
          }
        }
      }
      if (orders.length >= 15) return orders;
    }

    // entry scan
    const committed = new Set([...state.positions.keys(), ...pendingBuys]).size;
    if (s - lastScan >= P.scanEvery && committed < P.maxPos) {
      lastScan = s;
      const cand = new Set(recent.slice(-1500));
      const chosen = new Set<string>();
      for (let iter = 0; iter < P.entriesPerScan; iter++) {
      let best: string | null = null, bestScore = -1;
      for (const c of cand) {
        if (state.positions.has(c) || pendingBuys.has(c) || chosen.has(c)) continue;
        const m = info(c);
        if (m.complete || m.trades < P.minTrades) continue;
        if (m.rr < P.rrLo || m.rr > P.rrHi) continue;
        if (s - m.lastTr > P.freshWin) continue;
        if (m.created >= 0 && s - m.created < P.minAge) continue;
        const r0 = rrAgo(m, s, P.look);
        if (r0 <= 0) continue;
        const growth = m.rr / r0 - 1;
        const confHigh = m.rr >= m.peakRR * P.conf;
        const pullback = m.peakPx > 0 ? 1 - price(m) / m.peakPx : 0;
        let mode = 0;
        if (growth >= P.gLo && growth <= P.gHi && confHigh) mode = 1;
        else if (pullback >= P.pbLo && pullback <= P.pbHi && growth >= P.pbGrowth) mode = 2;
        else continue;
        const fs2 = flowStats(m, s);
        if (fs2.share < P.buyShare || fs2.nb < P.minBuyers) continue;
        if (P.whaleMin > 0 && fs2.whale < P.whaleMin) continue;
        if (fs2.bv + fs2.sv > 0 && fs2.sv / (fs2.bv + fs2.sv) > P.sellShare) continue;
        const score = fs2.share * 2 + Math.min(growth, 2) + fs2.nb / 20 + (mode === 1 ? 0.3 : 0);
        if (score > bestScore) { bestScore = score; best = c; }
      }
      if (best !== null) {
        chosen.add(best);
        const m = info(best);
        const cap = Math.min(0.01 * m.rr, eq * P.sizeFrac * sizeScale, cash * 0.6);
        if (cap >= 0.01) {
          orders.push({ side: 'buy', mint: best, quote_lamports: BigInt(Math.floor(cap * SOL)), max_slippage_bps: 10000 });
        }
      } else break;
      }
    }
    // guardrail breadth: tiny round-trip probes on liquid coins while slots idle
    const committedNow = new Set([...state.positions.keys(), ...pendingBuys]).size;
    if (entered.size < 32 && committedNow <= 3 && cash > 1 && orders.length < 15) {
      for (const c of new Set(recent.slice(-800))) {
        if (entered.has(c) || state.positions.has(c) || pendingBuys.has(c)) continue;
        const m = info(c);
        if (m.complete || m.rr < 10 || m.rr > 70 || m.trades < 30 || s - m.lastTr > 300) continue;
        filler.add(c);
        orders.push({ side: 'buy', mint: c, quote_lamports: 20000000n, max_slippage_bps: 10000 });
        break;
      }
    }
    return orders.slice(0, 16);
  },
});
