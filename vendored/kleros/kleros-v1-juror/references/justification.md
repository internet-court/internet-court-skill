# Justification API (V1)

Reference; the steps are in SKILL.md › Justification.

This is Kleros's off-chain justification service, which the Court interface reads; this
skill uses it on Gnosis (`100`) and Ethereum Sepolia (`11155111`).

## Post

```
POST https://kleros-api.netlify.app/.netlify/functions/put-justification
Content-Type: application/json

{
  "account": "0xJurorAddressChecksummed",
  "chainId": 100,
  "derived": "0xJurorAddressChecksummed",
  "derivedSignature": "0x… (65 bytes)",
  "justification": { "appeal": 0, "disputeID": "1234", "justification": "text", "voteIDs": ["0", "2"] },
  "signature": "0x… (65 bytes)"
}
```

- `justification` is built as the Court interface builds it: keys in the order
  `appeal`, `disputeID`, `justification`, `voteIDs`; `appeal` is the current round
  (`votesLengths.length - 1`) as a number; `disputeID` and each vote ID are decimal
  strings; the text is as written.
- `signature` is the EIP-191 `personal_sign` of `JSON.stringify(justification)`, as the
  Court interface signs it, so the object's key order and value types are part of the
  signed message. The signer must be `account`; send `account` checksummed (EIP-55), as a
  lowercase one is refused.
  Only a key can sign: an EOA or an EIP-7702 delegated EOA. A smart-contract wallet
  cannot (no ERC-1271).
- The service accepts a post only once `account` has a registered signer.
  `derived` and `derivedSignature` register one in the same request:
  `derivedSignature` is `account`'s `personal_sign` of `Sign this to confirm derived
  account address <derived>. This will be used to provide justifications.`, and must
  recover to `account`. The helper registers the juror's own address (`derived` =
  `account`), which grants nothing beyond what the juror's key can already sign, and
  sends it on every post (see the last section).
- The service refuses the post unless every vote ID is a seat of `account` in round
  `appeal` that has **not voted**. So post before `castVote`: before the reveal on a
  hidden-vote court, before the vote on an open-vote court.
- `200` echoes the `justification` object. `400` returns `{"error": "…"}` and stores
  no justification; it has no effect on the vote.
- Posting again for the same vote IDs replaces the text.
- A justification is public as soon as it is posted.

## Read back

```
GET https://kleros-api.netlify.app/.netlify/functions/get-justifications?chainId=100&disputeId=1234&round=0
→ {"payload":{"justifications":[{ "justification": "text", "voteID": 2, … }]}}
```

Anyone can read it. Each entry carries the text and `voteID`, the last vote ID of its
post.

## The Court interface's derived key

The Court interface ([`kleros/court`](https://github.com/kleros/court)) signs each
justification with a key derived from one wallet signature and registers that derived
address the same way. The helper registers the juror's own address instead. If the juror
also posts from the Court interface, each registration replaces the other; the interface
registers again on its next post (one more wallet prompt).
