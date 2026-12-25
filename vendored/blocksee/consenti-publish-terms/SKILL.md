---
name: consenti-publish-terms
description: Publish machine-readable terms for a service so agents can discover, verify and accept them before transacting. Use when someone wants their API, MCP server, site or agent to have terms an agent can read — or mentions publishing terms of service for agents, `.well-known/agreements.json`, a terms directory, making T&Cs machine-readable, hash-addressed or canonical terms, RFC 8785 or JCS canonicalization, HTTP 409 for terms, an acceptance endpoint, versioning or superseding published terms, signing a terms directory, publishing a `did:web` key or a key history, rotating that key, or becoming a conforming Consenti publisher — even if they never say Consenti or Blocksee. This is the publisher side: it produces the files and the server configuration. For an agent about to accept someone else's terms, use the acceptance-side skill instead.
---

# Publishing Consenti Terms

An agent that wants to know what it is agreeing to has nowhere to look unless
the service publishes. This skill produces that: a conforming terms directory,
canonical terms documents addressed by hash, the server configuration that
serves them correctly, and a verification pass that proves the loop closes.

The target is a publisher whose terms any third party can verify with two
commands and no tooling from anyone:

```bash
curl -s https://example.com/.well-known/agreements.json | jq -r '.terms[0].terms_hash'
curl -s https://example.com/.well-known/agreements/tos-v1.json | shasum -a 256
```

Those must match. If they don't, nothing else in this skill matters.

## Why hash-addressed terms

Under UETA § 14 and ESIGN 15 U.S.C. § 7001(h), a contract formed by an
automated agent already binds its principal. So when an agent transacts with
your service, terms are being accepted whether or not you published any. The
question in a later dispute is which ones, and whose record of them anyone
should believe.

A conventional terms page cannot answer that: it is editable, unversioned, and
the only evidence of what it said is the publisher's own database. Hash-
addressing fixes the document. Retaining superseded versions fixes the history.

## The five rules that make it work

Get these right and the rest is mechanical.

**1. The file you serve IS the canonical form.** `terms_hash` is the SHA-256 of
the terms document's RFC 8785 (JCS) canonical form. You could serve a pretty-
printed copy and compute the hash over a canonical one — both say the same thing
— but then verifying your hash requires a JCS library, which means verifying
your terms requires someone's tooling. Serve the canonical bytes and
`curl | shasum` is a complete check. This is the single decision that makes the
protocol verifiable by a stranger.

**2. Generate, never hand-edit.** Keep an editable source document and a build
script that emits the canonical bytes and the directory together. A human
editing canonical JSON will eventually add a space, and the hash will change
without the content changing.

**3. A revision is a new document, not an edit.** Publish a new file with a new
hash, point the directory at it, and **keep the old file served at its original
URL**. Acceptance records reference terms by hash; deleting or overwriting a
superseded document breaks every record that cited it. An entry disappearing
from the directory does not invalidate an acceptance already made against it.

**4. `effective_from` must not precede first publication.** Backdating a
timestamped record is self-defeating, and it is the first thing a hostile reader
checks.

**5. Sign the directory, and publish the key you signed it with.** The hash
chain proves a document is intact. It does not prove the directory is yours —
a directory is self-consistent, so swapping `terms_ref` and `terms_hash`
together still passes `curl | shasum`, now pointing at someone else's document.
A signature under a key published at your own domain is what makes the
difference between *this document is intact* and *this directory is mine*.

## 1. Write the terms source

One editable JSON document per version. Declare
`schema_version: "consenti/terms/v0.1"` and give it a `terms_id` unique per
version — a revision gets its own id, because it is a different document.

```json
{
  "schema_version": "consenti/terms/v0.1",
  "terms_id": "example-api-terms-v1",
  "terms_version": "v1",
  "title": "Example API Terms of Service",
  "summary": "Terms for automated agents accessing the Example API.",
  "language": "en",
  "effective_from": "2026-12-04T00:00:00Z",
  "effective_until": null,
  "publisher": {
    "identifier": { "type": "domain", "value": "example.com" },
    "legal_name": "Example, Inc.",
    "display_name": "Example",
    "contact": "legal@example.com"
  },
  "clauses": [
    { "id": "scope", "title": "Scope", "text": "…" },
    { "id": "fees", "title": "Fees", "text": "…" }
  ],
  "human_readable_url": "https://example.com/legal/api-terms-v1"
}
```

Clause ids are stable within the document and are what clause-level proofs will
reference later. Use `snake_case`, and don't renumber them between versions
unless the clause genuinely changed meaning.

**Do not publish placeholder text.** A clause reading
`[COUNSEL REVIEW REQUIRED]` inside a document marked `required: true`, served
under a content type that says it is operative terms, is worse than having no
clause at all. If liability, governing law or dispute resolution aren't settled,
**omit those clauses and publish the rest.** A short honest document beats a
long one with brackets in it. Say plainly that those terms are with counsel if
asked.

## 2. Build the canonical files

Generate both the canonical document and the directory from the source. This
script is the reference implementation; adapt it, but keep the properties.

```javascript
#!/usr/bin/env node
// Builds the terms directory and canonical terms documents.
//   source of truth : terms-src/manifest.json + terms-src/*.source.json
//   output          : public/.well-known/agreements.json
//                     public/.well-known/agreements/<file>   (RFC 8785 canonical)
// Never hand-edit anything under .well-known — run this instead.
//   --check  exit non-zero if committed output is stale (for CI)

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';

// RFC 8785 (JCS): keys sorted by UTF-16 code unit, no insignificant
// whitespace, ECMAScript number serialization.
function canonicalize(v) {
  if (v === null) return 'null';
  const t = typeof v;
  if (t === 'boolean') return v ? 'true' : 'false';
  if (t === 'number') {
    if (!Number.isFinite(v)) throw new Error('JCS: non-finite number');
    return JSON.stringify(v);
  }
  if (t === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canonicalize).join(',') + ']';
  if (t === 'object') {
    return '{' + Object.keys(v).sort()
      .map(k => JSON.stringify(k) + ':' + canonicalize(v[k])).join(',') + '}';
  }
  throw new Error('JCS: unsupported type ' + t);
}
const sha256 = s =>
  'sha256:' + createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');

const manifest = JSON.parse(readFileSync('terms-src/manifest.json', 'utf8'));
const OUT = 'public/.well-known';
const check = process.argv.includes('--check');
const outputs = [], entries = [];
let failed = false;

// Retained (superseded) documents: assert, never rewrite. Their bytes must
// never change, because acceptance records reference them.
for (const r of manifest.retained ?? []) {
  const path = join(OUT, 'agreements', r.file);
  if (!existsSync(path)) {
    console.error(`MISSING  ${path} — a retained terms document must stay served`);
    failed = true; continue;
  }
  const actual = sha256(readFileSync(path, 'utf8'));
  if (actual !== r.terms_hash) {
    console.error(`CHANGED  ${path}\n  manifest ${r.terms_hash}\n  on disk  ${actual}`);
    failed = true; continue;
  }
  console.log(`retained ${r.terms_version}  ${r.terms_hash}`);
}

// Published (current) documents.
for (const p of manifest.published) {
  const doc = JSON.parse(readFileSync(join('terms-src', p.source), 'utf8'));
  const canonical = canonicalize(doc);
  outputs.push([join(OUT, 'agreements', p.file), canonical]);
  entries.push({
    terms_ref: `${manifest.base_url}/.well-known/agreements/${p.file}`,
    terms_hash: sha256(canonical),
    terms_title: doc.title,
    terms_version: doc.terms_version,
    applies_to: p.applies_to,
    required: p.required,
    effective_from: doc.effective_from,
    effective_until: doc.effective_until ?? null,
    summary: doc.summary,
    human_readable_url: doc.human_readable_url,
  });
}

// updated_at moves only when the content moves, so rebuilds are idempotent
// and --check doesn't fail merely because time passed.
const dirPath = join(OUT, 'agreements.json');
const contentKey = sha256(canonicalize(entries));
let updatedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
if (existsSync(dirPath)) {
  try {
    const prev = JSON.parse(readFileSync(dirPath, 'utf8'));
    if (prev.updated_at && sha256(canonicalize(prev.terms ?? [])) === contentKey) {
      updatedAt = prev.updated_at;
    }
  } catch { /* rebuild */ }
}

outputs.push([dirPath, JSON.stringify({
  protocol_version: 'consenti/discovery/v0.1',
  publisher: manifest.publisher,
  updated_at: updatedAt,
  terms: entries,
  acceptance_endpoint: manifest.acceptance_endpoint,
  verification: manifest.verification,
}, null, 2) + '\n']);

let drift = false;
for (const [path, content] of outputs) {
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : null;
  if (existing !== content) {
    drift = true;
    if (!check) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); }
  }
  console.log(`${existing === content ? 'ok   ' : check ? 'DRIFT' : 'wrote'}  ${path}`);
}
for (const e of entries) console.log(`current  ${e.terms_version}  ${e.terms_hash}`);
if (failed) process.exit(2);
if (check && drift) { console.error('\nCommitted output is stale — rebuild.'); process.exit(1); }
```

Four properties worth keeping if you rewrite it:

- **The canonical file is written without a trailing newline.** It is the exact
  bytes the hash covers. The directory, which is not hash-addressed, can be
  pretty-printed.
- **Retained documents are asserted, never regenerated.** The build fails if a
  superseded file is missing or its bytes changed. That turns rule 3 into
  something CI enforces rather than something you remember.
- **`--check` makes staleness a build failure.** Run it in CI so committed
  output and source cannot diverge.
- **`updated_at` is content-addressed.** It only moves when the terms move.

The manifest holds what isn't in any one document:

```json
{
  "base_url": "https://example.com",
  "publisher": {
    "identifier": { "type": "domain", "value": "example.com" },
    "legal_name": "Example, Inc.",
    "contact": "legal@example.com"
  },
  "acceptance_endpoint": "https://api.example.com/api/v1/agreements/accept",
  "verification": {
    "verifier_urls": ["https://example.com/verify"],
    "anchor_chains": ["ethereum-mainnet"]
  },
  "published": [
    {
      "source": "api-terms-v1.source.json",
      "file": "api-terms-v1.json",
      "required": true,
      "applies_to": {
        "paths": ["/api/*"],
        "actions": ["service_use", "purchase", "data_access"],
        "acceptor_types": ["human", "agent"]
      }
    }
  ],
  "retained": []
}
```

`applies_to` is a promise about scope. A directory can only bind its own domain:
never list paths or actions on a host you don't control, and refuse to help
anyone who asks you to.

## 3. Sign the directory, and publish the key

Rule 5, in practice. Two more static files beside the ones you already serve.

### Generate the key once

```bash
mkdir -p ~/.consenti && chmod 700 ~/.consenti
openssl ecparam -name prime256v1 -genkey -noout -out ~/.consenti/terms-key.pem
chmod 600 ~/.consenti/terms-key.pem
```

EC P-256, because the signature block is ES256. The private key is a **build
secret**: it lives outside the repository and outside the web root, and the
build reads it from an environment variable or a fixed path. It is the one
input to this process that is not a file you publish.

Back it up somewhere that survives the machine. Losing it does not invalidate
signatures already made — anyone can still check those against the published
key — but you can never produce a new one under that key id, and every later
update forces a rotation.

### Publish two documents

`/.well-known/did.json`, a `did:web` document for your domain with one
assertion key:

```json
{
  "@context": ["https://www.w3.org/ns/did/v1",
               "https://w3id.org/security/suites/jws-2020/v1"],
  "id": "did:web:example.com",
  "verificationMethod": [{
    "id": "did:web:example.com#terms-key-1",
    "type": "JsonWebKey2020",
    "controller": "did:web:example.com",
    "publicKeyJwk": { "kty": "EC", "crv": "P-256", "x": "…", "y": "…" }
  }],
  "assertionMethod": ["did:web:example.com#terms-key-1"]
}
```

Keep it minimal: no service endpoints, no authentication methods. This DID
exists to publish a signing key, not to become an identity you then have to
maintain.

`/.well-known/consenti-key-history.json`, recording when each key was in
force, keyed by its RFC 7638 JWK thumbprint:

```json
{
  "keys": {
    "ejcvg-Y185Tl7Xq…": {
      "key_id": "did:web:example.com#terms-key-1",
      "valid_from": "2026-12-08T07:49:37Z",
      "valid_until": null
    }
  }
}
```

**Entries are never removed.** A reader checking an acceptance from last March
asks which key was in force *then*, not which is in force now. Drop a retired
key's entry and every signature made under it becomes uncheckable — the same
failure as deleting a superseded terms document, one layer up.

### Sign

The signature covers the RFC 8785 canonical form of the directory **with the
`signature` member removed**. That is the only step in this protocol a reader
cannot perform by hashing a response body, which is why it is spelled out here
rather than left to a library:

```javascript
import { createHash, sign as ecSign } from 'node:crypto';
// `canonicalize` is the same RFC 8785 function §2 uses. One implementation.

function signDirectory(privateKey, keyId, directory) {
  const { signature, ...unsigned } = directory;
  const bytes = Buffer.from(canonicalize(unsigned), 'utf8');
  const raw = ecSign('sha256', bytes, { key: privateKey, dsaEncoding: 'ieee-p1363' });
  if (raw.length !== 64) {
    throw new Error(`expected a 64-byte P-256 r||s signature, got ${raw.length}`);
  }
  return { algorithm: 'ES256', public_key_ref: keyId,
           signature: raw.toString('base64url') };
}

// RFC 7638 thumbprint: SHA-256 over the canonical JWK carrying only the
// required members. The same construction acceptance records use as a key
// fingerprint, so a mismatch here means a mismatch there too.
const thumbprint = (jwk) => createHash('sha256')
  .update(canonicalize({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }), 'utf8')
  .digest('base64url');
```

Two traps, both of which cost a day if you meet them in production instead of
here.

**`dsaEncoding: 'ieee-p1363'` is not optional.** Node's EC default is DER. A
DER signature is variable-length and will not verify as ES256. The length
assertion above catches it on the first run.

**ECDSA is nondeterministic.** Signing identical bytes twice produces
different signatures. A build that re-signs unconditionally emits a changed
directory on every run, so `updated_at` churns, your own directory's hash
churns, and any check comparing build output against what is served fails
forever. Reuse the existing signature when the unsigned document and the key
are both unchanged:

```javascript
const reusable = prev?.signature
  && prev.signature.public_key_ref === keyId
  && canonicalize(stripSignature(prev)) === canonicalize(unsigned);
const signature = reusable ? prev.signature : signDirectory(key, keyId, unsigned);
```

**The key is part of the content.** Rotating changes the directory even when
no terms changed, so whatever you use to decide "has this directory changed"
must take the key into account as well as the terms.

### Never publish the private key

A JWK carrying a `d` member is a private key. Assert on it before deploying:

```bash
jq -e '.. | objects | select(has("d"))' public/.well-known/did.json >/dev/null \
  && { echo "PRIVATE KEY MATERIAL IN did.json"; exit 1; }
```

### Status

The `signature` block is Discovery v0.1. The two key documents are convention:
implemented and live, and specified in the key-binding section of Discovery
v0.2, which is not yet published — expect the spec to confirm or adjust these
paths. Signing is optional. An unsigned directory is still conforming and its
hash check still holds; you simply cannot distinguish it from a copy.

## 4. Serve them correctly

Four paths, four content types:

| Path | Content-Type |
|---|---|
| `/.well-known/agreements.json` | `application/agreement-directory+json; charset=utf-8` |
| `/.well-known/agreements/<file>` | `application/agreement+json; charset=utf-8` |
| `/.well-known/did.json` | `application/did+json; charset=utf-8` |
| `/.well-known/consenti-key-history.json` | `application/json; charset=utf-8` |

Per RFC 8615 the directory path is fixed, and the spec forbids redirecting off
`.well-known` — serve it at the path, don't 302 somewhere else.

**Match the terms documents by prefix, never by exact path.** This is the
mistake that costs you a version bump:

```nginx
# Right: covers every version, now and later.
location ^~ /.well-known/agreements/ {
    alias /srv/app/public/.well-known/agreements/;
    types { } default_type "application/agreement+json; charset=utf-8";
    add_header Access-Control-Allow-Origin "*" always;
}

location = /.well-known/agreements.json {
    alias /srv/app/public/.well-known/agreements.json;
    types { } default_type "application/agreement-directory+json; charset=utf-8";
    add_header Access-Control-Allow-Origin "*" always;
}

# The key documents have fixed names, so exact match is right for these —
# the prefix rule above exists because terms filenames change, and these
# don't. Neither may 404 after a rotation: a reader checking a signature
# made years ago resolves the retired key here.
location = /.well-known/did.json {
    alias /srv/app/public/.well-known/did.json;
    types { } default_type "application/did+json; charset=utf-8";
    add_header Access-Control-Allow-Origin "*" always;
}

location = /.well-known/consenti-key-history.json {
    alias /srv/app/public/.well-known/consenti-key-history.json;
    types { } default_type "application/json; charset=utf-8";
    add_header Access-Control-Allow-Origin "*" always;
}
```

An exact-path rule naming `tos-v1.json` works until you publish v2, at which
point v2 falls through to your application framework and is served as
`application/json`. The directory still advertises the right type, the hash
still matches, and an agent keying on content type still refuses it — a failure
that looks like nothing is wrong. If you generate server config from a setup
script, fix the pattern there too, or a rebuild reintroduces it.

CORS matters: a browser-based verifier can't fetch your terms without it.

## 5. Stand up the acceptance endpoint

`acceptance_endpoint` is a required field, so the directory promises it exists.
Publishing a directory that points at a 404 is the most common way to ship this
broken.

It is public by design — an acceptor need not have an account with you to accept
your published terms. Minimum behavior:

- Accept a POSTed acceptance record (`protocol_version: "consenti/v0.1"`).
- **Refuse any record whose `terms_hash` you did not publish.** Keep an
  allowlist of your own published hashes. Anchoring an acceptance of terms you
  never published puts your name behind someone else's document. Mark superseded
  hashes as such: existing acceptances against them stay valid, but no new
  acceptance may reference one.
- **Compute `agreement_hash` yourself** from the submitted record — RFC 8785
  canonical form with `canonicalization.excluded_fields` removed. Never read it
  from the request, or an acceptor could have you anchor a commitment to
  something other than what they sent.
- Require a signature from an agent acceptor. A human's proof can be the record
  itself; an agent's proof is the signature.
- Be idempotent: the same record submitted twice returns the first result.
- Reject on a distinct `agreement_id` collision rather than silently merging.
- Store the record as submitted, so it can be re-canonicalized and re-verified
  independently later.

Two things to be honest about rather than overstate. Recording a signature is
not verifying it — key resolution is its own problem, and if you aren't doing
it, your terms should say you record representations as submitted. And an
acceptance is valid between the parties while anchoring is pending; the
acceptance timestamp is the time of signature, not the time of anchoring.

Return `201` with `agreement_id`, `agreement_hash` and the anchor reference.
Before signatures exist for a routed agreement, answer gated actions with `409`
and `signatures_pending`, and do not settle payment.

## 6. Enforce, if you want the record to mean anything

Publishing terms nobody has to accept produces no evidence. To gate on them,
answer an unaccepted request with `409`:

```http
HTTP/1.1 409 Agreement Required
Content-Type: application/agreement+json
Link: <https://example.com/.well-known/agreements.json>; rel="agreement-directory"

{
  "error": "agreement_required",
  "terms_ref": "https://example.com/.well-known/agreements/api-terms-v1.json",
  "terms_hash": "sha256:3f2a…",
  "acceptance_endpoint": "https://api.example.com/api/v1/agreements/accept"
}
```

x402 says *pay first*; 409 says *accept terms first*. If your service is also
paywalled, resolve 409 before 402 — taking money under terms the caller hasn't
read is the failure this layer exists to prevent.

## 7. Human-readable rendering

A terms document people can only read as canonical JSON is the same failure as
an unreadable ToS, in a new format. Render it — and **generate the page from the
canonical bytes at build time**, not from a separate copy of the text, so the
page and the hash cannot drift. Show the hash on the page and link the canonical
file.

Make the URL version-specific. A `/legal/terms` whose content changes as you
revise cannot be cited in an acceptance record. A superseded version's page
should stay up with a banner pointing at the current one.

If you aren't ready to build this, **omit `human_readable_url`** — it's
optional. A dead link in a document whose entire purpose is verifiable
references is worse than an absent field.

## 8. Verify before you announce

Run this against every host that serves the directory:

```bash
for h in example.com api.example.com; do
  echo "=== $h"
  curl -sS -D- -o /tmp/d.json "https://$h/.well-known/agreements.json" \
    | grep -iE '^(HTTP/|content-type|location)'
  D=$(jq -r '.terms[0].terms_hash' /tmp/d.json)
  R=$(jq -r '.terms[0].terms_ref'  /tmp/d.json)
  A=$(jq -r '.acceptance_endpoint' /tmp/d.json)
  curl -sS -D- -o /tmp/t.json "$R" | grep -iE '^(HTTP/|content-type)'
  echo "advertised: $D"
  echo "served:     sha256:$(shasum -a 256 /tmp/t.json | cut -d' ' -f1)"
  echo "bytes: $(wc -c < /tmp/t.json)  last: $(tail -c1 /tmp/t.json | xxd -p)"
  echo "placeholders: $(grep -c 'PLACEHOLDER\|TODO\|COUNSEL' /tmp/t.json || echo 0)"
  echo "accept: $(curl -sS -o /dev/null -w '%{http_code}' -X POST "$A" \
    -H 'Content-Type: application/json' -d '{}')"
  curl -sS -o /dev/null -w 'did.json     %{http_code} %{content_type}\n' \
    "https://$h/.well-known/did.json"
  curl -sS -o /dev/null -w 'key-history  %{http_code} %{content_type}\n' \
    "https://$h/.well-known/consenti-key-history.json"
done
```

Pass condition: `200` at both, both content types exact, no `Location` header,
advertised and served hashes identical, last byte `7d` (`}` with no trailing
newline), zero placeholders, and the acceptance endpoint returning `400` rather
than `404` — a `400` is the endpoint alive and rejecting an empty body. If you
signed, both key documents `200` with their own content types.

The signature itself is the one thing `curl` and `shasum` cannot check: it
needs a canonicalizer and an ES256 verify, about forty lines against
`node:crypto`. The reference verifier does not expose a directory check yet, so
until it does, keep that script in your own repository and run it from the
deploy. Have it assert four things, not one:

1. The signature verifies under the key named in `public_key_ref`, resolved
   from **your own** `did.json`.
2. A tampered copy is **rejected**. A verifier that accepts everything also
   prints `ok`, and this is the assertion that catches it.
3. The thumbprint recorded in the key history recomputes from the published
   JWK.
4. The key has not been retired — `valid_until` is null or still ahead.

Run it against production, not against your build output. The question is what
the server returns, which is not always what you deployed.

Also check by hand that every URL the documents reference resolves:
`verifier_urls`, `human_readable_url`, and `terms_ref` on each host. A directory
on `api.example.com` whose `terms_ref` points at `example.com` means your API's
terms are unreachable whenever your marketing site is down — serve a copy at
each origin and point each directory at its own.

## 9. Publish a revision

1. Add a new `*.source.json` with a new `terms_id` and `terms_version`, and a
   `supersedes` block naming the previous version's hash and URL.
2. Move the previous entry from `published` to `retained` in the manifest, with
   its file and hash.
3. Rebuild. The build asserts the retained file is unchanged.
4. Deploy both files together. A directory advertising a hash whose document
   isn't live yet reads to a conforming agent as tampering.
5. Add the new hash to the acceptance endpoint's allowlist; mark the old one
   superseded rather than removing it.
6. Re-run the verification pass.

Hash churn is free before anyone has accepted your terms and expensive after. A
version you published and someone accepted is a document you are committed to
serving, unchanged, indefinitely. Get to a stable v1 before you announce.

### Rotating the key is not a revision

Terms documents don't change and their hashes don't move. Only the directory
and the key documents do.

1. Generate the new key. Add it to `did.json` as `#terms-key-2`, and to
   `assertionMethod`.
2. In the key history, set `valid_until` on the outgoing entry to the moment
   you stop signing with it, and add the new entry with its `valid_from`.
   **Leave the old entry in place permanently.**
3. Re-sign the directory with the new key. Deploy all three files together.
4. Keep the retired public key in `did.json`. A reader checking an old
   signature resolves it there, and removing it breaks exactly the records
   that are oldest and least able to be re-made.

One thing the file's shape does not yet carry: the difference between a key
you rotated on schedule and a key you repudiated because it leaked. A reader
needs to tell those apart, and the v0.2 key-binding section has to settle how.
Until it does, say which happened in whatever channel you announce the
rotation on, and do not express it by deleting the entry.

## Guardrails

- **Not legal advice.** This produces the machine-readable artifacts and the
  plumbing. What the clauses should say, whether they are enforceable, and what
  liability they create are questions for counsel. Say so and don't draft
  substantive legal terms as though settled.
- **Never publish a directory for a domain you don't control.** It is a
  scope-injection attack on whoever reads it.
- **Never backdate `effective_from`.**
- **Never edit or delete a published terms document.** Supersede it.
- **Never publish private key material.** A JWK with a `d` member is a private
  key. Check for it in the build, not by eye.
- **Never remove an entry from the key history.** Retire it with `valid_until`.
  Removal silently invalidates every signature made under that key, and the
  records it destroys are the ones nobody can re-make.
- **Don't claim the loop closes until you have run the verification pass** and
  seen the hashes match on every host.
- **Don't overstate what the record proves.** It proves which terms were
  published and, with an acceptance record, that a party accepted them. It does
  not prove the party read them, understood them, or had authority — those are
  separate mechanisms.

## Output Shape

When setting this up, report:

1. What is published, at which paths, on which hosts.
2. The terms hash of each current document and of each retained one; and, if
   the directory is signed, the key id and thumbprint it was signed under.
3. The content types actually returned, not the ones configured.
4. Whether the advertised and served hashes match, host by host.
5. The acceptance endpoint's state: live and validating, or not yet built.
6. Every referenced URL and whether it resolves.
7. What was deliberately omitted — unsettled clauses, absent
   `human_readable_url`, an unsigned directory — and why.
8. The exact commands a third party can run to verify it themselves.

---

**Protocol:** Consenti Agreement Protocol
**Specs:** Discovery v0.1 (`.well-known/agreements.json`, HTTP 409, the
`signature` block) · Terms Schema v0.1 · Agreement Schema v0.1 · Privacy
Architecture v0.1. Key binding — `did.json`, the key history and their
validity windows — is convention here, pending the key-binding section of
Discovery v0.2.
**Reference verifier:** `@consenti-ai/verifier` on npm — MIT, no runtime
dependencies. Discovery and hash verification need nothing but HTTPS and
SHA-256; the verifier is for acceptance records.
**Repository:** `github.com/consenti-ai/agreement-protocol`
**License:** MIT — spec and reference implementations

A live conforming publisher is `https://blocksee.co/.well-known/agreements.json`:
signed, with its key at `/.well-known/did.json` and its history beside it, and a
superseded document retained alongside the current one — a worked example of §3
and §9.

Hosted publishing, acceptance logging and human signature routing are available
commercially from Blocksee. Nothing here requires it: every artifact this skill
produces is static files and server configuration you own.
