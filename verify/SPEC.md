# The Colophon seal — `colophon-seal-v1`

A way for a publisher to sign, once, every word of an edition — and for anyone,
holding any single verse from any host, to check that verse against that
signature without asking anyone.

This document is the standard. `src/seal.ts` is one implementation of it and
`verify/verify.mjs` is another, written to share no code with the first. If they
disagree with this document, this document is wrong or they are, and
`verify/vectors.json` decides which.

**Status: v1, unreviewed by anyone outside this project.** It is built from
published, scrutinised parts — RFC 6962's Merkle tree, RFC 9162's inclusion-proof
algorithm, Ed25519 (RFC 8032), SHA-256 — but the way they are assembled here has
not been reviewed by a cryptographer. Read [What this does not do](#what-this-does-not-do)
before relying on it, and say so if you find a flaw.

## What a verifier can conclude

Given a verse, its proof, and a root that the publisher signed, a verifier can
conclude: *this exact text, footnote and identifier were part of the edition the
publisher signed.* It can conclude nothing about who served it, or how.

The signature is the publisher's; the host is irrelevant. That is the point.

## Notation

- `H(x)` is SHA-256 of the byte string `x`.
- `‖` is byte concatenation.
- `F(b)` is a **length-prefixed field**: a 4-byte big-endian unsigned length of `b`,
  then `b`. Every variable-length value below is wrapped in `F` so that no two
  different inputs can produce the same byte string.
- All text is UTF-8, exactly as served. No Unicode normalisation is applied, ever:
  a precomposed and a decomposed é are different text and hash differently.
- Hex is lowercase. Base64url is RFC 4648 §5 with no padding.

## 1. Leaves

An edition is a sequence of **chapters** in the edition's own order. A chapter is
a sequence of **leaves**, in this order:

1. its superscription, if it has one — kind `title`;
2. its verses in ascending order — kind `verse`;
3. its subscription, if it has one — kind `subscription`.

| kind | `id` |
|---|---|
| `verse` | `BOOK.C.V`, e.g. `JHN.3.16` |
| `title` | `BOOK.C.title`, e.g. `PSA.23.title` |
| `subscription` | `BOOK.C.subscription`, e.g. `HAB.3.subscription` |

A leaf has `text` (a string, possibly empty — sixteen verses in the ASV are empty
by design) and `note` (a string, or *absent*).

```
NOTE(absent)  = F( 0x00 )
NOTE(s)       = F( 0x01 ‖ utf8(s) )            -- so "" is present and empty

leaf_hash     = H( 0x00 ‖ F("colophon-seal-v1/leaf")
                       ‖ F(kind) ‖ F(id) ‖ F(text) ‖ NOTE(note) )
```

An absent footnote and an empty one hash differently on purpose: a verse whose
footnote was silently deleted must not verify.

## 2. The chapter tree

The chapter's root is the Merkle tree hash (`MTH`) of its `leaf_hash` values,
exactly as RFC 6962 §2.1 defines it:

```
MTH([a])       = a
MTH(D[0:n])    = H( 0x01 ‖ MTH(D[0:k]) ‖ MTH(D[k:n]) )
                 where k is the largest power of two strictly less than n
```

A chapter with one leaf has that leaf's hash as its root.

## 3. The edition tree

Each chapter becomes a leaf of the edition tree, bound to its own label so a
chapter cannot be relabelled:

```
chapter_hash = H( 0x00 ‖ F("colophon-seal-v1/chapter") ‖ F(key) ‖ F(chapter_root) )
```

`key` is `BOOK.C` (e.g. `PSA.23`) and `chapter_root` is the 32 raw bytes from §2.

**`text_root` is `MTH` over the `chapter_hash` values, in the edition's chapter
order.** Order is committed to: a chapter moved to another position changes the
root.

## 4. Inclusion proofs

A proof for one leaf is:

- the leaf: `kind`, `id`, `text`, `note`;
- `leaf_index` and `leaf_count` — its position in its chapter and the chapter's size;
- `path` — the RFC 6962 audit path from the leaf to the chapter root;
- the chapter's `key`, its `position` in the edition, `chapter_count`, and its
  audit path to `text_root`.

To verify, compute `leaf_hash`, climb `path` with the algorithm of RFC 9162
§2.1.3.2 to a chapter root, compute `chapter_hash`, climb the chapter's path the
same way, and compare the result to `text_root`.

**A verifier MUST check every leaf's own path.** When several leaves share a chapter
it is tempting to verify the chapter once and trust the rest; that verifies one
leaf per chapter and waves the others through. The first version of both
implementations in this repository did exactly this, and it was found by a
mutation test, not by review. `verify/vectors.json` contains cases that fail
under that shortcut.

The wire format is `GET /proof`, defined in `openapi.yaml`. A verifier MUST also
compare the text it was *shown* with the text that was *proved*; otherwise a host
can display one thing and prove another. `verify/verify.mjs` does this.

## 5. Signing

The publisher signs a **statement**:

```json
{
  "format": "colophon.seal.v1",
  "scheme": "colophon-seal-v1",
  "translation": "asv",
  "editionId": "eng-asv",
  "revisionId": "…",
  "generationId": "…",
  "textRoot": "…64 hex…",
  "chapters": 1189,
  "leaves": 31219,
  "issuer": "Free text: who is vouching, as they wish to be named",
  "issuedAt": "RFC 3339"
}
```

The statement is serialised as JSON with keys in sorted order and no whitespace,
UTF-8. **The envelope carries those exact bytes**, not JSON to be re-serialised:

```json
{ "payload": "base64url(statement bytes)",
  "signature": "base64url(Ed25519 signature over the payload bytes)",
  "publicKey": "base64url(raw 32-byte Ed25519 public key)",
  "keyId": "hex(SHA-256(raw public key))" }
```

A verifier checks the signature over the decoded payload bytes *first*, and only
then parses them. It never re-serialises. Canonicalisation disagreements are a
classic way for a correct signature to fail, or for a statement the signer never
wrote to pass.

`keyId` is what a publisher announces — on their own website, in their own
channels — and what a reader **pins**. A signature with no pinned key proves that
*someone* signed. Anyone can make a key.

### What the statement means for identity

`textRoot` moves exactly when published text moves. `revisionId` moves when the
*source archive* changes and `generationId` when *anything published* changes
(metadata included). A correction to a genre label moves `generationId` and leaves
`textRoot` alone, so it does not invalidate a signature. A parser fix that changes
the text over an identical source archive moves `textRoot` and not `revisionId` —
which is a case only the root can see.

## What this does not do

- **It does not prevent copying.** Nothing here is DRM. It proves authenticity,
  not exclusivity. A copy that carries the publisher's signature and the publisher's
  text is a faithful copy; it says nothing about whether it was licensed.
- **It commits to text, not to meaning.** Verse text, footnotes, superscriptions and
  subscriptions. Not book metadata, not search indexes, not an SBLGNT apparatus, not
  typography a renderer applies later.
- **It does not tell you the key is the publisher's.** That is established outside
  this protocol — by the publisher announcing a `keyId` somewhere you already trust.
- **It does not handle key rotation or revocation.** v1 has neither. A compromised
  key can only be answered by announcing a new `keyId` and re-signing; nothing in
  the protocol tells a verifier the old one is bad. This is the largest known gap.
- **It does not cover the ordering of books, or the canon.** Chapter order is
  committed (§3); which tradition's order a reader prefers is not part of it.
- **It does not commit to what was left out of the source.** The seal is over the
  text this edition serves. Whether that text is a complete and faithful rendering of
  the publisher's original is the publisher's responsibility, and is what the
  coverage ledger in `src/validate.ts` exists to make visible at build time.

## Conformance

An implementation conforms if, for `verify/vectors.json`, it:

1. reproduces every value in `leaf_hashes`, `chapter_roots` and `text_root` from `chapters`;
2. accepts every entry of `bundle.proofs` against `text_root`;
3. accepts `signed` under its own `publicKey`, and rejects the same envelope with one bit of `payload` flipped;
4. rejects every entry of `must_fail` — each one is a proof with one field altered.

The vectors' signing key has a public seed (bytes `1..32`) and signs nothing real.
The synthetic corpus is shaped to reach every branch of the tree: odd sizes, a
one-leaf chapter, a title, a subscription, a footnote, an empty footnote, an empty
verse, and non-ASCII text.

A second implementation in any language is welcome, and is the most useful thing
anyone outside this project could contribute to it.
