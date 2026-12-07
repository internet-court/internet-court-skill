# Mechanics

Reference; nothing here is a step. Court values (minimum stake, alpha, periods) change
through governance: read them live with `(cd "${CLAUDE_SKILL_DIR}/scripts" && npx -y @kleros/agentkit@0.3.0 court get <id> --chain
gnosis)`.

## Phases and drawing

`phase()` cycles 0 staking → 1 generating → 2 drawing. The staking phase lasts at least
`minStakingTime` (governance-set; `stake` and `status` print the live phase note), counted from the last phase
change. Drawing happens in the drawing phase, when someone (normally a keeper bot) calls
the permissionless `drawJurors(disputeID, iterations)`.

## Periods end early

A period only moves when someone (normally a keeper bot) calls `passPeriod`, and that
call may come before the nominal deadline: in a hidden-vote court the commit period as
soon as every seat committed, the vote period as soon as every seat voted, and an
appeal round's evidence period once drawing completes. Poll `seats` well inside the
shortest period instead of sleeping until a deadline.

## Rounds

`castCommit` and `castVote` carry no round: they act on the dispute's current round.
A transaction mined after an appeal opened a new round lands there, where your old
vote IDs may mean other seats or none. Send promptly, and replace (same nonce, higher
fee) a transaction that is stuck across a period change.

## Locks

Each seat locks `tokensAtStakePerJuror[round]` = `minStake × alpha / 10000` of the
**dispute's** court, fixed when the dispute is created or appealed. `execute` releases an
inactive or incoherent seat on its first pass over the round and a coherent one on its
second; `status` `lockedTokens` is the authoritative total.

## Penalty unstake

Not voting, or a penalty that leaves balance < stake, makes `execute` loop over your courts
calling `_setStake(court, 0)` on each. Outside the staking phase all of them are queued and
later applied, so you end up unstaked everywhere; during the staking phase each removal
reorders the list the loop is walking, so roughly every other court stays staked.

## Commit hash

The contract checks `keccak256(_choice, _salt)` (solc 0.4.26), the same bytes as
`keccak256(abi.encodePacked(uint256 choice, uint256 salt))`.

## Sources

- Gnosis xKlerosLiquid implementation `0x87E1bfEB31Ac4FA857a08471847122ec338F3cF2`
  (verified on Sourcify, solc 0.4.26) behind the proxy
  `0x9C1dA9A04925bDfDedf0f6421bC7EEa8305F9002`; upstream
  https://github.com/kleros/xdai-kleros-liquid.
- Ethereum Sepolia runs the original KlerosLiquid
  (https://github.com/kleros/kleros/blob/master/contracts/kleros/KlerosLiquid.sol); its juror
  functions are the same apart from formatting.
- stPNK (WrappedPinakion) implementation `0xad17051DBA7d6992DaB13a0989ecB8E3B2aE519B`
  (Sourcify), behind the stPNK proxy, with the same proxy admin as KlerosLiquid.
