# Colophon — durable invariants

Short on purpose. These are the things a future session cannot re-derive by
reading the code quickly, and which are expensive to get wrong.

**Start by reading `docs/STATE.md`** — where the project is, what is next, which
decisions are already settled and why, and the facts that were costly to
establish. It exists so nothing here has to be worked out twice.

## What this is for

Colophon is not merely a Bible API. It is a standard and a reference implementation good enough that
anyone holding a Scripture text — including a copyright holder no aggregator can
serve — can run it themselves, on their own infrastructure, without asking
permission. The project is free and ungatekept precisely because it holds
nobody's text.

## Identity

Two identifiers, never conflated:

- **`REVISION_ID`** — what the text *is*. Derived from the source archive alone.
  Moves only when eBible republishes. Anything anchored into the text binds to
  this.
- **`GENERATION_ID`** — what was *published*. Derived from the whole build
  manifest. Moves whenever anything published changes, including a metadata
  correction over identical text. Cache keys belong to this.

A single identifier gets one of those two wrong, always. Correcting a genre
label must retire caches but must not invalidate a saved coordinate.

## Data

- The corpus is embedded in the Worker. There is no database, by measurement:
  1.93 MB gzip against a 3 MB limit, 4 ms median CPU against 10 ms.
- `src/data/*` is generated. Never edit it; run `bun run build:data`.
- Ingest is deterministic — the same source produces the same `GENERATION_ID`.
  Map iteration order, timestamps in hashed payloads, and locale-dependent
  sorting are the usual ways that breaks.
- The build refuses to emit anything unless every assertion in `src/validate.ts`
  passes.

## The parser

- USFX is milestone-based: `<v/>` marks a start, text follows as a *sibling*.
  A DOM reading of `<v>` returns empty strings for all 31,102 verses.
- **Every source element must have a role in `ELEMENT_ROLES`.** An unclassified
  element stops the build. This is what makes a future edition that wraps the
  divine name or the words of Jesus visible instead of silently flattened.
- The coverage ledger proves no source text disappears: every character is
  emitted somewhere or dropped somewhere, and the totals must agree.
- `<d>` is both a superscription and a subscription; only position separates
  them. Habakkuk 3 is the one subscription in the corpus.

## Search

- One tokenizer, `src/tokenize.ts`, shared by the index builder and the query
  path. Tokenizing them differently fails silently — both sides look correct and
  the result is empty.
- The corpus contains **no ASCII apostrophes**; all 1,999 are U+2019. It also
  uses æ, ï and ü in about twenty-six proper nouns. Both are folded for search
  only; the served text keeps the typography as printed.
- Terms are ANDed, so `total` means what it says.
- Ranking literal matches above morphological relatives was tried and rejected —
  it buried `spake`, `saith` and `went`. See the README.

## The seal

`src/seal.ts` implements `verify/SPEC.md`; `verify/verify.mjs` implements it again,
sharing nothing. Both exist on purpose.

- **`TEXT_ROOT` is not a third identity.** It is a pure function of the text the API
  serves and moves exactly when that text does. It is deliberately outside the
  generation manifest: a metadata correction must not invalidate a publisher's
  signature. Do not fold it into `GENERATION_ID`, and do not treat it as a replacement
  for `REVISION_ID` — it is the finer anchor (a parser fix moves it and not the
  revision), not the same one.
- **Never let a check share code with the thing it checks.** The server verifies its own
  proofs before answering, and tests verify the server's output with `verify/verify.mjs`.
  A shared bug passes a self-check. Keep the verifier free of imports from `src/`.
- **Verify every leaf's own path.** Both implementations once verified only the first
  leaf of each chapter and waved the rest through; a mutation test found it. Any change
  to verification must keep `must_fail` in `verify/vectors.json` failing.
- **The seal must never be behind the data.** `build:data` recomputes it; `bun test`
  fails if `SEALED_GENERATION_ID` or the root disagrees with the served text. If it does,
  run `bun run seal:build` — do not edit the test.
- **Never generate, hold or commit a signing key.** Signing is the publisher's act, with
  a key only they hold. `scripts/seal.ts keygen` refuses to write inside the repo, and
  `.gitignore` excludes key files. `src/data/signatures.ts` is empty until a publisher
  signs; do not fill it with a test key.
- **Changing the scheme means a new scheme id.** Anything that changes a hash preimage,
  the tree shape or the statement is `colophon-seal-v2`, not an edit — a signature made
  under v1 must keep meaning what it meant.

## Conformance

`conformance/` measures seven public Scripture APIs against the same semantic
questions. It is published for transparency, not criticism: every project in it
is solving the same problem without a shared contract, and this project's API is
a subject in the table rather than the judge.

Two rules keep it honest, both learned the hard way. An adapter must never tidy
away behaviour — passing markup through unchanged is the point. And read the
target's own documentation before reporting anything: a finding against
bolls.life was withdrawn on discovering their ASV is titled "with Strong's
numbers", so the markup was the advertised product.

## Measurement

- Local timings are not production CPU. Production isolates measured roughly
  four times slower. Use `wrangler tail` for anything load-bearing.
- Cold-start cost lands on whichever request an isolate serves first, whatever
  that request is.
