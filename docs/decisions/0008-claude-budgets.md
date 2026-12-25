# ADR-0008: Claude budgets in USD, checked before each call

**Status:** Proposed
**Date:** 2026-12-25
**Deciders:** Diego

## Context
The spec asks for a Claude cap per campaign and for the cost of every call to be logged. Not every call belongs to a campaign: manual leads, the assistant and re-scoring do not.

## Decision
- Prices per model are config (`llm.prices`). A model without a price cannot be called.
- Three caps, all checked **before** the call: the app's daily cap (`llm.dailyBudgetUsd`, default US$3), the assistant's share of it (US$1), and each campaign's cap (default US$5).
- Since M4 the WhatsApp agent has a fourth cap of its own (`llm.agentDailyBudgetUsd`, US$2), outside the daily one, so a day of drafting never silences the bot (ADR-0010).
- Every call, including one whose answer failed validation, is one row in `llm_calls` with tokens and cost. Daily totals are sums of that table. A campaign also keeps its running total (`campaigns.llm_cost_usd`), updated with the row.
- When the daily cap is reached, scoring falls back to the rules alone and drafts wait for the next day.

## Consequences
- The caps are soft by one call: a call's cost is only known afterwards, so the last call before the cap (or a few parallel ones) can pass it by cents. Set a hard monthly limit in the Anthropic Console as well.
- Changing a price affects new calls only.
- `llm_calls` stores no prompt or answer text, so it can be kept for good.
