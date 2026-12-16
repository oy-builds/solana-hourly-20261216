[![make.fun](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-cf30086b)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/oy-builds/solana-hourly-20261216/rank.svg)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-cf30086b)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/oy-builds/solana-hourly-20261216/reward.svg)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-cf30086b)

# Solana Hourly — Basket, Concentrate, or Cash

A deterministic trading bot for the make.fun `solana-bars-1h` replay
(72 hourly bars, 7 Solana assets, long-only, 25% max weight per name,
scored on net PnL against a buy-and-hold baseline).

## Strategy

Backtests on the kit's dev window and on synthetic correlated regimes
showed two failure modes to avoid: waiting for a trend signal before
first buying loses heavily to buy-and-hold in an immediate uptrend, and
rotating often bleeds fees, slippage, and pool impact. The bot is
therefore asymmetric:

1. **Opening basket** — on the first tradable bar, deploy 85% of equity
   equally across the whole universe, keeping 15% cash for top-ups.
2. **Regime rotation every 18 bars** (from bar 12), gauged by the median
   12-bar return across the universe:
   - median below −0.6%: sell everything and sit in cash until the
     median recovers above +0.2%;
   - median above +0.6%: concentrate into the top 4 names by
     multi-horizon (6/12/24-bar) momentum with a mild volatility
     penalty, 24% each, with hysteresis so a held name near the cutoff
     is not churned for noise;
   - in between: hold an equal basket of names not in a clear downtrend
     (12-bar return above −2%).
3. **Late-window discipline** — no new buys after bar 60 (a late rotation
   cannot earn back its round-trip cost); overweight positions (>27%)
   are trimmed back toward target.

Orders decided on a bar fill at the next bar's open; sell proceeds never
fund buys in the same reply, so dependent buys are queued for the
following bar. The bot speaks the `agent-fun/bars-replay/v1` line
protocol directly (no dependencies), reads no clock, environment, or
randomness, and produces byte-identical replies across runs.

## Run

```sh
node main.ts   # Node 22.18+; reads hello/batch lines on stdin, replies on stdout
```

## License

MIT — see `LICENSE`.
