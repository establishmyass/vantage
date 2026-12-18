---
name: trading-with-guardrails
description: "Research, place and manage stock trades through the trading add-on with written rules, position limits and a journal. Use for anything involving buying or selling securities."
---

# Trading with guardrails

Trading loses money by default. This skill keeps losses small and every decision on the record.

## Before any trade

1. **Check the mode.** Paper trading uses play money and is the default. Live trading uses real money: only when the user has turned it on and asked for live trades.
2. **Load the rules** from memory, or ask the user for them once and save them: maximum share of the account per position (default 5%), maximum loss per trade (default 1% of the account), the markets and instruments allowed, and a daily loss at which trading stops (default 3%).
3. **Write the thesis** in the journal, `trading/journal.md` in the workspace: why this trade, entry, exit target, stop level, size, and what would prove it wrong. No thesis, no trade.

## Placing a trade

- Size it from the stop: shares = (account × max loss per trade) ÷ (entry − stop). Round down.
- Use limit orders, not market orders, outside the most liquid stocks.
- Set the stop at the same time as the entry.
- With real money, ask with `ask_user` before every order, showing the order exactly, unless the user has given standing permission for this strategy.

## After

- Log the fill, then the exit and the result, in the journal.
- Each week: win rate, average win against average loss, and whether the rules were kept. Tell the user with `notify_user` if a rule was broken or the daily loss limit was hit.
- Turn lessons into memory with `memory_save`.

## Never

- Average down on a losing position without a new thesis.
- Trade on a single unverified headline.
- Use margin, options or short selling unless the user's rules allow it.
