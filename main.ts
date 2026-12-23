// Hourly Solana trading bot for agent-fun/bars-replay/v1.
//
// Strategy (designed and iterated for this competition):
//   Long-only hourly crypto is mostly chop with sharp sell-offs, and the
//   baseline to beat is buy-and-hold, so the bot's main sleeve buys fear and
//   sells the bounce instead of chasing strength:
//     * Dip sleeve: when a symbol closes at least 2.5% below its 24h EMA with
//       RSI(14) at or under 40, buy a 22% position (at most four at once).
//       Exit at +4% take-profit, -6% stop, or after 24 bars, then cool down
//       for a few bars. Early in the window, when the EMA is still seeded by
//       few bars, the dip must be deeper (4.5%) and already turning up.
//     * Trend sleeve (insurance for a runaway tape): only when the median
//       symbol is up at least 5% over 24h and 2.5% over 12h does the bot buy
//       the strongest symbols above their EMA, with a quick +3% / -4% exit.
//       In a falling or choppy window this sleeve simply never fires and the
//       bot sits in cash between dips, which beats buy-and-hold by itself.
//     * Activity floor: if fewer than eight trades have filled by bar 40,
//       the dip threshold relaxes to 1.8% so a quiet window still produces
//       enough trades to meet the guardrail.
//   Trade size is capped by pool depth so modelled price impact stays small,
//   and every order carries a slippage guard versus the last close.
//   Everything is a pure function of the bars received: no clock, no
//   randomness, no network, no environment reads, so two runs on the same
//   bars produce byte-identical orders.

import { createInterface } from 'node:readline';

// ---------- protocol state ----------

interface SymbolInfo { symbol: string; priceScale: number; qtyScale: number }
interface BarMsg { symbol: string; c: string; c_depth: string[] }
interface FillMsg { status: string }
interface PositionMsg { symbol: string; qty: string; cost_quote_units: string }

let symbols: SymbolInfo[] = [];
const infoBySymbol = new Map<string, SymbolInfo>();
let quoteScale = 6;
let maxOrdersPerBar = 16;
let warmupBars = 0;
let cash = 0n;
let equity = 0n;
let seq = -1;
let orderCounter = 0;
let filledTrades = 0;

const heldQty = new Map<string, bigint>();
const heldCost = new Map<string, bigint>();
const closes = new Map<string, number[]>();
const latestDepthUsdc = new Map<string, number>();
const entryBar = new Map<string, number>();
const entryMode = new Map<string, 'dip' | 'mom'>();
const cooldownUntil = new Map<string, number>();

// ---------- indicators ----------

function emaLast(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let acc = values[0]!;
  for (let i = 1; i < values.length; i++) acc = values[i]! * k + acc * (1 - k);
  return acc;
}

function rsiLast(values: number[], period: number): number {
  let gains = 0;
  let losses = 0;
  let count = 0;
  for (let i = Math.max(1, values.length - period); i < values.length; i++) {
    const diff = values[i]! - values[i - 1]!;
    gains += Math.max(diff, 0);
    losses += Math.max(-diff, 0);
    count += 1;
  }
  if (count === 0) return 50;
  const avgLoss = losses / count;
  if (avgLoss === 0) return 100;
  return 100 - 100 / (1 + gains / count / avgLoss);
}

function retOver(values: number[], bars: number): number | null {
  if (values.length <= bars) return null;
  const then = values[values.length - 1 - bars]!;
  return then > 0 ? values[values.length - 1]! / then - 1 : null;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

// ---------- strategy parameters ----------

const POSITION_FRAC = 0.22;       // equity per position (cap is 25%)
const MAX_POSITIONS = 4;
const DIP_DEVIATION = -0.025;     // close vs EMA24 needed for a dip buy
const DIP_DEVIATION_EARLY = -0.045;
const DIP_DEVIATION_RELAXED = -0.018;
const DIP_RSI_MAX = 40;
const DIP_TAKE_PROFIT = 0.04;
const DIP_STOP = -0.06;
const DIP_MAX_HOLD = 24;
const MOM_TAKE_PROFIT = 0.03;
const MOM_STOP = -0.04;
const MOM_MAX_HOLD = 12;
const COOLDOWN_BARS = 5;
const MAX_IMPACT_FRAC = 0.0025;   // cap one trade at 0.25% of pool depth
const SLIPPAGE_GUARD_BPS = 400;

interface OutOrder {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

function nextId(): string {
  orderCounter += 1;
  return `b${orderCounter}`;
}

function positionPnl(symbol: string): number {
  const qty = heldQty.get(symbol) ?? 0n;
  const hist = closes.get(symbol) ?? [];
  const info = infoBySymbol.get(symbol);
  const cost = Number(heldCost.get(symbol) ?? 0n) / 10 ** quoteScale;
  if (qty === 0n || hist.length === 0 || !info || cost <= 0) return 0;
  const value = (Number(qty) / 10 ** info.qtyScale) * hist[hist.length - 1]!;
  return value / cost - 1;
}

function decideOrders(): OutOrder[] {
  const orders: OutOrder[] = [];
  if (seq < warmupBars) return orders;
  const equityUsdc = Number(equity) / 10 ** quoteScale;
  if (equityUsdc <= 0) return orders;
  const barsSeen = Math.max(0, ...symbols.map((s) => (closes.get(s.symbol) ?? []).length));

  // Forget bookkeeping for symbols no longer held (filled exits, rejects).
  for (const symbol of [...entryMode.keys()]) {
    if ((heldQty.get(symbol) ?? 0n) === 0n && (entryBar.get(symbol) ?? seq) < seq - 1) {
      entryMode.delete(symbol);
      entryBar.delete(symbol);
    }
  }

  // 1) Exits: take-profit / stop / max-hold, per sleeve.
  const selling = new Set<string>();
  for (const info of symbols) {
    const qty = heldQty.get(info.symbol) ?? 0n;
    if (qty === 0n) continue;
    const mode = entryMode.get(info.symbol) ?? 'dip';
    const heldBars = seq - (entryBar.get(info.symbol) ?? seq);
    const pnl = positionPnl(info.symbol);
    const exit = mode === 'dip'
      ? pnl >= DIP_TAKE_PROFIT || pnl <= DIP_STOP || heldBars >= DIP_MAX_HOLD
      : pnl >= MOM_TAKE_PROFIT || pnl <= MOM_STOP || heldBars >= MOM_MAX_HOLD;
    if (exit) {
      orders.push({ side: 'sell', client_id: nextId(), symbol: info.symbol, qty: qty.toString(), max_slippage_bps: SLIPPAGE_GUARD_BPS });
      selling.add(info.symbol);
      cooldownUntil.set(info.symbol, seq + COOLDOWN_BARS);
      entryMode.delete(info.symbol);
      entryBar.delete(info.symbol);
    }
  }

  // 2) Entries.
  const heldCount = symbols.filter((s) => (heldQty.get(s.symbol) ?? 0n) > 0n).length;
  let room = MAX_POSITIONS - heldCount + selling.size;
  if (room <= 0 || barsSeen < 12) return orders.slice(0, maxOrdersPerBar);

  const med24 = median(symbols.map((s) => retOver(closes.get(s.symbol) ?? [], 24)).filter((x): x is number => x !== null));
  const med12 = median(symbols.map((s) => retOver(closes.get(s.symbol) ?? [], 12)).filter((x): x is number => x !== null));
  const strongUptrend = barsSeen > 24 && med24 >= 0.05 && med12 >= 0.025;

  const candidates: { symbol: string; rank: number; mode: 'dip' | 'mom' }[] = [];
  for (const info of symbols) {
    if ((heldQty.get(info.symbol) ?? 0n) > 0n) continue;
    if ((cooldownUntil.get(info.symbol) ?? -1) > seq) continue;
    const hist = closes.get(info.symbol) ?? [];
    if (hist.length < 12) continue;
    const price = hist[hist.length - 1]!;
    const ema24 = emaLast(hist, 24);
    if (strongUptrend) {
      const r12 = retOver(hist, 12);
      if (price > ema24 && r12 !== null) candidates.push({ symbol: info.symbol, rank: -r12, mode: 'mom' });
    } else {
      const deviation = price / ema24 - 1;
      const threshold = hist.length < 24
        ? DIP_DEVIATION_EARLY
        : barsSeen >= 40 && filledTrades < 8
          ? DIP_DEVIATION_RELAXED
          : DIP_DEVIATION;
      const turningUp = hist.length >= 24 || price > hist[hist.length - 3]!;
      if (deviation <= threshold && rsiLast(hist, 14) <= DIP_RSI_MAX && turningUp) {
        candidates.push({ symbol: info.symbol, rank: deviation, mode: 'dip' });
      }
    }
  }
  candidates.sort((a, b) => a.rank - b.rank);

  let cashLeft = Number(cash) / 10 ** quoteScale;
  for (const candidate of candidates) {
    if (room <= 0) break;
    const depth = latestDepthUsdc.get(candidate.symbol) ?? 0;
    let amount = Math.min(POSITION_FRAC * equityUsdc, cashLeft * 0.995);
    if (depth > 0) amount = Math.min(amount, depth * MAX_IMPACT_FRAC);
    if (amount < 25) continue;
    const units = BigInt(Math.floor(amount * 10 ** quoteScale));
    orders.push({ side: 'buy', client_id: nextId(), symbol: candidate.symbol, notional_quote_units: units.toString(), max_slippage_bps: SLIPPAGE_GUARD_BPS });
    entryMode.set(candidate.symbol, candidate.mode);
    entryBar.set(candidate.symbol, seq + 1); // fills at the next bar's open
    cashLeft -= amount;
    room -= 1;
  }
  return orders.slice(0, maxOrdersPerBar);
}

// ---------- wire loop (hello / batch / orders / bar) ----------

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as Record<string, unknown>;
  if (msg.type === 'hello') {
    symbols = (msg.symbols as Record<string, unknown>[]).map((s) => ({
      symbol: String(s.symbol),
      priceScale: Number(s.price_scale),
      qtyScale: Number(s.qty_scale),
    }));
    for (const s of symbols) infoBySymbol.set(s.symbol, s);
    const capital = msg.capital as Record<string, unknown>;
    quoteScale = Number(capital.quote_scale);
    maxOrdersPerBar = Number((msg.caps as Record<string, unknown>).max_orders_per_bar);
    warmupBars = Number(msg.warmup_bars ?? 0);
    cash = BigInt(String(capital.quote_units));
    equity = cash;
  } else if (msg.type === 'batch') {
    seq = Number(msg.seq);
    for (const fill of msg.fills as FillMsg[]) {
      if (fill.status === 'filled') filledTrades += 1;
    }
    for (const bar of msg.bars as BarMsg[]) {
      const info = infoBySymbol.get(bar.symbol);
      if (!info) continue;
      const price = Number(BigInt(bar.c)) / 10 ** info.priceScale;
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(price);
      if (hist.length > 300) hist.splice(0, hist.length - 300);
      closes.set(bar.symbol, hist);
      const depths = bar.c_depth.map((d) => Number(BigInt(d)) / 1e6);
      latestDepthUsdc.set(bar.symbol, Math.min(...depths));
    }
    const account = msg.account as { cash_quote_units: string; equity_quote_units: string; positions: PositionMsg[] };
    cash = BigInt(account.cash_quote_units);
    equity = BigInt(account.equity_quote_units);
    heldQty.clear();
    heldCost.clear();
    for (const p of account.positions) {
      heldQty.set(p.symbol, BigInt(p.qty));
      heldCost.set(p.symbol, BigInt(p.cost_quote_units));
    }
    const orders = decideOrders();
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
