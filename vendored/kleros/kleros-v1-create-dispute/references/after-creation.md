# After creation: timing, ruling and appeals

Reference only: this skill and its helper do not prepare these calls.

## Timing

The dispute moves on without you. A keeper bot normally calls `passPhase`,
`drawJurors`, `passPeriod` and `execute`; they are permissionless, so anyone can call
them if it stalls. Jurors are drawn only in KlerosLiquid's drawing phase, and the
evidence period cannot end before every seat is drawn. The staking phase must last
`minStakingTime` counted from the **last phase change**, not from your dispute, then the
random number must be ready: on Gnosis that can add up to about an hour, on Ethereum
Sepolia a few minutes. Periods can also end before their deadline (every seat committed
or voted), so poll rather than wait for a deadline. `preflight` prints the current phase;
`(cd "${CLAUDE_SKILL_DIR}/scripts" && npx -y @kleros/agentkit@0.3.0 court get <id> --chain gnosis)` prints a court's period
lengths.

## Ruling

When the ruling is final, anyone may call KlerosLiquid's `executeRuling(disputeID)`
in the execution period; it calls `rule()` on the proxy, which stores the ruling in
`disputes(<evidence group>)`. If exactly one ruling was fully funded in the last
appeal round, the proxy stores **that** ruling instead (the other side did not pay
to appeal), so read the proxy's stored ruling, not only `currentRuling` (which
`dispute brief` shows). Ruling `0`
is refuse to arbitrate, and a tie also rules 0. The proxy only records the outcome;
it enforces nothing.

## Appeals

Appeals are crowdfunded through the proxy: `fundAppeal(<evidence group>, ruling)`
during the appeal period. A side must raise `appealCost × (1 + multiplier)` —
`getMultipliers()` was winner `10000`, loser `20000` out of `10000` on all three networks —
so **2×** the cost for the current winner and **3×** for the loser, and the loser
must fund within the first half of the appeal period (`loserAppealPeriodMultiplier`
`5000`). Contributors withdraw with
`withdrawFeesAndRewardsForAllRounds(<evidence group>, contributor, ruling)` after the
ruling.
