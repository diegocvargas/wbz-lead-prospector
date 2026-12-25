# ADR-0011: Booking on Google Calendar or Cal.com

**Status:** Proposed. The provider is Diego's choice (`booking.provider`)
**Date:** 2026-12-25
**Deciders:** Diego

## Context
The agent offers times and books a 20-minute call. The spec leaves the provider open: the Google Calendar API or the Cal.com API.

## Options
| | Google Calendar | Cal.com |
| --- | --- | --- |
| Setup | OAuth client and `pnpm calendar:auth` once | API key and an event type |
| Free times | Our rules (`booking.weekdays`, hours, buffer) minus the calendar's busy times | Cal.com's own availability, then our rules |
| Meeting link | Google Meet, created with the event | What the event type says |
| Repeated creation | Impossible: the event id is ours | Possible after a lost connection. The call shows as failed and the operator is told to check |
| Extra service | None | One more account |

## Decision
Both are behind one interface (`services/calendar.ts`). **Google Calendar is the recommended one**: no extra account, and a retry can't create a second event.

- **The calendar is the source of truth for the time.** Upcoming calls are compared with it every 15 minutes and before each reminder, so a call moved or deleted there is followed here.
- **A time is held in `calls` first**, by a unique index on the start, and only then created in the calendar. Two leads can't get the same time.
- Moving keeps the same event. An opt-out or a deletion removes the event, through a job that retries.
- Reminders go 24h and 1h before. Inside the 24h window they are normal messages. Outside it they need `whatsapp.reminderTemplate`; without it, nothing is sent.

## Consequences
- While the Google consent screen is in "Testing", its tokens expire after 7 days. It has to be published (README).
- The app asks Google only for free/busy times and for events on calendars you own.
- Times are São Paulo time (UTC-3, no daylight saving).
