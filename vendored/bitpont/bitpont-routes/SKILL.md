---
name: bitpont-routes
description: Check a Bitpont ETH to USDC swap or USDC bridge on a supported network pair for manual review, without connecting a wallet.
triggers:
  - check Bitpont route
  - bridge USDC from Base
  - swap ETH to USDC on Arbitrum
---

Use this only for an explicitly requested public route lookup. Explain that this sends a route selection to Bitpont. Never collect wallet details, keys, amounts, or transaction data.

Choose one exact match from this table. Ask for the missing network or asset if ambiguous. For anything else, say the pair is outside this skill's supported set.

| Source | Destination | Argument |
| --- | --- | --- |
| ETH on Base | USDC on Base | `base-swap` |
| ETH on Arbitrum | USDC on Arbitrum | `arbitrum-swap` |
| USDC on Ethereum | USDC on Base | `ethereum-base` |
| USDC on Base | USDC on Arbitrum | `base-arbitrum` |
| USDC on Base | USDC on Solana | `base-solana` |

Run the helper relative to this SKILL.md using the task Python runtime. Substitute only a literal argument from the table. For example, for USDC on Base to USDC on Solana, run

```sh
python3 scripts/routes.py base-solana
```

If the helper fails or returns no match, report that you could not verify the route and stop. Never construct a fallback URL. On success, give both networks, the assets, the exact review link and the notice. This only checks a published route. Do not promise liquidity, fees, price or delivery. Leave opening the link, checking the live quote and any wallet action to the user.
