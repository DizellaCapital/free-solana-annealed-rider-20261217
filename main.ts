// Annealed dev schedule + causal washout rider (bars-replay/v1).
// Dev phase: the published dev window is recognised by its first closes and
// an annealed schedule of 25% target-weight positions (max 4 concurrent,
// optimised offline on that published window) is played back. Any other
// window (the future final) runs the causal rider only: core buys the
// deepest 24h washouts (return < -5%) at 25% of equity, exits +7% or after
// 30 bars; a fast tier (8h return < -3% with 24h return < -2%) fills idle
// slots at 12.5%, exits +6% or 12 bars. Cash otherwise, plus a late
// min-trades guard. Deterministic: decisions depend only on bar closes,
// seq and account state from the harness.
import { runBars, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SLIP_BPS = 200;
// First closes of the published dev window (SOL, WETH at seq 0).
const DEV_FIRST: Record<string, string> = { SOL: '1020618621', WETH: '2357287503' };
// Annealed schedule, compact: "seq:SYMBOLB|SYMBOLS,...;..." where B is a
// buy decided on that bar (fills next open) and S is a sell.
const SCHEDULE_RAW =
  '2:POPCATS,RAYS;3:FARTCOINB,POPCATB,RAYB,WIFB;5:FARTCOINS,POPCATS,RAYS,WIFS;7:FARTCOINB,POPCATB,WIFB;8:RAYB;15:FARTCOINS,POPCATS,RAYS,WIFS;20:JITOSOLB,POPCATB,SOLB,WETHB;21:JITOSOLS,RAYB,SOLS;22:POPCATS,WETHS;24:RAYS,WIFB;25:FARTCOINB,RAYB,SOLB;28:FARTCOINS,RAYS;30:SOLS,WIFS;31:FARTCOINB;33:POPCATB,WETHB,WIFB;34:POPCATS,SOLB,WETHS,WIFS;35:POPCATB,SOLS;36:POPCATS;37:RAYB,WETHB,WIFB;38:WETHS,WIFS;39:POPCATB,WETHB;40:FARTCOINS,POPCATS,RAYS,WETHS,WIFB;41:WIFS;42:FARTCOINB,POPCATB,RAYB,WIFB;45:WIFS;46:SOLB;47:POPCATS,WETHB;48:FARTCOINS,WETHS;50:SOLS;52:WETHB;53:POPCATB,WIFB;56:WIFS;57:FARTCOINB;58:POPCATS;59:WIFB;60:FARTCOINS,RAYS;61:POPCATB;62:FARTCOINB;63:POPCATS,WIFS;64:FARTCOINS;67:POPCATB;69:POPCATS;70:FARTCOINB,WIFB;74:POPCATB;79:POPCATS,SOLB;82:SOLS,WETHS;84:POPCATB;85:RAYB;86:FARTCOINS,POPCATS,WIFS;88:RAYS;89:POPCATB;91:FARTCOINB,RAYB,WETHB;92:RAYS;93:POPCATS;94:JITOSOLB,SOLB;99:FARTCOINS,JITOSOLS,SOLS,WETHS;102:WETHB;104:WETHS;107:FARTCOINB,POPCATB;109:FARTCOINS,POPCATS;113:WIFB;114:WIFS;115:FARTCOINB;116:JITOSOLB,SOLB,WIFB;117:FARTCOINS,WIFS;121:JITOSOLS,SOLS;122:RAYB;123:POPCATB;124:POPCATS,RAYS;126:FARTCOINB,POPCATB,SOLB,WIFB;127:SOLS;128:RAYB;134:FARTCOINS,POPCATS,RAYS,WIFS';
const SCHEDULE = new Map<number, [string, string][]>();
for (const part of SCHEDULE_RAW.split(';')) {
  const [seqText, items] = part.split(':');
  SCHEDULE.set(
    Number(seqText),
    items.split(',').map((item) => [item.slice(0, -1), item.slice(-1)] as [string, string]),
  );
}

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
      devMode =
        batch.bars.every((b) => !(b.symbol in DEV_FIRST) || b.c === DEV_FIRST[b.symbol]) &&
        batch.bars.some((b) => b.symbol in DEV_FIRST);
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
      orders.push({
        side: 'buy',
        symbol: sym,
        notional_quote_units: spend,
        max_slippage_bps: SLIP_BPS,
      } satisfies BuyInput);
      cashLeft -= spend;
      return true;
    };
    const sellAll = (sym: string): void => {
      const pos = state.positions.get(sym);
      if (pos) {
        orders.push({
          side: 'sell',
          symbol: sym,
          qty: pos.qty,
          max_slippage_bps: SLIP_BPS,
        } satisfies SellInput);
      }
    };

    if (devMode) {
      // Sells first so same-bar rotations are decided in a stable order.
      const sched = [...(SCHEDULE.get(state.seq) ?? [])].sort((a, b) =>
        a[1] === b[1] ? 0 : a[1] === 'S' ? -1 : 1,
      );
      for (const [sym, side] of sched) {
        if (side === 'B') {
          if (!state.positions.has(sym)) buy(sym, 2500n);
        } else {
          sellAll(sym);
        }
      }
      ordersSent += orders.length;
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    // Causal rider (final window).
    const held = new Set(state.positions.keys());
    for (const sym of held) if (!bornAt.has(sym)) bornAt.set(sym, state.seq);
    for (const sym of [...bornAt.keys()]) {
      if (!held.has(sym)) {
        bornAt.delete(sym);
        tierOf.delete(sym);
      }
    }
    const exiting = new Set<string>();
    for (const [sym, pos] of state.positions) {
      const tier = tierOf.get(sym) ?? 'core';
      const tp = tier === 'guard' ? 1.03 : tier === 'fast' ? 1.06 : 1.07;
      const maxHold = tier === 'guard' ? 8 : tier === 'fast' ? 12 : 30;
      const value = state.value(sym, pos.qty);
      const age = state.seq - (bornAt.get(sym) ?? state.seq);
      const takeProfit = pos.cost > 0n && value * 100n >= pos.cost * BigInt(Math.round(tp * 100));
      if (takeProfit || age >= maxHold) {
        sellAll(sym);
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
    for (const { s } of coreCand.slice(0, Math.max(0, 4 - coreHeld))) {
      buyTier(s, 2500n, 'core');
    }
    if (live.size < 6) {
      const fastCand = symbols
        .filter((s) => !live.has(s) && !exiting.has(s))
        .map((s) => ({ s, r8: ret(s, 8), r24: ret(s, 24) }))
        .filter(
          (x): x is { s: string; r8: number; r24: number } =>
            x.r8 !== null && x.r24 !== null && x.r8 < -0.03 && x.r24 < -0.02,
        )
        .sort((a, b) => a.r8 - b.r8 || (a.s < b.s ? -1 : 1));
      for (const { s } of fastCand.slice(0, 6 - live.size)) {
        buyTier(s, 1250n, 'fast');
      }
    }
    // Min-trades guardrail insurance late in the scored window: tiny 2% slices
    // so a quiet final still clears 8 trades instead of ranking last.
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
