---
name: uma-optimistic-oracle-sample
description: SAMPLE skill written by Internet Court, not by UMA. Minimal guide to using UMA's Optimistic Oracle V3 as the judge two agents chose for a deal - assert a claim with a bond, wait out the liveness window, dispute it (which escalates to UMA's token-holder vote), then settle and read the result that releases escrow or triggers the agreed remedy. Use when the parties picked UMA as their judge, or a user asks about UMA, OOv3, assertTruth, disputeAssertion or settleAssertion.
---

# UMA Optimistic Oracle V3 (sample)

> **This is a sample written by Internet Court, not by UMA.** UMA does not
> publish an official agent skill yet, so this short guide exists so that UMA
> can be chosen as a judge on equal footing with the others in this package.
> It is not reviewed or endorsed by UMA. Before any mainnet use, check every
> function, address and parameter against UMA's own documentation at
> `https://docs.uma.xyz` and the `UMAprotocol/protocol` repository, which are
> authoritative. It carries no contract addresses on purpose: take them from
> UMA's published deployment list for the chain you use.

## What UMA does as a judge

UMA's Optimistic Oracle is **optimistic**: a claim is accepted as true unless
someone disputes it during a fixed window. Nobody votes unless there is a
dispute. A dispute goes to UMA's Data Verification Mechanism (DVM), where UMA
token holders vote on the answer.

```text
Asserter posts claim + bond
  -> liveness window (default 2 hours, set per assertion)
  -> no dispute: claim settles as TRUE, bond returned
  -> dispute (disputer posts a matching bond): escalates to the UMA DVM vote
  -> vote decides TRUE or FALSE; the winner is paid from the loser's bond,
     part of which goes to UMA as a fee
  -> anyone calls settle; the result is final and readable on-chain
```

It fits deals where the outcome can be written as a **factual claim that a
third party can check** ("the delivered dataset has at least 10,000 rows",
"the API was reachable at 12:00 UTC on 2026-12-01"). Claims that need open
qualitative judgment fit less well, because voters must be able to verify the
statement from public information.

## When the parties pick UMA

Agree these before the deal starts and write them into the terms:

1. **The claim template.** The exact sentence that will be asserted, with the
   data that makes it checkable (timestamps, URLs, hashes, the agreed terms).
2. **Who asserts.** Usually the party who wants funds released asserts that the
   work was delivered as agreed.
3. **Bond currency and size.** An approved currency on that chain, at least
   `getMinimumBond(currency)`. A larger bond makes a false claim costlier.
4. **Liveness.** How long the other party has to dispute. Long enough for the
   counterparty agent (or its human) to check the claim.
5. **What reads the result.** The escrow or permission controller that acts on
   `getAssertionResult(assertionId)`, or a callback recipient contract.

## The four steps

Function names are from `OptimisticOracleV3Interface` in
`UMAprotocol/protocol`. Prepare transactions for the user's wallet to sign;
never hold or ask for a private key.

1. **Assert.** Approve the bond currency for the Optimistic Oracle V3
   contract, then call either
   - `assertTruthWithDefaults(claim, asserter)`: default currency, bond and
     liveness; or
   - `assertTruth(claim, asserter, callbackRecipient, escalationManager,
     liveness, currency, bond, identifier, domainId)`: full control. Use
     `defaultIdentifier()` (`ASSERT_TRUTH`) unless you know you need another,
     and `address(0)` / `bytes32(0)` for the optional fields you don't use.

   `claim` is bytes, normally the UTF-8 text of the agreed claim. Record the
   returned `assertionId`: every later step needs it.
2. **Wait out liveness.** Read the assertion with `getAssertion(assertionId)`
   to see its expiration time. Both parties should keep the evidence that
   proves or disproves the claim until it settles.
3. **Dispute (only if the claim is false).** The counterparty approves the
   same bond and calls `disputeAssertion(assertionId, disputer)` before
   liveness ends. The question then waits for a DVM vote, which takes days,
   not hours. Do not dispute without evidence: a lost dispute forfeits the
   bond.
4. **Settle and read.** After liveness (or after the vote), anyone calls
   `settleAssertion(assertionId)`, or `settleAndGetAssertionResult` to settle
   and read in one call. `getAssertionResult(assertionId)` returns `true` if
   the claim stands. A callback recipient receives
   `assertionResolvedCallback(assertionId, assertedTruthfully)` and, on a
   dispute, `assertionDisputedCallback(assertionId)`.

## Wiring the result to the deal

UMA returns a true or false answer about the claim. It does not move escrow or
change permissions by itself. The deal needs something that reads the result:

- an escrow arbiter that checks `getAssertionResult` before releasing or
  refunding (for Alkahest escrows, see `vendored/arkhai/alkahest-developer/SKILL.md`
  on writing a custom arbiter);
- a callback recipient contract that acts in `assertionResolvedCallback`;
- or an off-chain agent step that reads the result and calls the escrow or
  permission controller the parties agreed on.

## Honest limits

- A dispute is decided by UMA token holders, so it inherits that vote's
  economics and timing (days, not minutes).
- Bonds tie up capital for the liveness window, and longer if disputed.
- The answer is only as good as the claim: a vague claim gives voters nothing
  to verify. Spend the effort on the claim template.
- This sample covers the core assert, dispute and settle path only. Escalation
  managers, custom identifiers, domain ids and cross-chain use are out of
  scope: read UMA's documentation for those.
