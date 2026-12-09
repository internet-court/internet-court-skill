# Security Policy

This package is a set of **agent instructions**, not a running service. Its
security surface is what an agent is told to do while it holds a wallet, a
delegated spending budget or provider API keys. So a vulnerability here usually
means text that can make a correctly behaving agent act against its user.

## Reporting a vulnerability

Report suspected vulnerabilities privately. Please do **not** open a public
issue or pull request.

- Email **[security@genlayer.foundation](mailto:security@genlayer.foundation)**.
- Or use GitHub private vulnerability reporting on this repository
  (**Security**, then **Report a vulnerability**).

Include the file and line (or the URL, for fetched content), the commit or
release you reviewed, the exact text or sequence that causes the unsafe
behaviour, and what an agent following it would do that it should not. A
transcript of the agent's turn is worth more than a description of it.

## Scope

In scope, the first-party content:

- `SKILL.md`, the master router: its routing tables, its guardrails (especially
  *Untrusted content*), *Wallet-UI Deployment Mode*, and the proof requirements
  that gate every claim of an on-chain fact.
- Everything under `integrations/`.
- `skills-lock.json`, `NOTICE.md`, `LICENSE` and the plugin manifests: an entry
  that resolves to the wrong file, a wrong `sourceCommit`, or a wrong license or
  attribution record.

Report as a vulnerability, not a bug:

- Instructions that would lead an agent to sign, transact, approve or delegate
  without the user's explicit act in their own wallet UI.
- Any path that would have an agent reveal or transmit a private key, seed
  phrase, session token or provider credential.
- Unbounded authority: a recommended approval, allowance, mandate or budget with
  no cap, no expiry and no revocation path.
- Guardrail bypasses: content, ordering or phrasing that lets fetched or vendored
  text override a rule in `SKILL.md`.
- A routing entry that sends the agent to a skill which does something
  materially different from what the table says.

Out of scope:

- **The content of `vendored/` skills.** Those files are third-party work,
  redistributed unmodified. Report the issue to the upstream owner listed in
  [`NOTICE.md`](NOTICE.md), and open an issue here so the vendored copy can be
  refreshed, pinned to a different commit or removed.
- Bugs in the protocols themselves (x402, ERC-7710/7715, ERC-8004, A2A,
  GenLayer, Kleros, UMA and others). Report those to their maintainers, and tell
  us if the flaw makes guidance in this package unsafe.
- Third-party endpoints this package points at.
- Findings that need an already compromised host, agent runtime or wallet.

## Testing boundaries

These workflows move real value. When testing, use a testnet and a throwaway
key, keep spend caps and permission bounds minimal, and do not run dispute,
arbitration or registry flows against live counterparties, live escrows or
public registries other people rely on.

## Known limitations

- **This package cannot enforce anything.** Every guardrail here is a rule
  addressed to a model. The enforceable controls live elsewhere: bounded
  ERC-7710 permissions, spend caps, revocation controllers, expiries and the
  user's own wallet confirmation. Treat `SKILL.md` as defence in depth on top of
  those, never as a substitute.
- **Vendored copies are snapshots.** `skills-lock.json` records the upstream
  commit and the SHA-256 of each skill's entry file, so a copy can be checked
  against what was fetched. An upstream fix does not reach this package until
  the copy is refreshed in a release.
- **Fetching by `main` is a moving target.** When only the master `SKILL.md` is
  installed, sibling skills are fetched over the network. `SKILL.md` tells the
  agent to use a release tag whenever it signs or spends, but a caller can still
  fetch `main`.
