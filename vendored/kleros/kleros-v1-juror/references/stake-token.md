# Stake tokens per network

Addresses are in the Networks table of [../SKILL.md](../SKILL.md). Every helper command
first runs the checks in SKILL.md › Non-negotiable invariants; `wrap` also checks
`stPNK.xPinakion()` == xPNK.

## Gnosis path

To hold xPNK (`0x37b60f4E9A31A64cCc0024dce7D0fD07eAA0F7B3`), buy PNK or bridge it from
another chain. This skill prepares neither, nor unwrapping (`stPNK.withdraw`).

`wrap --amount X --address 0x…` prepares `xPNK.approve(stPNK, X)`, then
`stPNK.deposit(X)`, the V1 Court interface's flow. Send the approve, wait for it to confirm,
re-run `wrap` (it then simulates the deposit and drops the approve, whose allowance
now covers the amount), and send the deposit. `deposit` mints stPNK and pulls the
xPNK with `transferFrom`, so it reverts without the allowance.

## Sepolia path

`faucet --address 0x…` reads the faucet's `balance()` and `withdrewAlready(address)`,
blocks if the address already used it, and prepares `request()`, which pays a fixed
amount of test PNK (10,000 so far; the faucet has no getter for it). Test PNK has no
value. The juror also needs Sepolia ETH for gas.

## Why there is no approve for staking

KlerosLiquid is the token's controller (MiniMe on Ethereum and Sepolia,
WrappedPinakion on Gnosis). Staking only records numbers. Tokens never leave the wallet
until a penalty, and `onTransfer` enforces the lock:

```solidity
if (lockInsolventTransfers) {
    uint newBalance = pinakion.balanceOf(_from) - _amount;
    if (newBalance < jurors[_from].stakedTokens || newBalance < jurors[_from].lockedTokens) return false;
}
```

(xKlerosLiquid, `onTransfer`.) Penalties use the controller's `transferFrom`, which needs
no allowance. `status` reports `transferable` = balance − max(staked, locked).
