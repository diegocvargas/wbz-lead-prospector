# ADR-0009: Connection to the CRM (wbzcrm)

**Status:** Proposed
**Date:** 2026-12-25
**Deciders:** Diego

## Context
Once a lead answers, the sale is worked in the CRM, a separate Laravel app with its own database. The two need the same leads, the same stage and, above all, the same opt-outs. The CRM's API is the contract (`docs/api.md` and `docs/openapi.yaml` in the wbzcrm repository).

## Decision
**Which leads go.** Those that reach `replied` or later, and any the operator sends by hand. A business that never answered has no reason to be in a second database (LGPD, data minimisation). `lost` goes only if the CRM already has the lead.

**How they go.** A sweep every minute compares each lead's last change with the version already queued in `crm_links` and queues a `crm_push` job. The alternative, a call from every service that changes a lead, is faster by seconds and easy to forget in new code. A push sends the lead as it is at that moment, so a retry never sends old data.

**What goes.** Company, contacts, scores, findings and the source of each field. Not sent: a phone or website known only from Google Places (ADR-0004: we may keep those for 30 days, and the CRM would keep them), the Google rating, and the written reason of the score, which can quote it.

**Who decides the stage.** The Prospector until the proposal, the CRM after it. A deal moved in the CRM moves the lead, backwards too. Each change carries its time, and an older or repeated one is ignored.

**Webhooks are applied at once,** in one short transaction, before answering. Applying one twice changes nothing, so there is no table of deliveries, and a failure is retried by the CRM. The WhatsApp webhook (M4) will queue its work instead, because it calls Claude.

**Opt-outs, from here to there.** A `crm_opt_out` job per lead the CRM has, retried for about 4 days. It also runs when the lead is deleted here with "add to opt-outs".

**Opt-outs, from there to here.** By webhook, and by reading `GET /suppressions` every 10 minutes, which also covers clients the Prospector never sent. The CRM shares plain SHA-256 hashes. A phone's can be reversed by trying every number, so they are keyed with `SUPPRESSION_SECRET` before being stored, and every check looks for both forms of a value (`suppressionHashes`).

**Erasure.** `client.anonymized` deletes the lead here without asking, because LGPD (art. 18, §6) requires passing an erasure on. The opt-out hashes stay.

**Merged duplicates** keep the CRM's reference (`crm_links.external_ref`), so a lead can have more than one.

## Consequences
- **Erasure depends on the webhook.** The CRM's API does not say that a client was anonymized, so without `CRM_WEBHOOK_SECRET`, or after the CRM gives up (8 attempts, about 11 hours), the lead stays here as opted out. The CRM lists failed deliveries, with a retry button.
- An opt-out whose webhook was lost is found through the hash list, or by asking about each deal reported as lost. It is missed only if the client shares no value with the lead and its deal was already closed.
- A change takes up to a minute to reach the CRM.
- **Known gap:** an opt-out here of a business the CRM has only as a client added by hand does not reach the CRM, because its API has no way to receive hashes. It would need a `POST /suppressions` there.
- Deleting a lead here does not erase the CRM's copy. It has to be anonymized there; the delete form says so.
- Changing a lead's stage here after the proposal is overwritten by the next move in the CRM.
- The CRM's timeline gets stages, not conversation summaries. `POST /leads/{ref}/events` is left for M4, when there are summaries to send.
