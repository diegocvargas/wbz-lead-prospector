# ADR-0016: Gamification rules

**Status:** Accepted
**Date:** 2027-01-01

## Context
M6 makes prospecting more engaging for the one person who runs the app. Diego asked for it to follow published references instead of a detailed brief. What they say:

- Narrow goals push people to game the number and neglect everything else ([Goals Gone Wild](https://www.hks.harvard.edu/publications/goals-gone-wild-systematic-side-effects-overprescribing-goal-setting)). Here, points for sending would work against the 20 emails a day and the human review.
- Rewarding only closed deals discourages the work that leads to them, and targets that are too high put beginners off ([HubSpot](https://blog.hubspot.com/sales/gamification-pitfalls-to-avoid-at-all-costs)).
- Duolingo saw more people keep coming back once the streak needed one lesson instead of the whole daily goal ([Duolingo](https://blog.duolingo.com/improving-the-streak)).
- A meta-analysis of gamified learning found small positive effects, weaker for motivation in the stricter studies ([Sailer & Homner](https://link.springer.com/article/10.1007/s10648-019-09498-w)). So this is a light layer that can be turned off.

## Decision
- **Results weigh most:** replied 10, qualified 30, call booked 50, proposal 60, won 200. Once per lead, skipped stages included. A lead moved back gives the points back. Lost or opted out keeps what was reached, so an opt-out never costs anything.
- **Habits weigh little and are capped per day:** draft reviewed 2, conversation answered 3, call outcome recorded 5, opt-out recorded 2. Approving, rejecting and regenerating pay the same, and so do a call that happened and a no-show.
- **Sending is worth nothing**, by email or by hand.
- **Weekly, not daily:** a goal of 100 points and three missions. The goal can be reached by habits alone or with one call booked.
- **The streak is easier than the goal:** a week counts from 20 points, and one week off does not end it.
- **No leaderboard:** there is one operator. The comparison is with your own earlier weeks.
- **Nothing is stored.** Everything is computed from `stage_events` and the audit log on request. Rules, levels and badges are data in `gamification` (`packages/core/src/progress-config.ts`).

## Consequences
- No migration, and the history before M6 already counts.
- Changing a rule changes the past too: level and badges can move.
- Deleting a lead (LGPD) removes the points of its results.
- The point values are a first guess. Review them after a month of real use.
