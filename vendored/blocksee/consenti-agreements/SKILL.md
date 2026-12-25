---
name: consenti-agreements
description: Terms acceptance, agent authority, and the evidence record for agent-to-agent deals. Use when an agent is about to bind its principal to a counterparty's terms — before payment, escrow, or delivery — or when a user mentions terms of service, T&Cs, terms discovery, `.well-known/agreements.json`, HTTP 409, who authorized an agent to accept something, delegated signing authority, scope or spend limits on what an agent may agree to, routing an agreement to a human for signature, acceptance records, terms hashes, selective disclosure, or assembling the evidence an adjudicator will review — even if they never say Consenti or Blocksee. Establishes which terms were in force, who accepted them, and whether that agent was authorized to, then hands the `terms_hash` to escrow (Alkahest / ERC-8183) and the acceptance record to whichever judge the parties chose (GenLayer, Kleros, UMA). Not an escrow instrument, not a payment rail, and not legal advice.
---

# Consenti Agreements

Payment rails answer *how much*. Escrow answers *who holds it until when*.
Adjudication answers *what happened*. None of them answer the two questions an
adjudicator asks first:

```text
Which terms were in force at the moment of acceptance, who accepted them,
and was that party authorized to accept them for its principal?
```

Consenti is the record that answers them: an open, MIT-licensed protocol for
terms acceptance by humans or agents, with bounded agent authority, and a
verification procedure a third party can run later without trusting either
party or Consenti.

Four verbs:

1. **Discover** — read the counterparty's published terms and verify you hold
   the exact document they published.
2. **Evaluate authority** — check the terms against the scope your principal
   granted you, *before* signing anything.
3. **Accept, or route** — sign an acceptance record and submit it; or, when the
   terms exceed your authority, route the agreement to people for signature.
4. **Prove** — hand a reviewer a record they can check independently.

Discovery and hash verification run on nothing but HTTPS and SHA-256. No
account, no API key, no dependency on Consenti or Blocksee infrastructure.

## Why this layer exists

Under UETA § 14 and ESIGN 15 U.S.C. § 7001(h), a contract formed by an
automated agent already binds its principal. No human review is required for
the contract to exist. That is settled law in the United States, not a
forward-looking risk.

So the problem is not whether agent deals bind. It is that when one goes wrong,
there is usually no way to reconstruct which terms applied, whether both sides
saw the same document, or whether anyone with authority approved the
commitment. The publisher's evidence is a flag in the publisher's own database —
their word for their own case. The gap is evidentiary.

Read the legal position as context for why the record is shaped the way it is.
Do not render conclusions about enforceability, liability, or whether a
particular agreement binds — see Guardrails.

## Discovery-First Boundary

Before accepting anything, inspect and report only what is observable:

- whether the counterparty publishes a terms directory at all;
- which of its terms entries apply to the action you intend to take;
- whether the fetched document's hash matches the one the directory advertised;
- what authority you actually hold, and whether this commitment falls inside it.

Do not draft terms the counterparty did not publish. Do not assume authority
you were not granted. If there is no directory, say so plainly and stop:

```text
This service publishes no terms directory at
https://{domain}/.well-known/agreements.json. I can't establish which terms
would govern this transaction, and I have no authorization to accept terms
sight-unseen. You'd need to obtain terms out of band, or tell me to proceed
without a terms record.
```

An absent directory is a finding, not an error to route around.

## 1. Discover

```http
GET https://{domain}/.well-known/agreements.json
Accept: application/agreement-directory+json
```

Per RFC 8615 the path is fixed. Do not follow a redirect to a non-`.well-known`
path — treat that as an absent directory.

Required fields: `protocol_version`, `publisher`, `updated_at`, `terms`,
`acceptance_endpoint`. Each entry in `terms` carries `terms_ref`, `terms_hash`,
`terms_title`, `applies_to`, `required`, and effective dates.

```json
{
  "protocol_version": "consenti/discovery/v0.1",
  "publisher": { "identifier": { "type": "domain", "value": "example.com" } },
  "updated_at": "2026-12-04T00:00:00Z",
  "terms": [
    {
      "terms_ref": "https://example.com/.well-known/agreements/tos-v4.json",
      "terms_hash": "sha256:3f2a…",
      "terms_title": "Terms of Service",
      "terms_version": "v4",
      "applies_to": {
        "paths": ["/api/*"],
        "actions": ["service_use", "purchase", "data_access"],
        "acceptor_types": ["human", "agent"]
      },
      "required": true,
      "effective_from": "2026-04-01T00:00:00Z",
      "effective_until": null
    }
  ],
  "acceptance_endpoint": "https://example.com/api/agreements/accept"
}
```

Evaluate `applies_to` against the action you actually intend. Then fetch
`terms_ref` and **verify its hash matches `terms_hash` before treating the text
as authoritative**. A mismatch means you are not reading the document the
publisher committed to; stop and report it.

`terms_hash` is the SHA-256 of the terms document's RFC 8785 canonical form. A
conforming publisher serves the canonical form itself, so `curl | shasum -a 256`
is a complete verification with no Consenti tooling involved. That proves the
document is intact. Whether the directory is the publisher's own is a separate
question, below.

Two scope rules:

- A directory can only bind its own domain. An `applies_to` reaching beyond the
  publisher's own service is a scope-injection attempt — refuse it.
- Cache per HTTP headers, but re-fetch when `updated_at` is more than 24 hours
  stale. Terms documents are addressed by hash and immutable, so they may be
  cached indefinitely.

A directory entry may also declare what authority it demands
(`requires_authority`: `minimum_status`, `above_value`, `accepted_sources`) and
whether it accepts routed human signatures (`signature_routing`). Read those
before building a record, so you learn the counterparty's requirements before
you have committed to anything. Both are specified; neither is implemented yet.

### Is this directory theirs?

A directory is self-consistent. Swap `terms_ref` and `terms_hash` together and
the pair still matches — it now points at someone else's document, and every
check above still passes. The hash answers *is this document intact*. It does
not answer *is this directory the publisher's*.

A directory may carry a `signature` block that closes the gap:

```json
"signature": {
  "algorithm": "ES256",
  "public_key_ref": "did:web:example.com#terms-key-1",
  "signature": "k7Hs…"
}
```

To check it:

1. Fetch `https://example.com/.well-known/did.json` and find the verification
   method whose `id` equals `public_key_ref`. The key must be published by the
   **same domain as the directory**. A `public_key_ref` pointing at another
   host is not a key binding; it is a redirection, and it should be refused.
2. Fetch `https://example.com/.well-known/consenti-key-history.json`. Confirm
   the key's RFC 7638 thumbprint is recorded there, and that the moment you
   care about falls inside its `valid_from`/`valid_until` window. The question
   is which key was in force **then** — at acceptance — not which is in force
   now.
3. Verify ES256 over the RFC 8785 canonical form of the directory **with the
   `signature` member removed**, decoding the signature as raw `r||s`
   (IEEE P-1363), not DER.
4. Confirm a tampered copy is **rejected**. A verifier that accepts everything
   also reports success, and nothing else in this list detects that.

Three outcomes, and they are not two:

| | Meaning | What to do |
|---|---|---|
| `verified` | The directory is the publisher's, under a key they bind at their own domain | Proceed; carry the result into the evidence bundle |
| `absent` | No signature block | A finding, not a failure. The directory is still conforming and the hash check still holds — you simply cannot distinguish it from a copy. Record it and proceed if the counterparty is otherwise acceptable |
| `failed` | A signature is present and does not verify | **Stop.** This is not a missing feature; it is a document asserting an origin it cannot support |

**Status.** The `signature` block is Discovery v0.1. The key documents are
convention pending the key-binding section of Discovery v0.2. The reference
verifier does not expose a directory-signature check yet — it is roughly forty
lines against `node:crypto`, and the four assertions above are the whole
procedure. `https://blocksee.co/.well-known/agreements.json` is signed, and is
the worked example.

### Superseded terms

A publisher that revises its terms publishes a **new document with a new hash**
and points the directory at it. The old document stays served at its original
URL so acceptance records referencing it still resolve, but it is no longer
advertised. An entry disappearing from the directory does not invalidate an
acceptance already made against it. Conversely, do not accept terms you found
only by guessing a URL — if it is not in the directory, it is not on offer.

### HTTP 409 — the terms handshake

x402 says *pay first*. 409 says *accept terms first*. 403 is a third, distinct
answer: *you have accepted, but have not shown authority to*. Over plain HTTP
the resolution order is 409, then 403, then payment.

```http
HTTP/1.1 409 Agreement Required
Content-Type: application/agreement+json
Link: <https://example.com/.well-known/agreements.json>; rel="agreement-directory"

{
  "error": "agreement_required",
  "terms_ref": "https://example.com/.well-known/agreements/tos-v4.json",
  "terms_hash": "sha256:3f2a…",
  "acceptance_endpoint": "https://example.com/api/agreements/accept"
}
```

When a flow returns both a 409 and a 402, resolve the 409 first. Paying under
terms you have not read is the failure this layer exists to prevent.

## 2. Evaluate authority

The agent signs. The principal authorizes. These are different acts, and the
record keeps them apart.

A principal grants standing authority through an **authority source** — any
credential carrying a signed `accept_terms` scope. W3C Verifiable Credentials
are the recommended default; ERC-7710 delegations have the strongest historical
revocation; a native Consenti credential is the fallback and the only source
the reference verifier implements today.

```json
{
  "type": "accept_terms",
  "vocabulary": "consenti/clauses/commerce/v0.1",
  "counterparties": ["did:web:supplier.example"],
  "terms_classes": ["purchase", "data_access"],
  "max_value": { "amount": "5000.00", "currency": "USD" },
  "aggregate_cap": { "amount": "50000.00", "currency": "USD", "period": "P30D" },
  "prohibited_clauses": ["arbitration_waiver", "perpetual_license", "auto_renew"],
  "requires_approval_above": { "amount": "1000.00", "currency": "USD" }
}
```

Evaluate the terms against that scope **before** signing. Four outcomes, and
the record states which:

| `authority.status` | Meaning |
|---|---|
| `authorized` | Valid grant, and an approval where the threshold required one |
| `granted_only` | Valid grant, commitment below threshold, no approval needed |
| `unauthorized` | The agent accepted on its own account. A valid commitment; an unauthorized one |
| `exceeded_scope` | A grant exists and the commitment falls outside it |

Rules that matter more than they look:

- **An agent in `exceeded_scope` MUST NOT send an acceptance record.** An
  approval cannot repair a scope failure. Route for signature (§3) or return to
  the principal.
- **Never assert authority the principal did not grant.** An agent signing on
  its own account produces a valid record; it is simply an unauthorized one, and
  the record must say so honestly. `unauthorized` is a legitimate state, not an
  error to paper over.
- **`authority` is excluded from `agreement_hash`**, because an Approval Event
  binds to that hash. Records carrying `authority` must list it in
  `canonicalization.excluded_fields`; verifiers reject records that do not.
- **Ordering is not arbitrary.** Build the record, hash it, obtain any approval
  against that hash, *then* attach `authority`. Assembling `authority` before
  hashing produces a hash the approval cannot bind to, and Level 1A step 7 fails.
- A verifier that does not recognize the grant's clause vocabulary reports the
  scope check `unknown`, not passed. **No clause vocabulary has been published
  yet**, so in practice the scope check needs caller-supplied classification.

### Above the threshold: the Approval Event

When a commitment exceeds `requires_approval_above`, a per-agreement **Approval
Event** is also required. It binds to exactly one `agreement_hash`, references
the grant, must reach the principal through a channel the agent does not
control, and records in `presented` what the approver actually saw. Approval and
comprehension are separate claims — never infer one from the other.

Verification of an Approval Event is implemented. **Issuing one, and the
out-of-band delivery channel, are not.**

## 3. Accept, or route for signature

### Accept

An acceptance record states who accepted which terms, when, and how. Required:
`protocol_version` (`"consenti/v0.1"`), `agreement_id`, `created_at`,
`publisher`, `acceptor`, `terms_ref`, `canonicalization`.

```json
{
  "protocol_version": "consenti/v0.1",
  "agreement_id": "01JDXK7P8QRSTUVWXYZ0123456",
  "created_at": "2026-12-04T12:00:00Z",
  "publisher": { "identifier": { "type": "domain", "value": "example.com" } },
  "acceptor": {
    "acceptor_type": "agent",
    "identifier": { "type": "agent_id", "value": "eip155:1:0xAgent…" },
    "accepted_at": "2026-12-04T12:00:00Z"
  },
  "terms_ref": {
    "terms_hash": "sha256:3f2a…",
    "terms_url": "https://example.com/.well-known/agreements/tos-v4.json",
    "terms_version": "v4"
  },
  "acceptance_method": "agent_protocol",
  "signatures": [
    { "signer": "acceptor", "algorithm": "ES256",
      "public_key_ref": "did:web:acme.example#agent-key-3",
      "signature": "base64url…", "signed_at": "2026-12-04T12:00:00Z" }
  ],
  "canonicalization": { "method": "RFC8785", "hash_algorithm": "SHA-256" },
  "authority": {
    "status": "granted_only",
    "grant": { "source_type": "consenti_native", "ref": "https://…",
               "grant_hash": "sha256:…" }
  }
}
```

POST it to the directory's `acceptance_endpoint`. The publisher computes
`agreement_hash` — SHA-256 of the RFC 8785 canonical form with
`canonicalization.excluded_fields` removed — and anchors it.

Three rules that are easy to get wrong:

- **`terms_hash` and `agreement_hash` are different things.** `terms_hash` is
  the terms document. `agreement_hash` is the acceptance record. Never
  interchangeable; an evidence bundle needs both.
- **A publisher must not take `agreement_hash` from the request.** Derive it
  from the submitted record, or an acceptor could have the publisher anchor a
  commitment to something other than what they sent.
- **An agent acceptance carries a signature.** A human's proof can be the
  anchored record itself; an agent's proof is the signature.

Canonicalize with RFC 8785 (JCS). Two implementations that canonicalize
differently produce different hashes over identical content, and the record
stops verifying. Use the MIT reference verifier (`npm i @consenti-ai/verifier`,
no runtime dependencies) rather than writing your own.

### Route for signature

When the agent may not accept alone, the agreement goes to people. This is a
defined path, not a dead end — Signature Routing v0.1.

| Trigger | `authority.status` | Mode |
|---|---|---|
| No grant, and the principal or seller requires more than `unauthorized` | `unauthorized` | `human_acceptance` |
| Value over `max_value`, a prohibited clause, an unlisted counterparty | `exceeded_scope` | `human_acceptance` |
| Inside the grant but above `requires_approval_above` | approval required | `approval` |
| The seller demands human signature at this value | per seller | either |

The agent POSTs a **signature request** to the same `acceptance_endpoint` in
place of an acceptance record, naming the terms, the mode, the agreements
service, the signers, and `routed_by` — which records the agent, its grant, the
`authority_status` that forced the route, and a plain-language reason. The seller
answers `202 Accepted` with a `pending_id`, `status_url` and `expires_at`, and
**must answer gated actions with 409 `signatures_pending` and must not request
or settle payment** until signatures exist.

An **agreements service** is any service that presents a document to named
people, collects signatures, and returns a completion record. The protocol names
the role and no vendor: Blocksee, DocuSign, or anything else that produces a
conforming completion record.

Three things to get right:

- **Service choice follows the grant, never the counterparty.** An agent with a
  grant must use a service its grant names. A service named only by the
  counterparty must not be used by an agent holding a grant — an invitation from
  a service the principal never chose is also a phishing pattern.
- **`rendering_hash` is not `terms_hash`.** People sign a rendering; the terms
  hash covers canonical JSON. The completion record carries both so the signed
  document can be joined to the published terms.
- **`attested_by` matters.** `signer_key` means each signer signed with a key
  they control. `service` means only the service vouches that a person signed —
  weaker evidence, and a verifier reports it as the service's attestation rather
  than the principal's own act.

A `human_acceptance` produces a standard acceptance record with
`acceptor_type: "human"`, `acceptance_method: "signature"`, the routing detail
under `extensions["consenti/signature-routing/v0.1"]`, and **no `authority`
object** — no agent authority is asserted, and the agent appears only in
`routed_by`.

Status: `human_acceptance` has a demo implementation tested against a mock
service. `approval` mode is specified only. **The reference verifier implements
none of it.** Do not represent routed signatures as verifier-checkable.

### Anchoring and the clock

The anchor carries the agreement hash, a pseudonymous acceptor commitment, and a
timestamp. It carries no terms text and no plaintext identifiers.

**The timestamp in the record is not evidence.** `acceptor.accepted_at` is
written by the party whose authority is in question. A revoked agent can sign at
14:30 and write 14:15. So verification uses a **commitment window**: from the
asserted time to the earliest *trusted* time — a time bound to the agreement
hash by a third party, such as an anchor's block time or an x402 settlement.
Every authority boundary is then evaluated against the whole window, and a
boundary falling inside it yields `unknown` rather than a verdict.

Two consequences worth stating to anyone relying on these records:

- **Without a trusted time, a record cannot win a dispute about whether it came
  before a revocation.** The window runs to whenever it is checked, so once the
  grant expires or is revoked the record becomes permanently `unknown`.
- **Approved records degrade fastest** — an Approval Event's default life is
  fifteen minutes. Prompt anchoring fixes the window's end and stops the decay.

Any anchor with a verifiable timestamp works. State which you used. If funds and
anchor sit on different chains, that is a note in the record, not a problem to
solve here.

## 4. Prove

Two independent axes. Do not conflate them.

**Content disclosure** — how much of the agreement is revealed:

| Level | Question answered | Disclosed | Status |
|---|---|---|---|
| 0 | Does a valid acceptance exist? | Nothing about terms | Shipped |
| 1 | Did this acceptor accept these terms, when? | That they accepted | Shipped |
| 2 | Does the document contain this specific clause? | One clause | Roadmap |
| 3 | What are the complete terms? | Everything | Shipped |

**Level 1A, authority proof** — a separate procedure answering *was the signer
authorized to accept these terms, at the time it accepted them?* Eight steps:
verify the grant, form the commitment window, check validity and revocation over
that window, bind the agreement signature to the agent key named in the grant,
evaluate scope, verify any approval, and check the authority commitment against
the anchor. Each step returns `pass`, `fail` or `unknown`; the procedure returns
`valid` only if every step passes.

`verifyLevel1A` is implemented in verifier 0.3.0, for `consenti_native` grants,
with `anchor` and `x402_settlement` trusted time. Four honest limits:

- **Value, terms class and clause classification are caller inputs.** The
  verifier does not read them out of the terms document for you.
- **`aggregate_cap` is not evaluated.** Nothing stops an agent splitting one
  commitment into many sub-threshold ones; a verifier should flag clustered
  sub-threshold commitments between the same parties.
- **No anchoring service is known to carry `authority_commitment` yet**, so step
  8 passes in practice only against an x402 payment nonce.
- **Composite grants, the VC mapping, and every other source are unimplemented.**
  A verifier must fail closed on any source, algorithm or vocabulary it does not
  implement.

**Level 2 is not implementable yet.** It depends on a clause-level Merkle tree
whose root is committed at anchoring time, and the anchor carries only the
agreement hash. Anchors written before that change cannot support clause proofs
retroactively. Do not design a flow that depends on them shipping.

Default to the lowest level that answers the question in front of you.
Escalating when a narrower proof would do is a privacy failure, even when both
parties consent. Level 3 requires party consent in every case — the parties hold
the content, so if a reviewer demands terms and no party will disclose, report
that as the state of the record rather than inventing a summary.

### Evidence bundle

What a reviewer at layer 6 should receive:

```json
{
  "agreement_id": "01JDXK…",
  "agreement_hash": "sha256:…",
  "terms_ref": {
    "terms_hash": "sha256:…",
    "terms_url": "https://example.com/.well-known/agreements/tos-v4.json",
    "terms_version": "v4"
  },
  "directory_signature": {
    "result": "verified",
    "key_id": "did:web:example.com#terms-key-1",
    "in_force_at_acceptance": true
  },
  "acceptor_hash": "sha256:…",
  "accepted_at": "2026-12-04T12:00:00Z",
  "anchoring": { "method": "evm", "chain_id": "eip155:1",
                 "transaction_ref": "0x…", "anchored_at": "…" },
  "authority": { "status": "granted_only", "grant": { "…": "see §2" } },
  "level_1a": { "result": "valid", "unknown_steps": [] },
  "disclosure_level": 1,
  "verifier": "npm:@consenti-ai/verifier@0.3.0"
}
```

Every element is checkable independently. No call to Consenti is required, and
none should be implied. The terms document is fetched from `terms_url` and
checked against `terms_hash` — including when superseded, which is why
superseded documents stay served.

`directory_signature.result` is `verified`, `absent` or `failed`, per §1. Carry
it even when it is `absent`: a reviewer reading a bundle with no such field
cannot tell whether the directory was unsigned or whether nobody looked.
`in_force_at_acceptance` is the question the key history answers, and it is the
one that decays — a key valid today may have been retired before the acceptance
it is being used to support, or issued after it.

## Handoffs

This skill establishes the record. It does not move funds, hold funds, or decide
outcomes. Route out at the boundaries. Paths below are written as the Internet
Court package lays them out; read them as protocol names if you are running this
skill on its own.

| When the deal needs… | Load |
|---|---|
| Funds locked until an arbiter decides | `vendored/arkhai/alkahest-user/SKILL.md` — reference the `terms_hash` in the escrow's conditions so release is judged against the terms actually accepted, not a restatement of them |
| Payment for a 402 resource | `vendored/coinbase/agentic-wallet/SKILL.md`, `vendored/chaingpt/x402/SKILL.md`, or `integrations/x402-erc7710/SKILL.md` when the spend runs through a bounded permission |
| x402 payment that proves terms *and* authority | Consenti's own x402 Binding v0.2: the seller declares `minimum_status` in value bands, checks before settlement, and the payment nonce commits to both the agreement and the authority evidence — so a settled payment can stand in for the anchor at Level 1A step 8 |
| The bounded permission itself | `vendored/metamask/smart-accounts-kit/skill.md` — an ERC-7710 delegation is a usable authority source with the strongest historical revocation |
| Party identity and reputation | `vendored/chaingpt/trustless-agents/SKILL.md` — ERC-8004 identifiers make good `acceptor.identifier` values |
| Terms exchanged during negotiation, before they are fixed | `vendored/terminalskills/a2a-protocol/SKILL.md` — negotiate there, accept here |
| An independent verdict on a contested outcome | **Whichever judge the parties named in the agreement** — the evidence bundle above is its input, and the bundle is the same whoever reads it. GenLayer: `integrations/genlayer-intelligent-contracts/SKILL.md`. Kleros: `vendored/kleros/kleros-create-dispute/SKILL.md`. UMA has no public skill yet. Consenti does not prefer one; a record that only one judge can read is a worse record |
| Turning that verdict into revocation | `integrations/genlayer-erc7710-connector/SKILL.md` — GenLayer-specific, because the connector is |

Consenti sits upstream of escrow and upstream of payment. If someone reaches for
it to hold money or decide a dispute, they have the wrong skill.

## Guardrails

- **Not legal advice.** State what the record proves. Do not opine on whether
  terms are enforceable, which jurisdiction governs, who bears liability, or
  whether a party breached.
- **Hash before trust.** Never treat fetched terms as authoritative until the
  hash matches what the directory advertised.
- **No proof without proof.** Do not report an acceptance as recorded, anchored
  or verified without the artifact in hand. If a step is simulated, label it
  simulated in every later reference.
- **`unknown` is not `valid`.** Never report a verification as passing because a
  step could not be completed. Say which step was `unknown` and why.
- **Signatures recorded are not signatures verified, and authority asserted is
  not authority verified.** A publisher that records an acceptance has not
  thereby validated its signature or the acceptor's authority. Say which was
  done. Note the asymmetry, and do not let one side's progress imply the
  other's: a **publisher's** directory key can now be resolved and checked
  (§1), because the publisher binds it at a domain it demonstrably controls. An
  **acceptor's** key has no such binding — an agent's `did:web` resolves to
  whatever its own host serves, which is a claim and not a proof. Acceptor key
  resolution is unbuilt, and a verifier must fail closed on it.
- **Specified is not shipped.** This protocol has more specified than
  implemented. Check status before representing a capability: today Level 1A
  works for native credentials only, signature routing is a demo, the x402
  binding is implemented only in its nonce and trusted-time parts, and no clause
  vocabulary exists.
- **Zero custody.** Terms content belongs to the parties. Never upload plaintext
  terms to a service the user has not chosen.
- **Comprehension is out of scope here.** This skill records that an acceptance
  happened. It does not establish that any human understood the terms. Proof of
  Understanding is a separate, human-facing mechanism; the schema reserves a
  `proof_of_understanding` field for it. Do not imply the record carries one
  unless it does.
- **Report absence honestly.** No directory, a hash mismatch, an out-of-scope
  action, superseded terms, a refused disclosure, an unrecognized vocabulary —
  all findings. Surface them rather than proceeding on assumptions.

## Output Shape

When designing or executing a terms flow, return:

1. Which terms were discovered, from where, whether the hash verified, and
   whether the directory's signature verified, was absent, or failed.
2. Which entries apply to the intended action, and why.
3. The authority position: the resulting `authority.status`, the grant and its
   scope, what forced that status — or plainly, that no grant exists.
4. Whether the deal was accepted by the agent or routed for signature, and why.
5. The acceptance record: `agreement_id`, `agreement_hash`, `terms_hash`, anchor
   reference and timestamp.
6. Level 1A result where authority is asserted, naming any `unknown` step.
7. The disclosure level appropriate to the reviewer, and the bundle at that level.
8. Handoffs made to escrow, payment or adjudication, with the shared identifiers.
9. Open assumptions — anything asserted without a verifying artifact.

---

**Protocol:** Consenti Agreement Protocol
**Specs:** Discovery v0.1 (including the directory `signature` block) · Privacy
Architecture v0.1 · Authority to Accept Terms v0.3 · Signature Routing v0.1 ·
x402 Binding v0.2. Key binding — `did.json`, the key history and their validity
windows — is convention, pending the key-binding section of Discovery v0.2.
**Schemas:** `agreement-schema-v0.1.json`, `agreement-schema-v0.2.json`,
`delegation-credential-v0.2.json`, `revocation-list-v0.2.json`
**Reference verifier:** `@consenti-ai/verifier` 0.3.0 on npm — MIT, no runtime
dependencies. Exports `verify`, `verifyLevel1A`, `evaluateScope`,
`canonicalize`, `computeAgreementHash`, `computeX402Nonce` and the authority
primitives.
**Repository:** `github.com/consenti-ai/agreement-protocol`
**License:** MIT — spec and reference implementations
**Maintainer:** Consenti / Blocksee (FHBK Technologies, Inc.) — eric@blocksee.co

A live conforming directory is published at
`https://blocksee.co/.well-known/agreements.json`: signed, with its key at
`/.well-known/did.json` and its history beside it, and a superseded document
retained alongside the current one — a worked example of the versioning rule
above, and verifiable with two curl commands and no Consenti tooling.

Hosted implementation with a managed vault, dashboard, acceptance logging and
human signature routing is available commercially from Blocksee. Nothing in this
skill requires it: discovery and verification work against any compliant
publisher, and the verifier runs offline.
