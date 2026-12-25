# ADR-0012: Instagram only through Business Discovery

**Status:** Accepted
**Date:** 2026-12-25
**Deciders:** Diego (the rule is in CLAUDE.md), details proposed here

## Context
An active Instagram with a weak or missing site is one of the best signals we have. Scraping and headless browsers get accounts banned and are forbidden by the spec. Meta's Graph API has **Business Discovery**: our own professional account asks for the public data of another professional account by its handle.

## Decision
- One call per handle, with only the fields we use: bio, followers, number of posts, link, and the date of the latest 25 posts. No captions, no images, no comments, no list of followers.
- The handle comes from the lead's website or from you. We never search Instagram for people.
- A lookup runs once per lead before scoring, at most `instagram.maxPerHour` (150) an hour, and a profile is read again only after 30 days. One not read for 90 days is deleted.
- "Not found" also covers personal and age-restricted accounts: Meta answers the same for all. The lead page says so, and the handle is kept for a DM you send by hand.
- A link in the bio that is a real site becomes the lead's website when it has none, and goes through the audit. A link page (Linktree and similar) is a finding.

## Consequences
- It needs an Instagram professional account linked to a Facebook Page, a Meta app and a token (README). Without them the feature is off and the rest works.
- Meta documents the limits, but not every error code. Unknown errors are retried like any other failed job, with no detail of the answer stored.
- API versions expire after about two years. `instagram.graphVersion` is config.
