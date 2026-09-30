/**
 * The seal — a publisher-signed commitment to every word an edition serves,
 * and a proof that any single verse is part of it.
 *
 * Specified in `verify/SPEC.md`; that document, not this file, is the standard.
 * This is one implementation of it. `verify/verify.mjs` is another, written to
 * share no code with this one, and the test vectors in `verify/vectors.json`
 * are what both must agree on.
 *
 * ## What problem this solves
 *
 * A publisher who lets anyone host their text has no way to know the host
 * served it faithfully, and a reader has no way to know either. Every existing
 * answer is "trust the host". This moves the trust to the one party whose word
 * carries weight: the publisher signs a single 32-byte root, and any verse from
 * any host can be proved against it — offline, with no call to anyone.
 *
 * ## The construction
 *
 * RFC 6962's Merkle tree (Certificate Transparency's, so its inclusion-proof
 * algorithm is a published, reviewed one — see RFC 9162 §2.1), in two levels:
 *
 *  - each *chapter* is a tree over its leaves: the superscription if it has one,
 *    every verse in order, the subscription if it has one;
 *  - the *edition* is a tree over its chapters, in the edition's own order.
 *
 * Two levels rather than one flat tree because a proof must be cheap to build
 * on a Worker: a flat tree over 31,102 verses needs all of them hashed to
 * produce one path, while this needs one chapter hashed plus a stored path
 * through ~1,200 chapter nodes. It also makes a chapter's root meaningful on
 * its own.
 *
 * ## What it does not commit to
 *
 * Only what the API serves as text: verse text, footnotes attached to verses,
 * superscriptions and subscriptions. Not book metadata, not search indexes, not
 * the SBLGNT apparatus. A metadata correction therefore moves `generationId`
 * and leaves this root alone — the same distinction `src/identity.ts` draws,
 * and for the same reason.
 *
 * The root moves exactly when published text moves. That is *finer* than
 * `revisionId`, which is derived from the source archive: a parser fix that
 * changes the text over an identical archive moves the root and not the
 * revision. Nothing else in the project can see that. It is the honest
 * anchor for "the words I quoted".
 */

import { canonicalJson } from "./identity.ts";

export const SEAL_SCHEME = "colophon-seal-v1";
export const SEAL_FORMAT = "colophon.seal.v1";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

/** What a leaf is. The kind is hashed into the leaf, so kinds cannot be swapped. */
export type LeafKind = "verse" | "title" | "subscription";

export interface Leaf {
  readonly kind: LeafKind;
  /** `BOOK.C.V`, `BOOK.C.title` or `BOOK.C.subscription`. */
  readonly id: string;
  readonly text: string;
  readonly note: string | null;
}

/** One chapter's leaves, in the order the tree hashes them. */
export interface SealChapter {
  /** `BOOK.C` — hashed into the chapter's node, so a chapter cannot be relabelled. */
  readonly key: string;
  readonly leaves: readonly Leaf[];
}

/* ------------------------------------------------------------------ *
 * Bytes
 * ------------------------------------------------------------------ */

export function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

export function fromHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || /[^0-9a-f]/.test(hex)) {
    throw new Error("Expected lowercase hexadecimal");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let index = 0; index < out.length; index += 1) {
    out[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return out;
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function fromBase64Url(text: string): Uint8Array {
  const padded = text.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}

/** A length-prefixed field: four bytes big-endian, then the bytes. Unambiguous by construction. */
function field(bytes: Uint8Array): Uint8Array {
  const prefix = new Uint8Array(4);
  new DataView(prefix.buffer).setUint32(0, bytes.length, false);
  return concat(prefix, bytes);
}

async function sha256Bytes(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
}

/* ------------------------------------------------------------------ *
 * Hashing
 * ------------------------------------------------------------------ */

const LEAF_PREFIX = Uint8Array.of(0x00);
const NODE_PREFIX = Uint8Array.of(0x01);

const CONTENT_DOMAIN = field(encoder.encode(`${SEAL_SCHEME}/leaf`));
const CHAPTER_DOMAIN = field(encoder.encode(`${SEAL_SCHEME}/chapter`));

/**
 * A footnote's absence is not the empty footnote, and the two must not hash
 * alike: a verse whose note was silently deleted has to fail.
 */
function noteField(note: string | null): Uint8Array {
  return field(note === null ? Uint8Array.of(0x00) : concat(Uint8Array.of(0x01), encoder.encode(note)));
}

/** `SHA-256(0x00 ‖ domain ‖ kind ‖ id ‖ text ‖ note)`, each field length-prefixed. */
export async function leafHash(leaf: Leaf): Promise<Uint8Array> {
  return sha256Bytes(
    concat(
      LEAF_PREFIX,
      CONTENT_DOMAIN,
      field(encoder.encode(leaf.kind)),
      field(encoder.encode(leaf.id)),
      field(encoder.encode(leaf.text)),
      noteField(leaf.note),
    ),
  );
}

/** A chapter's place in the edition tree: its key and its own root, under one hash. */
export async function chapterNodeHash(key: string, chapterRoot: Uint8Array): Promise<Uint8Array> {
  return sha256Bytes(
    concat(LEAF_PREFIX, CHAPTER_DOMAIN, field(encoder.encode(key)), field(chapterRoot)),
  );
}

export async function nodeHash(left: Uint8Array, right: Uint8Array): Promise<Uint8Array> {
  return sha256Bytes(concat(NODE_PREFIX, left, right));
}

/* ------------------------------------------------------------------ *
 * The tree — RFC 6962 §2.1
 * ------------------------------------------------------------------ */

/** The largest power of two strictly less than `n`, for n ≥ 2. */
export function splitPoint(n: number): number {
  if (n < 2) throw new RangeError("A tree of fewer than two leaves has no split");
  let k = 1;
  while (k * 2 < n) k *= 2;
  return k;
}

/** Merkle tree hash over already-hashed leaves, memoised by range. */
export class Tree {
  private readonly memo = new Map<string, Uint8Array>();

  constructor(readonly leafHashes: readonly Uint8Array[]) {
    if (leafHashes.length === 0) throw new RangeError("A seal tree needs at least one leaf");
  }

  get size(): number {
    return this.leafHashes.length;
  }

  async range(lo: number, hi: number): Promise<Uint8Array> {
    if (hi - lo === 1) return this.leafHashes[lo]!;
    const key = `${lo}:${hi}`;
    const cached = this.memo.get(key);
    if (cached !== undefined) return cached;
    const mid = lo + splitPoint(hi - lo);
    // Both halves at once. Awaiting them one after the other measured 42 µs per
    // hash against 5 µs when the digests are issued together, which turned the
    // largest chapter's proof into the slowest request this API serves.
    const [left, right] = await Promise.all([this.range(lo, mid), this.range(mid, hi)]);
    const hash = await nodeHash(left, right);
    this.memo.set(key, hash);
    return hash;
  }

  root(): Promise<Uint8Array> {
    return this.range(0, this.size);
  }

  /** RFC 6962 PATH(m, D[n]), leaf-to-root. */
  async path(index: number): Promise<Uint8Array[]> {
    const ranges = auditRanges(index, this.size);
    return Promise.all(ranges.map(([lo, hi]) => this.range(lo, hi)));
  }
}

/** The subtree ranges an audit path is made of, leaf-to-root. */
export function auditRanges(index: number, size: number): [number, number][] {
  if (index < 0 || index >= size) throw new RangeError(`Leaf ${index} is outside a tree of ${size}`);
  const walk = (lo: number, hi: number): [number, number][] => {
    if (hi - lo === 1) return [];
    const mid = lo + splitPoint(hi - lo);
    return index < mid ? [...walk(lo, mid), [mid, hi]] : [...walk(mid, hi), [lo, mid]];
  };
  return walk(0, size);
}

/** RFC 9162 §2.1.3.2 — the root an inclusion proof implies, or `null` if it is malformed. */
export async function rootFromPath(
  leaf: Uint8Array,
  index: number,
  size: number,
  path: readonly Uint8Array[],
): Promise<Uint8Array | null> {
  if (!Number.isInteger(index) || !Number.isInteger(size) || index < 0 || index >= size) return null;
  let fn = index;
  let sn = size - 1;
  let hash = leaf;
  for (const sibling of path) {
    if (sn === 0) return null;
    if ((fn & 1) === 1 || fn === sn) {
      hash = await nodeHash(sibling, hash);
      if ((fn & 1) === 0) {
        while ((fn & 1) === 0 && fn !== 0) {
          fn >>= 1;
          sn >>= 1;
        }
      }
    } else {
      hash = await nodeHash(hash, sibling);
    }
    fn >>= 1;
    sn >>= 1;
  }
  return sn === 0 ? hash : null;
}

/* ------------------------------------------------------------------ *
 * An edition's tree
 * ------------------------------------------------------------------ */

export interface ChapterTree {
  readonly key: string;
  readonly tree: Tree;
  readonly root: Uint8Array;
}

export async function buildChapter(chapter: SealChapter): Promise<ChapterTree> {
  const tree = new Tree(await Promise.all(chapter.leaves.map(leafHash)));
  return { key: chapter.key, tree, root: await tree.root() };
}

/** The hash of every chapter's node, in edition order — the edition tree's leaves. */
export async function chapterNodeHashes(chapters: readonly SealChapter[]): Promise<Uint8Array[]> {
  const out: Uint8Array[] = [];
  for (const chapter of chapters) {
    const built = await buildChapter(chapter);
    out.push(await chapterNodeHash(built.key, built.root));
  }
  return out;
}

export interface EditionSeal {
  /** Hex, 64 characters. */
  readonly textRoot: string;
  readonly chapters: number;
  readonly leaves: number;
  /**
   * Every node of the edition tree in post-order, hex, concatenated. Stored so a
   * proof needs one chapter hashed rather than every chapter. See {@link storedNode}.
   */
  readonly topTree: string;
}

/** Post-order flattening of the whole edition tree over `leafHashes`. */
export async function sealEdition(chapters: readonly SealChapter[]): Promise<EditionSeal> {
  const leafHashes = await chapterNodeHashes(chapters);
  const out: Uint8Array[] = [];
  const walk = async (lo: number, hi: number): Promise<Uint8Array> => {
    if (hi - lo === 1) {
      out.push(leafHashes[lo]!);
      return leafHashes[lo]!;
    }
    const mid = lo + splitPoint(hi - lo);
    const hash = await nodeHash(await walk(lo, mid), await walk(mid, hi));
    out.push(hash);
    return hash;
  };
  const root = await walk(0, leafHashes.length);
  return {
    textRoot: toHex(root),
    chapters: chapters.length,
    leaves: chapters.reduce((total, chapter) => total + chapter.leaves.length, 0),
    topTree: out.map(toHex).join(""),
  };
}

/**
 * The stored hash of the edition-tree node covering chapters `[lo, hi)`.
 *
 * A node of size s roots a subtree of 2s − 1 nodes laid out contiguously in
 * post-order, left subtree first, so its own position is `base + 2s − 2`.
 * Descend from the root, adding the left subtree's width whenever the target
 * lies to the right.
 */
export function storedNode(topTree: string, total: number, lo: number, hi: number): Uint8Array {
  let a = 0;
  let b = total;
  let base = 0;
  for (;;) {
    if (a === lo && b === hi) {
      const position = base + 2 * (b - a) - 2;
      return fromHex(topTree.slice(position * 64, position * 64 + 64));
    }
    const k = splitPoint(b - a);
    if (hi <= a + k) {
      b = a + k;
    } else if (lo >= a + k) {
      base += 2 * k - 1;
      a += k;
    } else {
      throw new RangeError(`[${lo}, ${hi}) is not a node of a ${total}-leaf tree`);
    }
  }
}

/** Audit path for chapter `index` through the edition tree, from the stored nodes. */
export function storedPath(topTree: string, total: number, index: number): Uint8Array[] {
  return auditRanges(index, total).map(([lo, hi]) => storedNode(topTree, total, lo, hi));
}

/* ------------------------------------------------------------------ *
 * Proofs
 * ------------------------------------------------------------------ */

export interface LeafProof {
  readonly kind: LeafKind;
  readonly id: string;
  readonly text: string;
  readonly note: string | null;
  /** The chapter this leaf is in — a key into the bundle's `chapters`. */
  readonly chapter: string;
  readonly leaf_index: number;
  readonly path: readonly string[];
}

export interface ChapterProof {
  readonly key: string;
  /** How many leaves this chapter's tree has. */
  readonly leaf_count: number;
  /** This chapter's position among the edition's chapters. */
  readonly position: number;
  readonly path: readonly string[];
}

export interface ProofBundle {
  readonly scheme: string;
  readonly text_root: string;
  /** How many chapters the edition tree has. */
  readonly chapter_count: number;
  readonly chapters: readonly ChapterProof[];
  readonly proofs: readonly LeafProof[];
}

/**
 * Checks every proof in a bundle against `expectedRoot`. Returns the ids that
 * failed — empty means every leaf is proved.
 *
 * This is the implementation the server uses to check its own work before it
 * answers; the independent one in `verify/verify.mjs` is what a caller should run.
 */
export async function verifyBundle(bundle: ProofBundle, expectedRoot: string): Promise<string[]> {
  const failed: string[] = [];
  if (bundle.scheme !== SEAL_SCHEME || bundle.text_root !== expectedRoot) {
    return bundle.proofs.map((proof) => proof.id);
  }
  // Pass one, concurrently: the chapter root each leaf implies by its own path.
  // (A climb is a chain of dependent hashes, but separate proofs are independent,
  // and awaiting them one at a time is what made large requests slow.)
  const implied = await Promise.all(
    bundle.proofs.map(async (proof) => {
      const chapter = bundle.chapters.find((candidate) => candidate.key === proof.chapter);
      if (chapter === undefined) return null;
      const root = await rootFromPath(
        await leafHash(proof),
        proof.leaf_index,
        chapter.leaf_count,
        proof.path.map(fromHex),
      );
      return root === null ? null : toHex(root);
    }),
  );

  // Pass two: for each chapter, carry one implied chapter root up to the
  // edition root. Every leaf must then have implied *that same* root; checking a
  // chapter once and trusting the rest would verify one leaf per chapter.
  const firstSeen = new Map<string, Uint8Array>();
  for (const [index, proof] of bundle.proofs.entries()) {
    const root = implied[index];
    if (root !== null && root !== undefined && !firstSeen.has(proof.chapter)) {
      firstSeen.set(proof.chapter, fromHex(root));
    }
  }
  const carried = new Map<string, string | null>(
    await Promise.all(
      [...firstSeen].map(async ([key, chapterRoot]): Promise<[string, string | null]> => {
        const chapter = bundle.chapters.find((candidate) => candidate.key === key)!;
        const top = await rootFromPath(
          await chapterNodeHash(key, chapterRoot),
          chapter.position,
          bundle.chapter_count,
          chapter.path.map(fromHex),
        );
        return [key, top !== null && toHex(top) === expectedRoot ? toHex(chapterRoot) : null];
      }),
    ),
  );
  for (const [index, proof] of bundle.proofs.entries()) {
    const root = implied[index];
    if (root === null || root === undefined || carried.get(proof.chapter) !== root) failed.push(proof.id);
  }
  return failed;
}

/* ------------------------------------------------------------------ *
 * Signing
 * ------------------------------------------------------------------ */

/**
 * What a publisher signs. Deliberately small: which text, which build of it,
 * and the root. Everything else a reader could want is derivable from those.
 */
export interface SealStatement {
  readonly format: typeof SEAL_FORMAT;
  readonly scheme: typeof SEAL_SCHEME;
  readonly translation: string;
  readonly editionId: string;
  readonly revisionId: string;
  readonly generationId: string;
  readonly textRoot: string;
  readonly chapters: number;
  readonly leaves: number;
  /** Who is vouching, as they wish to be named. Free text; the key is what identifies. */
  readonly issuer: string;
  /** RFC 3339. Informational — nothing verifies against it. */
  readonly issuedAt: string;
}

/**
 * The signed envelope. The statement travels as the exact bytes that were
 * signed, not as JSON to be re-serialised: canonicalisation mismatches are a
 * classic way for a correct signature to fail to verify, or worse, to verify a
 * statement the signer never wrote.
 */
export interface SignedSeal {
  /** base64url of the UTF-8 canonical JSON of a {@link SealStatement}. */
  readonly payload: string;
  /** base64url Ed25519 signature over the payload bytes. */
  readonly signature: string;
  /** base64url raw 32-byte Ed25519 public key. */
  readonly publicKey: string;
  /** Hex SHA-256 of the raw public key — what a publisher announces, and a reader pins. */
  readonly keyId: string;
}

export async function keyIdOf(publicKeyRaw: Uint8Array): Promise<string> {
  return toHex(await sha256Bytes(publicKeyRaw));
}

export async function signSeal(
  statement: SealStatement,
  privateKey: CryptoKey,
  publicKeyRaw: Uint8Array,
): Promise<SignedSeal> {
  const payload = encoder.encode(canonicalJson(statement));
  const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", privateKey, payload as BufferSource));
  return {
    payload: toBase64Url(payload),
    signature: toBase64Url(signature),
    publicKey: toBase64Url(publicKeyRaw),
    keyId: await keyIdOf(publicKeyRaw),
  };
}

export type SealCheck =
  | { readonly ok: true; readonly statement: SealStatement }
  | { readonly ok: false; readonly reason: string };

/** Checks the signature and the key id, and parses the statement. Says nothing about *trust* in the key. */
export async function verifySeal(signed: SignedSeal): Promise<SealCheck> {
  try {
    const publicKey = fromBase64Url(signed.publicKey);
    if (publicKey.length !== 32) return { ok: false, reason: "public key is not 32 bytes" };
    if ((await keyIdOf(publicKey)) !== signed.keyId) return { ok: false, reason: "keyId does not match the public key" };
    const key = await crypto.subtle.importKey("raw", publicKey as BufferSource, "Ed25519", false, ["verify"]);
    const payload = fromBase64Url(signed.payload);
    const valid = await crypto.subtle.verify(
      "Ed25519",
      key,
      fromBase64Url(signed.signature) as BufferSource,
      payload as BufferSource,
    );
    if (!valid) return { ok: false, reason: "signature does not verify" };
    const statement = JSON.parse(decoder.decode(payload)) as SealStatement;
    if (statement.format !== SEAL_FORMAT || statement.scheme !== SEAL_SCHEME) {
      return { ok: false, reason: `unrecognised format ${String(statement.format)}` };
    }
    return { ok: true, statement };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : "malformed envelope" };
  }
}
