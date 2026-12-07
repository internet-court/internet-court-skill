# Commit salt

The contract only requires `commit == keccak256(abi.encodePacked(uint256 choice, uint256
salt))` at reveal time. Any salt works if it is **unpredictable to others** and
**recoverable by you** until the vote period ends. Choose one scheme and keep it.

| Scheme | How | Recovery | Used by |
|---|---|---|---|
| Random and sealed | 32 random bytes (`new-salt --out FILE`, mode 0600). Store `(network, dispute, round, voteIDs, choice)` with the file, encrypted at rest, before `castCommit` | Read the store | Any host with private durable storage |
| Derived from a signature | `secret = personal_sign(<fixed message>)`; `salt = uint256(keccak256(abi.encodePacked(secret, disputeID, appeal)))` | Sign the same message again: an EOA with deterministic signing gives the same secret | V1 Court interface (`court/src/temp/web3-salt.js`, message in `case-details-card.jsx`); [`@kleros/juror-cli`](https://www.npmjs.com/package/@kleros/juror-cli) re-derives salts from a signature for V2 |

The V1 Court interface's fixed message is: `Please sign this message to secure your vote.
This is unrelated from your main Ethereum account and will not be able to send any
transactions.` It hashes the signature bytes with the dispute ID and round. If your agent
uses the same derivation, the reveal button in the Court interface works for its commits
too. That helps with manual recovery, but nothing requires it. The helper never signs,
so a derived salt is computed outside it and written to a 0600 file; `--salt-file`
accepts `0x` + 1–64 hex digits or a decimal `uint256`. `commit` refuses a salt under
2^64 (anyone could brute-force the vote from the public commit); `reveal` accepts
whatever was committed.

## What the helper does with the salt

- `new-salt` writes 32 random bytes as `0x`-hex, mode 0600, and refuses to overwrite a
  file (it may hold an unrevealed commit). It never prints the salt.
- `commit` prints the commit hash and, for the juror's own review, the choice; never
  the salt. It records the dispute and round it was
  prepared for in `FILE.commit.json` next to the salt file (mode 0600; a tagged hash
  identifies the salt, no salt or choice is stored) and refuses that salt file for any
  other dispute, round or network. A file replaced by a new salt at the same path is
  treated as new. A copy of a salt file elsewhere is not detected.
- `reveal` checks every stored commit against
  `keccak256(choice, salt)` and blocks with `COMMIT MISMATCH` otherwise. Its prepared
  `castVote` calldata contains the salt, so stdout shows `data: null` and the signable
  transaction goes only to `--tx-out FILE` (mode 0600, never overwritten). Delete that
  file after the reveal confirmed.
- Every output (JSON, `--human`, errors, `DEBUG=1` stacks) is scrubbed of the salt in
  decimal and hex. `receipt` never prints the salt from a `castVote` input either.
- `reveal`'s simulation sends the salt to the RPC in an `eth_call`, exactly as the
  transaction itself will; `commit`'s does not.
- The helper warns when the salt file is readable or writable by group or others.

## Where to keep the files

Salt files, their `FILE.commit.json` records and `--tx-out` files go in a private
directory outside the workspace, so they are never committed, pushed or shared with
the project: for example `${XDG_STATE_HOME:-$HOME/.local/state}/kleros-v1-juror/`,
created with `mkdir -p -m 700`. Use a new file name per dispute and round
(`<network>-<dispute>-r<round>.salt`).

## Rules for both schemes

- The salt goes nowhere but its file and the reveal transaction: never log, print,
  prompt with or send it. The unrevealed choice stays within the juror's own session
  and approval: never in shared memory, public posts or logs others read, before the
  reveal.
- **One fresh salt per dispute and round; never reuse or copy a salt file.** A reveal
  publishes the salt in the `castVote` calldata. Any other commit made with the same
  salt then falls to a brute force over the dispute's few choices, before its own
  vote period, which breaks the secrecy of that vote.
- One commit can cover several of your vote IDs in the same round. They then share
  choice and salt.
- A new round (appeal) gets new vote IDs and a new salt (`new-salt` again). The
  derived scheme gets this automatically, because the dispute ID and round are hashed
  in. It does **not** hash the chain: the same dispute ID and round on Gnosis and on
  Ethereum Sepolia give the same salt, so a rehearsal reveal can expose a real commit.
  Prefer `new-salt`.
