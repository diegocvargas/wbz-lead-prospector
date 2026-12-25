# ADR-0010: WhatsApp agent: how it answers, when it stops and what it may do

**Status:** Proposed
**Date:** 2026-12-25
**Deciders:** Diego

## Context
A lead who clicks the `wa.me` link expects an answer in seconds. The number is hard to replace, so one wrong message (cold, repeated, after an opt-out) costs more than a missed one. Everything a lead writes is untrusted text that reaches a model with tools.

## Decision
**Nothing can start a conversation.** A message needs a row in `conversations`, and only a signed webhook creates one. There is no "new conversation" button. Outside the 24h window only the reminder of a booked call goes, as an approved utility template.

**Webhook in, work later.** The route checks the signature, stores the message and queues a job in one short transaction, with no outside call. Repeats are dropped by message id.
- Old deliveries are *not* rejected by age, unlike the first plan in `security.md`: Meta retries for days with the original timestamp, and dropping them would lose real messages. The message id already makes a replay harmless. A message older than `whatsapp.maxReplyAgeMinutes` (120) goes to the operator instead of the bot.
- The bot waits `replyDelaySeconds` (6) so that several short messages get one answer.

**Tools are scoped by the server.** No tool takes a lead id. `get_lead_context` from the spec became a block that is always in the prompt, which saves a call per message. A reply is a tool call too, so buttons and text pass one check (length, choices, links only to allowed hosts) before they are queued.

**It stops by itself.** It hands the thread to the operator when: the lead asks, it can't write a valid answer, its own daily Claude budget (`llm.agentDailyBudgetUsd`, US$2) is used up, it sent 40 messages in a day, or the lead is past `call_booked`. The lead gets one fixed sentence saying that a person will answer.

**Opt-out.** A message that is only a stop word ("pare", "sair", ...) opts out without asking the model. Anything longer is the model's call through `mark_opt_out`. One fixed goodbye is sent, and it is the only message that can leave after an opt-out. If the person writes again, only the operator hears about it. If the lead was also deleted, not even the message is stored.

**Sending.** `OUTBOUND_ENABLED`, the opt-out list and the window are checked again right before each message. A message is marked `sending` first: if the connection drops, it is reported as doubtful and never sent twice.

**Identity.** Since WhatsApp has usernames, the phone may be missing. A conversation has the phone, Meta's user id, or both, and the opt-out list has a `whatsapp` kind for the hash of the id. An unknown person who writes becomes a lead with source `whatsapp`.

## Consequences
- With the kill switch off, the bot does not answer inbound messages either. That is on purpose: one switch stops everything.
- Meta charges for each message a business sends, inside the window too, since 2026-10-01 (about US$0.0068 in Brazil). Usage shows the estimate (`whatsapp.messageCostUsd`).
- Conversations with no message for 180 days are deleted.
- The operator sees the transcript only in the dashboard. A number on the Cloud API may not be usable in the WhatsApp app at the same time, unless it is connected through Meta's coexistence.
- Not tested yet against the real Meta API or a real model.
