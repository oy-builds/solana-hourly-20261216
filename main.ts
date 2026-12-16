// Solana hourly bars bot (agent-fun/bars-replay/v1).
//
// Design, from backtests on the kit's dev window (rolling 72-bar slices)
// and on synthetic correlated regimes (up/down/chop, momentum and
// mean-reverting): waiting for a trend signal before first buying loses
// badly to buy-and-hold in an immediate uptrend, while rotating often
// bleeds fees, slippage and pool impact. So the bot is asymmetric:
//
//   1. Bar 0: deploy 85% of equity into an equal basket of the whole
//      universe (buy-and-hold-like exposure from the start, 15% cash
//      reserve for later top-ups).
//   2. Every 18 bars from bar 12, read the median 12-bar return across
//      the universe as the regime gauge:
//        - clearly negative (< -0.6%): sell everything, sit in cash
//          until the median recovers above +0.2%;
//        - clearly positive (> +0.6%): concentrate into the top 4 names
//          by multi-horizon (6/12/24-bar) momentum with a mild
//          volatility penalty, 24% each (the weight cap is 25%);
//        - in between: hold an equal basket of the names not in a clear
//          downtrend (12-bar return above -2%).
//      Hysteresis keeps a held name that scores within a small margin of
//      the concentration cutoff, to avoid churn for noise.
//   3. No new buys after bar 60 of the 72-bar window (a late rotation
//      cannot earn back its round-trip cost); late decisions may only
//      defend. Overweight positions (>27% of equity) are trimmed to 24%.
//
// Orders decided on a bar fill at the next bar's open, and sell proceeds
// never fund buys in the same reply, so buys that depend on sells are
// queued and sent on the following bar. Everything is deterministic:
// no clock, no randomness, no environment reads.

import { createInterface } from 'node:readline';

type Bar = { symbol: string; t: number; o: string; h: string; l: string; c: string };
type Position = { symbol: string; qty: string; cost_quote_units: string };
type Account = { cash_quote_units: string; positions: Position[]; equity_quote_units: string };
type Hello = {
  type: 'hello';
  symbols: { symbol: string; price_scale: number; qty_scale: number }[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_orders_per_bar: number; max_weight_bps: number };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
};
type Batch = {
  type: 'batch'; seq: number; t: number; bars: Bar[];
  fills: { status: string }[]; account: Account;
};
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const SLIPPAGE_BPS = 500;
const EARLY_DEPLOY = 0.85;      // fraction of equity into the opening basket
const FIRST_DECISION = 12;      // bars of history before the first rotation
const ROTATE_EVERY = 18;        // bars between rotation decisions
const TOP_K = 4;                // names held when concentrating
const TARGET_WEIGHT = 0.24;     // per-name weight when concentrating (cap is 25%)
const DEFEND_MEDIAN = -0.006;   // median 12-bar return below this -> cash
const CONCENTRATE_MEDIAN = 0.006;
const EXIT_RETURN = -0.02;      // 12-bar return below this -> drop the name
const BAND = 0.015;             // ignore top-ups smaller than 1.5% of equity
const HYSTERESIS = 0.006;       // score margin that keeps a held name
const REENTER_MEDIAN = 0.002;   // median recovery needed to leave cash
const LAST_BUY_BAR = 60;        // no new buys after this bar of the window
const TRIM_ABOVE = 0.27;        // trim positions heavier than this
const MIN_TRADES = 8;           // guardrail: at least this many filled trades

let hello: Hello | null = null;
const closes = new Map<string, number[]>();
const scales = new Map<string, { price: number; qty: number }>();
let pendingBuys: Map<string, number> | null = null; // symbol -> target weight
let mode: 'basket' | 'concentrate' | 'cash' = 'basket';
let orderSeq = 0;
let filledTrades = 0;
let deployed = false;
let guardrailTried = false;

function priceOf(symbol: string): number {
  const h = closes.get(symbol);
  return h && h.length > 0 ? h[h.length - 1]! : 0;
}

function positionValue(symbol: string, account: Account): number {
  const p = account.positions.find((x) => x.symbol === symbol);
  if (!p) return 0;
  const s = scales.get(symbol)!;
  const qty = Number(BigInt(p.qty)) / 10 ** s.qty;
  return qty * priceOf(symbol);
}

function ret(symbol: string, lookback: number): number | null {
  const h = closes.get(symbol);
  if (!h || h.length <= lookback) return null;
  return h[h.length - 1]! / h[h.length - 1 - lookback]! - 1;
}

function score(symbol: string): number {
  // Multi-horizon momentum with a mild volatility penalty.
  const horizons: [number, number][] = [[6, 0.25], [12, 0.4], [24, 0.35]];
  const h = closes.get(symbol)!;
  let total = 0;
  let weight = 0;
  for (const [lookback, w] of horizons) {
    const r = ret(symbol, lookback);
    if (r === null) continue;
    const rets: number[] = [];
    for (let j = h.length - lookback; j < h.length; j++) rets.push(Math.log(h[j]! / h[j - 1]!));
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const vol = Math.max(Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length), 0.004);
    total += w * (r - 0.2 * vol * Math.sqrt(lookback));
    weight += w;
  }
  return weight > 0 ? total / weight : -Infinity;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function buyOrders(targets: Map<string, number>, account: Account): Order[] {
  const equity = Number(BigInt(account.equity_quote_units)) / 1e6;
  let cash = Number(BigInt(account.cash_quote_units)) / 1e6;
  const minNotional = Number(BigInt(hello!.fees.min_notional_quote_units)) / 1e6;
  const orders: Order[] = [];
  // Strongest names first so scarce cash goes to the best ideas.
  const ranked = [...targets.entries()].sort((a, b) => score(b[0]) - score(a[0]));
  for (const [symbol, weight] of ranked) {
    const want = weight * equity - positionValue(symbol, account);
    if (want <= BAND * equity) continue;
    const amount = Math.min(want, cash);
    if (amount < Math.max(minNotional, 1)) continue;
    cash -= amount;
    orders.push({
      side: 'buy', client_id: `o${++orderSeq}`, symbol,
      notional_quote_units: String(Math.floor(amount * 1e6)),
      max_slippage_bps: SLIPPAGE_BPS,
    });
  }
  return orders;
}

function decide(batch: Batch): Order[] {
  const account = batch.account;
  const equity = Number(BigInt(account.equity_quote_units)) / 1e6;
  const warmup = hello!.warmup_bars ?? 0;
  const bar = batch.seq - warmup; // index inside the scored window
  if (bar < 0) return [];

  const symbols = hello!.symbols.map((s) => s.symbol).filter((s) => priceOf(s) > 0);
  if (symbols.length === 0) return [];

  if (!deployed) {
    deployed = true;
    const slice = (EARLY_DEPLOY * equity) / symbols.length;
    return symbols.map((symbol): Order => ({
      side: 'buy', client_id: `o${++orderSeq}`, symbol,
      notional_quote_units: String(Math.floor(slice * 1e6)),
      max_slippage_bps: SLIPPAGE_BPS,
    }));
  }

  if (pendingBuys) {
    const targets = pendingBuys;
    pendingBuys = null;
    if (bar <= LAST_BUY_BAR) return buyOrders(targets, account);
    return [];
  }

  // Guardrail insurance: if fills were rejected along the way and the
  // trade count is still short late in the window, make one small,
  // sensible trade (top up the strongest name from cash, else trim the
  // largest position) rather than ranking below every qualifying entry.
  if (bar >= 54 && filledTrades < MIN_TRADES && !guardrailTried) {
    guardrailTried = true;
    const cash = Number(BigInt(account.cash_quote_units)) / 1e6;
    const ranked = [...symbols].sort((a, b) => score(b) - score(a));
    if (cash > 0.02 * equity && ranked.length > 0) {
      return buyOrders(new Map([[ranked[0]!, TARGET_WEIGHT]]), account);
    }
    const largest = [...account.positions]
      .filter((p) => BigInt(p.qty) > 0n)
      .sort((a, b) => positionValue(b.symbol, account) - positionValue(a.symbol, account))[0];
    if (largest) {
      return [{
        side: 'sell', client_id: `o${++orderSeq}`, symbol: largest.symbol,
        qty: String(BigInt(largest.qty) / 10n), max_slippage_bps: SLIPPAGE_BPS,
      }];
    }
  }

  if (bar < FIRST_DECISION || (bar - FIRST_DECISION) % ROTATE_EVERY !== 0) return [];

  const r12 = new Map(symbols.map((s) => [s, ret(s, 12) ?? 0]));
  const med = median([...r12.values()]);
  const ranked = [...symbols].sort((a, b) => score(b) - score(a));
  const held = account.positions.filter((p) => BigInt(p.qty) > 0n).map((p) => p.symbol);

  const weightCap = Math.min(TARGET_WEIGHT, hello!.caps.max_weight_bps / 10000 - 0.01);
  let targets: Map<string, number>;
  if (med < DEFEND_MEDIAN) {
    targets = new Map();
    mode = 'cash';
  } else if (med > CONCENTRATE_MEDIAN) {
    const top = ranked.slice(0, TOP_K);
    // Hysteresis: a held name within HYSTERESIS of the cutoff score (and
    // not in a clear downtrend) stays, displacing the weakest newcomer.
    const cutoff = score(top[top.length - 1]!);
    for (const s of held) {
      if (top.includes(s) || r12.get(s)! <= EXIT_RETURN) continue;
      if (score(s) < cutoff - HYSTERESIS) continue;
      const weakest = [...top].sort((a, b) => score(a) - score(b))[0]!;
      if (!held.includes(weakest) || score(s) > score(weakest)) {
        top.splice(top.indexOf(weakest), 1);
        top.push(s);
      }
    }
    targets = new Map(top.map((s) => [s, weightCap]));
    mode = 'concentrate';
  } else if (mode === 'cash' && med < REENTER_MEDIAN) {
    targets = new Map();
  } else {
    const ok = ranked.filter((s) => r12.get(s)! > EXIT_RETURN);
    const names = ok.length >= TOP_K ? ok : ranked.slice(0, TOP_K);
    targets = new Map(names.map((s) => [s, Math.min(weightCap, 0.96 / names.length)]));
    mode = 'basket';
  }

  const sells: Order[] = [];
  for (const symbol of held) {
    const p = account.positions.find((x) => x.symbol === symbol)!;
    if (!targets.has(symbol)) {
      sells.push({
        side: 'sell', client_id: `o${++orderSeq}`, symbol,
        qty: p.qty, max_slippage_bps: SLIPPAGE_BPS,
      });
    } else if (positionValue(symbol, account) > TRIM_ABOVE * equity) {
      // Trim an overweight winner back toward the target weight.
      const excess = 1 - (weightCap * equity) / positionValue(symbol, account);
      const qty = (BigInt(p.qty) * BigInt(Math.floor(excess * 10000))) / 10000n;
      if (qty > 0n) {
        sells.push({
          side: 'sell', client_id: `o${++orderSeq}`, symbol,
          qty: String(qty), max_slippage_bps: SLIPPAGE_BPS,
        });
      }
    }
  }
  if (sells.length > 0) {
    pendingBuys = targets;
    return sells;
  }
  if (bar > LAST_BUY_BAR) return [];
  return buyOrders(targets, account);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    hello = msg as Hello;
    for (const s of hello.symbols) scales.set(s.symbol, { price: s.price_scale, qty: s.qty_scale });
  } else if (msg.type === 'batch') {
    const batch = msg as Batch;
    for (const b of batch.bars) {
      const s = scales.get(b.symbol);
      if (!s) continue;
      const list = closes.get(b.symbol) ?? [];
      list.push(Number(BigInt(b.c)) / 10 ** s.price);
      closes.set(b.symbol, list);
    }
    filledTrades += batch.fills.filter((f) => f.status === 'filled').length;
    const orders = decide(batch).slice(0, hello!.caps.max_orders_per_bar);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
