# For publishers

Colophon is open-source software that serves a Scripture text over a clean API,
plus a standard — the **seal** — that lets anyone prove a verse they were served
is a verse you published.

It holds nobody's text. You run it, on your infrastructure, under your terms, and
you sign your own text with a key only you hold. Nothing here asks your permission
or requires you to ask ours.

This document says what that gives you, what it costs to adopt today, and — because
you would find out anyway — what it does not do.

## The problem, in your terms

The moment your text is served by anyone but you, three things stop being
knowable:

1. **Whether it is intact.** A host, a cache, a CDN, an app developer's "cleanup"
   pass, a bad OCR of a screenshot. A footnote is dropped, a verse renumbered, a
   curly quote flattened, a bracketed disputed passage "repaired". The conformance
   suite in this repository ran seven public Scripture APIs through the same
   semantic questions; the failures that matter most are the ones where the caller
   cannot tell the answer is wrong — `John 3:99` returning John 3:1 under HTTP 200.
2. **Which text it is.** "ESV" or "NIV" or "ASV" names a family of printings, not a
   revision. Editions get corrected. An app quoting last year's text and a host
   serving this year's are both "the text".
3. **Whether the reader can check.** Today, no. The reader trusts the host, and the
   host trusts its own copy.

## What the seal does

You sign one 32-byte value — the root of a Merkle tree over every verse, footnote,
superscription and subscription you publish. From then on, **any verse from any
host can be proved against your signature, offline, with no call to you or to us**:

```bash
node verify/verify.mjs https://your-host.example "John 3:16" --pin <your key id>
# root       90f66336…
# signed by  <your key id>  (Your Publishing House)
# pinned     yes
# proofs     1 of 1 reach the root
# VERIFIED — this text is in the edition the root commits to.
```

The verifier is one file with no dependencies. It runs in Node, Bun, Deno and a
browser, and it is written from [`verify/SPEC.md`](../verify/SPEC.md) alone, sharing
no code with the server. A host cannot show one text and prove another: the verifier
fetches the passage and the proof and requires them to agree word for word.

The construction is not new. It is RFC 6962's Merkle tree — the one Certificate
Transparency runs on — with Ed25519 signatures. What this project contributes is
fitting it to Scripture's actual structure (chapters, superscriptions, footnoted
empty verses) and serving per-verse proofs from an ordinary API. **To my knowledge
nothing else in this space does this; I have not surveyed beyond the seven APIs in
`conformance/`, which do not probe for it.** Treat "nobody has done this" as a claim
to check, not one that has been.

### One consequence worth stating

The seal commits to *words*, independent of how they were shipped. Measured on the
ASV: built from eBible's USFX and built from its USFM bundle, the two builds get
**different** `revision_id` and `generation_id` — they came from different archives —
and the **identical** text root `90f6633641072b39…`. So you can change your export
format, your toolchain or your host, and prove the words did not move. That is
something no identifier in the project could say before the seal, and it is the
answer to "we're re-exporting from our typesetting system — how do we know nothing
changed?"

## Your text stays yours

- **No central service.** The reference deployment is a demonstration. Nothing in the
  protocol calls it.
- **No key custody by anyone but you.** `bun scripts/seal.ts keygen` refuses to write
  a private key inside the repository. Colophon never sees it.
- **No permission needed.** Apache-2.0 code; the edition data in this repository is
  public domain or CC BY 4.0 and is licensed as each edition says. Yours is licensed
  as you say.
- **Your terms travel with your text.** Every response carries the edition's
  `license`, `license_url` and `attribution` — see `GET /translations` — so a
  consumer learns its obligations from the API rather than from prose it may never read.

## What is measured, not asserted

| Claim | Evidence |
|---|---|
| A rebuild from source reproduces the published identifiers byte for byte | ASV and DRA rebuilt from ebible.org on 29 September 2026: `src/data/` identical, seal included |
| The text is not silently lossy | Coverage ledger: every source character is emitted somewhere or dropped somewhere, and the totals must balance or the build refuses to emit. DRA: 4,652,766 source = 4,645,927 emitted + 3,559 dropped + 3,280 unattributed |
| The API does what its spec says | `bun run check:contract`: 76 of 76 responses conform to `openapi.yaml` |
| The seal's proofs are correct | 40 tests, including a mutation test over every leaf of the longest chapters, and the server's output checked by a second implementation under Node |
| It fits on a normal Worker | 5.08 MB gzip with all three editions and their seals, against a 10 MB limit on the paid plan (`wrangler deploy --dry-run`, 29 September 2026) |
| A proof is cheap | Local: ~2 ms for one verse, ~20 ms for 100 verses of the longest chapter. **Production is roughly four times slower than local**; these are floors, and production CPU for `/proof` has not been measured |

## What adopting it costs today — the honest part

Running the API and signing an edition you already have in **USFX, USFM or USX** works
now: an ASV built end to end from a USFM bundle reaches "all assertions passed" and
seals. But:

- **Adding an edition means editing TypeScript.** Registering a new text touches
  `src/canon.ts`, `src/translations.ts`, `src/corpus.ts`, `src/seal-serve.ts`,
  `scripts/editions.ts` and an authored expectation set in `src/expectations/` —
  about six files by hand. A publisher should not have to do this. It is the largest
  gap between this pitch and the product, and the next thing to fix: one
  `edition.json` and a generated registry.
- **The expectation set is authored, deliberately.** The build refuses to emit until a
  human has read what the source contains (`build:data --report`) and written down what
  it must contain. That is the point — a gate written from the output agrees with
  whatever it was fed — but it is work, and the USFM ground truth in this repository is
  scoped to eBible's marker profile, not to USFM as a format. A file using other
  markers will trip the parity check on its first run.
- **Key rotation and revocation do not exist in v1.** If your key is compromised, the
  only remedy is to announce a new key id and re-sign; nothing tells a verifier the old
  one is bad. See the spec.
- **The seal has had no outside review.** The parts are standard; how they are assembled
  is one person's and one AI's work. One real flaw was found in it during development —
  both implementations verified only the first leaf of each chapter — and it was found by
  a mutation test rather than by reading. Expect more, and a cryptographer's read is the
  most valuable thing a publisher's security team could give this.
- **No quotation limits per edition.** A single cap of 500 verses per passage applies to
  everything. Publishers commonly need per-license limits; this is not built.
- **It does not stop copying.** Nothing here is DRM and nothing in it could be. The seal
  proves a text is authentic; it cannot make it exclusive.

## What we would ask of you

Not a licence to your text — this project never needs one.

1. **A pilot edition.** One text you already hold in USFM/USX, built and sealed on your
   own infrastructure, so the six-file registration is exercised by someone who is not
   its author. It will fail somewhere; that is the value.
2. **A read of the spec.** [`verify/SPEC.md`](../verify/SPEC.md) is short. The gaps you
   would want closed before signing your name to it are the roadmap.
3. **A second implementation.** In whatever language your systems run. The vectors in
   [`verify/vectors.json`](../verify/vectors.json) are the conformance test.

## Try it now

```bash
git clone https://github.com/hellobensmith/colophon && cd colophon && bun install
bun test                                   # includes the seal's tests
bun run dev                                # http://localhost:8787
node verify/verify.mjs http://localhost:8787 "Psalm 23"
```

Then break it: change one character in `src/data/asv/text.ts`, restart, and ask for that
verse. `/proof` answers 500 rather than prove text that no longer matches the sealed root,
and the verifier exits 1; a chapter you did not touch still proves. (Tried on Genesis 1:1,
29 September 2026.) Note what this shows and what it does not: `/passages` keeps serving
the altered verse without complaint. The seal lets anyone *detect* a change; it does not
stop a host from making one.

To sign an edition with a key of your own:

```bash
bun scripts/seal.ts keygen ~/.colophon/seal-key.json     # prints the key id; announce it first
bun scripts/seal.ts sign --key ~/.colophon/seal-key.json --issuer "Your Publishing House"
bun run deploy
```
