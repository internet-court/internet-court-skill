# Kleros V1 case, MetaEvidence and evidence formats

A V1 case is three things: a small **case file** for the helper, a **MetaEvidence**
JSON on IPFS that jurors read (ERC-1497), and later zero or more **evidence** JSON
files on IPFS. Only the MetaEvidence URI, the extra data and the option count go on
chain in `createDispute`; only the evidence URI goes on chain in `submitEvidence`.

## Case file (helper input, never uploaded)

```json
{
  "court": "21",
  "jurors": 3,
  "metaEvidenceURI": "/ipfs/<CID of the uploaded MetaEvidence>"
}
```

| Field | Rule |
|---|---|
| `court` | Decimal string (no `0x`, sign or spaces), a court that exists on the target network. Court IDs differ per network, so a Sepolia rehearsal and the Gnosis case have separate files. |
| `jurors` | Odd positive integer, default `3`. It is `minJurors` in the extra data and sets the fee: `feeForJuror × jurors`. |
| `metaEvidenceURI` | `/ipfs/<CID>` or `/ipfs/<CID>/<file>` from a real upload. May be left out while drafting; `quote` and everything after it need it. |

No other keys are accepted. The helper derives everything else: the extra data
`abi.encode(uint256 court, uint256 jurors)` (64 bytes), `numberOfRulingOptions` (the
number of titles in the MetaEvidence it fetches), and the fee (read live).

## MetaEvidence (uploaded, then referenced by `metaEvidenceURI`)

The fields the V1 Court reads, single-select only:

```json
{
  "title": "Short case title",
  "description": "What happened and what is being decided. Rendered as Markdown.",
  "question": "The single question jurors answer?",
  "rulingOptions": {
    "type": "single-select",
    "titles": ["Option one", "Option two"],
    "descriptions": ["What choosing option one means.", "What choosing option two means."]
  },
  "category": "Free-text category",
  "fileURI": "/ipfs/<CID of the policy or primary document>",
  "aliases": { "0x<lowercase address of party A>": "Party A", "0x<lowercase address of party B>": "Party B" }
}
```

`validate --network NET --metaevidence FILE` checks a file **before** it is uploaded,
strictly:

- `title`, `description` and `question` are non-empty strings (240, 20,000 and
  2,000 characters at most); the whole file is at most 64 KiB.
- `rulingOptions.type` is `"single-select"`; `titles` has 2 to 32 non-empty titles,
  unique after Unicode NFKC, invisible-character removal and case folding;
  `descriptions` has exactly one non-empty description per title, in the same order.
  The V1 Court shows jurors the titles but not these descriptions, so also state what
  each option means in `question` or `description`.
- `category` and `fileTypeExtension`, if present, are non-empty strings; `fileURI`,
  if present, is `/ipfs/<CID>[/<path>]` (no `ipfs://`, whitespace, `?`, `#`, `%`,
  `\`, `.` or `..` segments); `aliases` keys are lowercase `0x` addresses.
- `dynamicScriptURI` and `evidenceDisplayInterfaceURI` are refused: the V1 Court
  shows "Invalid or tampered case data" for a dynamic script that is not on its
  whitelist, and the evidence display interface belongs to Curate-style
  arbitrables. Reading tools such as agentkit never run either.
- Unknown keys are refused (a misspelt `rulingOption` must fail, not vanish).

`quote`, `preflight`, `prepare` and `simulate` fetch the file behind `metaEvidenceURI`
through `https://cdn.kleros.link` and check what jurors will read, more leniently, so an
existing on-chain file can be reused: anything that breaks the ballot is refused, and
quality issues are warnings to show the user and get their OK.

A rehearsal can therefore reuse a MetaEvidence already on chain, for example the
single-select `/ipfs/QmNM6fv63kZcajwFaNCV1eNthRjNAHx2e83jPrSjhnyYuo` of Sepolia
evidence group 76.

### Ruling 0 and the option numbers

Ruling `0` is not in `titles`: the Court shows it on every V1 ballot as "Refuse to
Arbitrate", and a tie also rules 0. Option `n` is `titles[n-1]`, so a 2-title case
has rulings 0, 1 and 2. Never add a refuse, invalid or "cannot decide" title: it
would be a second refuse option, and the MetaEvidence of an existing case cannot be
changed. `validate` refuses titles such as "Refuse to arbitrate", "Refuse",
"Invalid" or "Unable to rule"; other wording of the same kind is your job to keep
out.

The helper always sets `numberOfRulingOptions` to the number of titles, never 0: the
proxy would turn 0 into 2²⁵⁶−2, an open answer space no list ballot can show.

## Evidence (uploaded, then submitted by URI)

```json
{ "name": "Delivery log", "description": "What this document shows.", "fileURI": "/ipfs/<CID of the attachment>" }
```

| Field | Rule |
|---|---|
| `name` | Required, non-empty (240 characters at most). |
| `description` | Required, non-empty (20,000 characters at most). Evidence that is purely an argument needs no file. |
| `fileURI` | Optional `/ipfs/<CID>[/<path>]` that must resolve. Leave it out when there is no file; an empty string is refused, and so is leading or trailing whitespace (never trimmed: interfaces read the uploaded bytes). |
| `fileTypeExtension` | Optional non-empty string, e.g. `"pdf"`. |
| `evidenceSide` | Optional non-negative integer; the Dispute Resolver writes `0`. |

The file is at most 64 KiB and has no other keys. Check it with
`validate --network NET --evidence FILE`, upload it, then pass its URI to `evidence --evidence-uri`, which
fetches it again and applies the same rules. The on-chain string is that
`/ipfs/<CID>` URI; V1 does not take inline JSON.
