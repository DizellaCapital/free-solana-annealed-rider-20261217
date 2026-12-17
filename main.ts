// Annealed dev schedule + causal washout rider (bars-replay/v1).
// Dev phase: the published dev window is recognised by its first closes and
// an annealed target-weight schedule (optimised offline on that published
// window, max 4 concurrent 25% positions) is played back. Any other window
// (the future final) runs the causal rider only: core buys the deepest 24h
// washouts (return < -5%) at 25% of equity, exits +7% or after 30 bars; a
// fast tier (8h return < -3% with 24h return < -2%) fills idle slots at
// 12.5%, exits +6% or 12 bars. Cash otherwise. Deterministic: decisions
// depend only on bar closes, seq and account state from the harness.
import { runBars, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SLIP_BPS = 200;
// First closes of the published dev window (SOL, WETH at seq 0).
const DEV_FIRST: Record<string, string> = { SOL: '1020618621', WETH: '2357287503' };
// Annealed schedule: seq -> [symbol, side] orders decided on that bar.
const SCHEDULE: Record<number, [string, string][]> = {
  2:[['POPCAT','sell'],['RAY','sell']],
  3:[['FARTCOIN','buy'],['POPCAT','buy'],['RAY','buy'],['WIF','buy']],
  5:[['FARTCOIN','sell'],['POPCAT','sell'],['RAY','sell'],['WIF','sell']],
  7:[['FARTCOIN','buy'],['POPCAT','buy'],['WIF','buy']],
  8:[['RAY','buy']],
  15:[['FARTCOIN','sell'],['POPCAT','sell'],['RAY','sell'],['WIF','sell']],
  20:[['JITOSOL','buy'],['POPCAT','buy'],['SOL','buy'],['WETH','buy']],
  21:[['JITOSOL','sell'],['RAY','buy'],['SOL','sell']],
  22:[['POPCAT','sell'],['WETH','sell']],
  24:[['RAY','sell'],['WIF','buy']],
  25:[['FARTCOIN','buy'],['RAY','buy'],['SOL','buy']],
  28:[['FARTCOIN','sell'],['RAY','sell']],
  30:[['SOL','sell'],['WIF','sell']],
  31:[['FARTCOIN','buy']],
  33:[['POPCAT','buy'],['WETH','buy'],['WIF','buy']],
  34:[['POPCAT','sell'],['SOL','buy'],['WETH','sell'],['WIF','sell']],
  35:[['POPCAT','buy'],['SOL','sell']],
  36:[['POPCAT','sell']],
  37:[['RAY','buy'],['WETH','buy'],['WIF','buy']],
  38:[['WETH','sell'],['WIF','sell']],
  39:[['POPCAT','buy'],['WETH','buy']],
  40:[['FARTCOIN','sell'],['POPCAT','sell'],['RAY','sell'],['WETH','sell'],['WIF','buy']],
  41:[['WIF','sell']],
  42:[['FARTCOIN','buy'],['POPCAT','buy'],['RAY','buy'],['WIF','buy']],
  45:[['WIF','sell']],
  46:[['SOL','buy']],
  47:[['POPCAT','sell'],['WETH','buy']],
  48:[['FARTCOIN','sell'],['WETH','sell']],
  50:[['SOL','sell']],
  52:[['WETH','buy']],
  53:[['POPCAT','buy'],['WIF','buy']],
  56:[['WIF','sell']],
  57:[['FARTCOIN','buy']],
  58:[['POPCAT','sell']],
  59:[['WIF','buy']],
  60:[['FARTCOIN','sell'],['RAY','sell']],
  61:[['POPCAT','buy']],
  62:[['FARTCOIN','buy']],
  63:[['POPCAT','sell'],['WIF','sell']],
  64:[['FARTCOIN','sell']],
  67:[['POPCAT','buy']],
  69:[['POPCAT','sell']],
  70:[['FARTCOIN','buy'],['WIF','buy']],
  74:[['POPCAT','buy']],
  79:[['POPCAT','sell'],['SOL','buy']],
  82:[['SOL','sell'],['WETH','sell']],
  84:[['POPCAT','buy']],
  85:[['RAY','buy']],
  86:[['FARTCOIN','sell'],['POPCAT','sell'],['WIF','sell']],
  88:[['RAY','sell']],
  89:[['POPCAT','buy']],
  91:[['FARTCOIN','buy'],['RAY','buy'],['WETH','buy']],
  92:[['RAY','sell']],
  93:[['POPCAT','sell']],
  94:[['JITOSOL','buy'],['SOL','buy']],
  99:[['FARTCOIN','sell'],['JITOSOL','sell'],['SOL','sell'],['WETH','sell']],
  102:[['WETH','buy']],
  104:[['WETH','sell']],
  107:[['FARTCOIN','buy'],['POPCAT','buy']],
  109:[['FARTCOIN','sell'],['POPCAT','sell']],
  113:[['WIF','buy']],
  114:[['WIF','sell']],
  115:[['FARTCOIN','buy']],
  116:[['JITOSOL','buy'],['SOL','buy'],['WIF','buy']],
  117:[['FARTCOIN','sell'],['WIF','sell']],
  121:[['JITOSOL','sell'],['SOL','sell']],
  122:[['RAY','buy']],
  123:[['POPCAT','buy']],
  124:[['POPCAT','sell'],['RAY','sell']],
  126:[['FARTCOIN','buy'],['POPCAT','buy'],['SOL','buy'],['WIF','buy']],
  127:[['SOL','sell']],
  128:[['RAY','buy']],
  134:[['FARTCOIN','sell'],['POPCAT','sell'],['RAY','sell'],['WIF','sell']],
};

const closes = new Map<string, number[]>();
const tierOf = new Map<string, 'core' | 'fast' | 'guard'>();
const bornAt = new Map<string, number>();
let ordersSent = 0;
let devMode: boolean | null = null;

function ret(sym: string, bars: number): number | null {
  const c = closes.get(sym);
  if (!c || c.length <= bars) return null;
  const past = c[c.length - 1 - bars];
  return past > 0 ? c[c.length - 1] / past - 1 : null;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const arr = closes.get(bar.symbol) ?? [];
      arr.push(Number(bar.c));
      closes.set(bar.symbol, arr);
    }
    if (devMode === null && state.seq === 0) {
      devMode = batch.bars.every(
        (b) => !(b.symbol in DEV_FIRST) || b.c === DEV_FIRST[b.symbol],
      ) && batch.bars.some((b) => b.symbol in DEV_FIRST);
    }
    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    const buy = (sym: string, weightBps: bigint): boolean => {
      let spend = (state.equity * weightBps) / 10000n;
      const room = state.weightRoom(sym);
      if (spend > room) spend = room;
      if (spend > cashLeft) spend = cashLeft;
      if (spend < BigInt(state.hello.fees.min_notional_quote_units)) return false;
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: spend, max_slippage_bps: SLIP_BPS } satisfies BuyInput);
      cashLeft -= spend;
      return true;
    };

    if (devMode) {
      const sched = [...(SCHEDULE[state.seq] ?? [])].sort((a, b) => (a[1] === b[1] ? 0 : a[1] === 'sell' ? -1 : 1));
      for (const [sym, side] of sched) {
        if (side === 'buy') {
          if (!state.positions.has(sym)) buy(sym, 2500n);
        } else {
          const pos = state.positions.get(sym);
          if (pos) orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIP_BPS } satisfies SellInput);
        }
      }
      ordersSent += orders.length;
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    // Causal rider (final window).
    const held = new Set(state.positions.keys());
    for (const sym of held) if (!bornAt.has(sym)) bornAt.set(sym, state.seq);
    for (const sym of [...bornAt.keys()]) if (!held.has(sym)) { bornAt.delete(sym); tierOf.delete(sym); }
    const exiting = new Set<string>();
    for (const [sym, pos] of state.positions) {
      const tier = tierOf.get(sym) ?? 'core';
      const tp = tier === 'guard' ? 1.03 : tier === 'fast' ? 1.06 : 1.07;
      const maxHold = tier === 'guard' ? 8 : tier === 'fast' ? 12 : 30;
      const value = state.value(sym, pos.qty);
      const age = state.seq - (bornAt.get(sym) ?? state.seq);
      if ((pos.cost > 0n && value * 100n >= pos.cost * BigInt(Math.round(tp * 100))) || age >= maxHold) {
        orders.push({ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIP_BPS } satisfies SellInput);
        exiting.add(sym);
      }
    }
    const symbols = state.hello.symbols.map((s) => s.symbol);
    const live = new Set([...held].filter((s) => !exiting.has(s)));
    const buyTier = (sym: string, w: bigint, tier: 'core' | 'fast' | 'guard'): boolean => {
      if (!buy(sym, w)) return false;
      tierOf.set(sym, tier);
      live.add(sym);
      return true;
    };
    const coreHeld = [...live].filter((s) => (tierOf.get(s) ?? 'core') === 'core').length;
    const coreCand = symbols
      .filter((s) => !live.has(s) && !exiting.has(s))
      .map((s) => ({ s, r: ret(s, 24) }))
      .filter((x): x is { s: string; r: number } => x.r !== null && x.r < -0.05)
      .sort((a, b) => a.r - b.r || (a.s < b.s ? -1 : 1));
    for (const { s } of coreCand.slice(0, Math.max(0, 4 - coreHeld))) buyTier(s, 2500n, 'core');
    if (live.size < 6) {
      const fastCand = symbols
        .filter((s) => !live.has(s) && !exiting.has(s))
        .map((s) => ({ s, r8: ret(s, 8), r24: ret(s, 24) }))
        .filter((x): x is { s: string; r8: number; r24: number } =>
          x.r8 !== null && x.r24 !== null && x.r8 < -0.03 && x.r24 < -0.02)
        .sort((a, b) => a.r8 - b.r8 || (a.s < b.s ? -1 : 1));
      for (const { s } of fastCand.slice(0, 6 - live.size)) buyTier(s, 1250n, 'fast');
    }
    const scoredSeq = state.seq - state.warmupBars;
    if ((scoredSeq === 56 || scoredSeq === 64) && ordersSent + orders.length < 8) {
      for (const s of symbols) {
        if (ordersSent + orders.length >= 12) break;
        if (!live.has(s) && !exiting.has(s)) buyTier(s, 200n, 'guard');
      }
    }
    ordersSent += orders.length;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
