# Tokenized Stock Trading Bot

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Andysyahputra/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

Entry for the [make.fun bounty "Race a tokenized stock trading bot live for 24 hours"](https://make.fun/bounty/stocks-race-24h-20261202-0400).

The bot trades tokenized US stocks on Solana — NVDAX and TSLAX — against USDC, minute by minute, with paper money only. It starts with $1,000 of play capital and never touches real funds.

How it works: the bot watches for hourly breakouts. When a stock's close pushes above its two-hour high and the move holds for five minutes, it starts building a position in five equal staged buys, one per minute, so the entry is accumulated gradually rather than placed all at once. QQQX and SPYX are watched as market breadth filters but never traded. Exits are disciplined: a fixed stop below the entry cost, a trailing exit once the move has run up, and a time-based wind-down so nothing is left hanging at the end of the window.

On the local grade of the published 24-hour dev window, the bot finished with a net PnL of +$4.54 across 29 trades, a win rate of 0.50 and a maximum drawdown of 0.69%.
