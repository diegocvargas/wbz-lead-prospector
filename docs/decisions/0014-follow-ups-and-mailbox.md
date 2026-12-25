# ADR-0014: Follow-ups are drafts, and replies are read over IMAP

**Status:** Accepted. Which mailbox to use is Diego's choice (ADR-0007)
**Date:** 2026-12-25
**Deciders:** Diego (the sequence is in CLAUDE.md), details proposed here

## Context
The spec wants up to two follow-ups (day 4 and day 10) that stop on a reply, a bounce or an opt-out. A follow-up to someone who already answered is the worst mistake this system can make, and until now replies were marked by hand.

## Decision
**Follow-ups go through the approval queue** like the first message. The clock only asks for a draft when it is due (`outreach.followUps.days`, and never less than `minGapDays` after the previous message). The screen shows what the lead already got. An email follow-up goes out in the same thread, as a reply to the first one. The sequence state is computed from messages and drafts, so there is no second truth to keep in step.

**Replies are read from the sending mailbox over IMAP**, every 5 minutes, if `IMAP_URL` is set:
- Read-only. Nothing is marked as read, moved or deleted, and no text is stored: the conversation stays in your mailbox.
- A message is matched by the ids it answers, or by the sender's address.
- A clear request to stop opts the lead out, both the address we wrote to and the one that answered. An unclear one counts as a reply, and the notification tells you to look.
- A permanent delivery failure marks the bounce. Out-of-office answers and delays change nothing.
- Three failed reads in a row send you a notification.

Without `IMAP_URL` you mark replies and bounces in the Outbox, and each follow-up reminds you to look first.

**New dependency: `imapflow`** (MIT, by the author of Nodemailer, which we already use). IMAP with TLS, encodings and message parts is not something to write by hand. It runs on Node and on Workers (`nodejs_compat`, implicit TLS on port 993). Alternatives: provider APIs (Gmail, Microsoft) would tie the app to one mailbox; an inbound webhook service would be one more place where replies go.

## Consequences
- The mailbox password can read all of that mailbox. Use one only for prospecting, never a personal one.
- An answer sent from another address, with nothing quoted, is not recognised.
