# ADR-0015: How the metrics are counted

**Status:** Accepted
**Date:** 2026-12-25

## Decision
Everything is computed on request from sent messages and `stage_events`. Nothing is stored apart.

| Number | Definition |
| --- | --- |
| A lead in a period | Its **first** message went out in the period. What happened later counts, whenever it happened |
| Replied | It reached `replied` or a later stage after the first message. Skipped stages count as passed |
| Reply rate by channel, version and step | Per message. The reply belongs to the last message the lead had received |
| Reply rate by niche and campaign | Per lead |
| Cost per qualified lead | Claude + Google Places + WhatsApp messages spent in the period, divided by the leads that became `qualified` or better in it, including the ones who wrote first |
| Calls per week | By the day the call was booked, weeks from Monday in São Paulo, cancelled ones left out |

A rate over fewer than 20 is marked "few", on the screen and in the assistant's data, because one more answer changes it a lot.

## Consequences
- Costs are list prices: Google's free monthly allowance is not subtracted. Fixed costs (hosting, mailbox) and your time are not in.
- Google Places spend is kept per day from M5 on. What was spent before shows only in the campaign's total.
- Deleting a lead (LGPD) removes it from the metrics.
