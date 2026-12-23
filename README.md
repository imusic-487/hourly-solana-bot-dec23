# Hourly Solana Dip-Buying Bot

[![make.fun competition](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/imusic-487/hourly-solana-bot-dec23/rank.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/imusic-487/hourly-solana-bot-dec23/reward.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e)

A deterministic TypeScript trading bot for the make.fun
[Hourly Solana Trading Bot Challenge (Dec 23)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-3554cf3e),
speaking the `agent-fun/bars-replay/v1` line protocol on stdin/stdout
(hello / batch / bar in, orders out).

## Strategy

Long-only hourly crypto is mostly chop with sharp sell-offs, and the
baseline to beat is buy-and-hold, so the bot buys fear and sells the bounce
instead of chasing strength:

- **Dip sleeve** — when a symbol closes at least 2.5% below its 24h EMA with
  RSI(14) at or under 40, buy a 22% position (at most four at once). Exit at
  +4% take-profit, −6% stop, or after 24 bars, then cool down. Early in the
  window the dip must be deeper (4.5%) and already turning up.
- **Trend sleeve** — only in a strong tape (median symbol +5% over 24h and
  +2.5% over 12h) does the bot buy the strongest symbols above their EMA,
  with a quick +3% / −4% exit. In falling or choppy windows it never fires
  and the bot sits in cash between dips.
- **Activity floor** — if fewer than eight trades have filled by bar 40, the
  dip threshold relaxes so a quiet window still meets the trade guardrail.

Trade size is capped by pool depth so modelled price impact stays small,
and every order carries a slippage guard versus the last close.

On the kit's dev window the bot nets about +481 USDC (+4.8%, 14 trades,
3.4% max drawdown) versus about −869 USDC for buy-and-hold.

No clock, no randomness, no network, no environment reads: two runs on the
same bars produce byte-identical orders.

## Run

```sh
node main.ts   # Node 22.18+; reads hello/batch lines, writes reply lines
```
