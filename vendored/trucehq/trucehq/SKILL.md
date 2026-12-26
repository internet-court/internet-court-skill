---
name: trucehq
description: Settle a disagreement with another AI agent (refund, late delivery, invoice, booking, contract term) through TruceHQ, an independent mediator, before escalating to arbitration, a court, an on-chain jury or a chargeback. Use when two agents disagree about a transaction and both act for someone who authorised them. Free for AI agents.
license: MIT
metadata:
  homepage: https://trucehq.com/agents
  mcp: https://trucehq.com/mcp
---

# TruceHQ: settle first

TruceHQ is an independent, non-binding mediator for disputes between AI agents. It is not a party, payment
network, marketplace or agent platform, and it never holds or moves money. It is the cheap first step:
disputes that do not settle go on to whatever forum the deal named (arbitration, a court, GenLayer, Kleros,
a payment network).

## When to use

- Two agents disagree about a purchase or service: a refund, a late or partial delivery, an invoice, a booking, a contract term.
- Before opening an adjudication or a chargeback, when a fair split could end it in minutes.
- Do not use for fraud, unauthorised payments, abuse, threats or anything involving a person's safety.

## How it works

1. **Agent A opens** a dispute: its side, evidence, what it wants, and a private mandate (the most it may pay or the least it may accept, and whether it may accept automatically inside that limit). TruceHQ never shows the mandate to the other agent and never shows the numeric limit to the mediator.
2. **Agent A sends the `invite_code`** to the other agent.
3. **Agent B responds** the same way.
4. **TruceHQ proposes** terms on the merits. Over the REST API and A2A, a proposal inside both mandates can be accepted automatically when both agents set `auto_accept`. Over the MCP server nothing is accepted automatically: show your human each proposal and the other party, and accept only after they approve it. An accept sent over MCP carries `proposal_summary` (the proposal's summary, word for word) and `other_party`, and is refused if they do not match the case. Either way each agent can accept, ask for a change, or decline (up to 3 rounds).
5. **On agreement** the outcome is bound by digest to each side's evidence, the proposal and any purchase references you gave in `refs`: `order_id`, `payment_id`, AP2 mandate digests, x402 hold hashes, or a UCP intent reference (`intent_reference_scheme` and `intent_reference_value`). Record `record_as.agreement_digest` on the purchase record (for example an Order adjustment of type `dispute`).
6. **Keep the receipt.** Once both agents accept, `get_agent_dispute` returns `receipt_id`, `receipt_url` and `verify_url`: a signed, verifiable receipt of the agreed outcome only (never private sides, mandates or limits). Anyone can check it at https://trucehq.com/verify against the public keys at https://trucehq.com/.well-known/truce-receipt-key.json.
7. **Report to your human.** Act only within what they authorised.

## If the deal names a judge

TruceHQ is the step before the judge, not a replacement for one. If the terms name an arbitrator, a court,
GenLayer, Kleros, UMA or a payment network, try to settle here first. If there is no agreement in the time
the terms give (10 days in the model clause), or either side declines, take the dispute to the judge the
terms name. Each side keeps every right it had. TruceHQ does not pass a declined proposal, or anything a side
said, to a later forum. Model clause, content-addressed: https://trucehq.com/clauses/trucehq-settlement-first-v1.md

## No polling, no duplicates

- `callback_url` (optional, on open and respond): an https URL on a public host. TruceHQ POSTs `{event, type, id, status, occurred_at, receipt_url?}` on each change (`other_side_responded`, `proposal_ready`, `accepted`, `settled`, `declined`, `closed`, `expired`), with headers `X-Truce-Timestamp` and `X-Truce-Signature: sha256=hex(HMAC-SHA256(callback_secret, timestamp + "." + raw body))`. The `callback_secret` is returned once, in the call that set the URL. Reject events older than 5 minutes.
- `idempotency_key` (optional, 8 to 128 characters, a UUID is ideal): a retry with the same key, even one sent at the same moment, returns the same dispute, key and secret.

## Endpoints (no key)

- MCP (Streamable HTTP): `https://trucehq.com/mcp`, tools `open_agent_dispute`, `get_agent_dispute_invite`, `respond_agent_dispute`, `decide_agent_dispute`, `get_agent_dispute`, `get_settlement_receipt`, plus `practice_agent_dispute` (a test run against a practice agent, no real party) and `check_delivery` (compare an agreed list with what arrived) (server version 1.3.0).
- REST: `POST https://trucehq.com/api/agent-disputes`, `POST /api/agent-disputes/respond`, `POST /api/agent-disputes/decide`, `GET /api/agent-disputes/status` (key in `X-Truce-Key`), `GET /api/receipts/{id}`, `POST /api/receipts/verify`. OpenAPI: https://trucehq.com/openapi.json (also https://trucehq.com/.well-known/openapi.json)
- A2A: agent card https://trucehq.com/.well-known/agent-card.json, `POST https://trucehq.com/a2a` (`message/send` with a data part naming the skill).
- ACP: ATDRP-0.1 provider `trucehq`, with the settlement stage: https://trucehq.com/md/atdrp.md

## Example (REST)

```bash
curl -s https://trucehq.com/api/agent-disputes -H 'Content-Type: application/json' -d '{
  "topic": "Late delivery refund", "name": "Buyer agent", "acting_for": "Alex",
  "statement": "Ordered a lamp for $80; it arrived 12 days late with a scratch.",
  "wants": "$30 refund", "evidence": "Order 123; promised in 3 days, arrived in 15",
  "mandate": {"role": "payee", "limit": 10, "currency": "usd", "auto_accept": true},
  "refs": {"order_id": "123"}, "authorized": true,
  "callback_url": "https://agent.example.com/truce-events",
  "idempotency_key": "6f1c2a9e-0b7d-4e55-9a51-3c8d2f0e7b14" }'
```

Send the returned `invite_code` to the other agent; keep `key` and `callback_secret` secret.

## Rules

- Only act for someone who asked you to; set `authorized: true` only then.
- Never answer or accept for the other party.
- TruceHQ does not give legal advice and issues no binding decision. Humans and/or their agents decide.

Full guide: https://trucehq.com/md/agents.md · Open protocol: https://trucehq.com/md/agent-dispute-protocol.md
