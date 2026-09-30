/**
 * Serving the seal: what an edition's root is, whether a publisher has signed
 * it, and inclusion proofs for the verses a caller asks about.
 *
 * Like `src/corpus.ts`, editions are statically imported — a Worker has no
 * loader — so registering an edition without adding it here would leave it with
 * no seal. `src/seal.test.ts` fails if the two registries disagree.
 */

import { SIGNATURES } from "./data/signatures.ts";
import * as asvSeal from "./data/asv/seal.ts";
import * as draSeal from "./data/dra/seal.ts";
import * as sblgntSeal from "./data/sblgnt/seal.ts";
import { chapterPosition, sealChapter } from "./seal-chapters.ts";
import {
  SEAL_SCHEME,
  buildChapter,
  storedPath,
  toHex,
  verifyBundle,
  verifySeal,
  type ChapterProof,
  type LeafProof,
  type ProofBundle,
  type SealStatement,
  type SignedSeal,
} from "./seal.ts";

interface SealData {
  readonly TEXT_ROOT: string;
  readonly SEALED_GENERATION_ID: string;
  readonly CHAPTER_COUNT: number;
  readonly LEAF_COUNT: number;
  readonly TOP_TREE: string;
}

const SEALS: Readonly<Record<string, SealData>> = {
  asv: asvSeal,
  dra: draSeal,
  sblgnt: sblgntSeal,
};

/** Editions that carry a seal. */
export const SEALED_TRANSLATIONS: readonly string[] = Object.keys(SEALS);

export function sealDataOf(translation: string): SealData {
  const data = SEALS[translation];
  if (data === undefined) throw new Error(`No seal is embedded for ${translation}`);
  return data;
}

/** Whether a publisher's signature is present for this edition, valid or not. */
export function hasSignature(translation: string): boolean {
  return SIGNATURES[translation] !== undefined;
}

export type SealStatus = "unsigned" | "signed" | "stale" | "invalid";

export interface SealReport {
  readonly textRoot: string;
  readonly chapters: number;
  readonly leaves: number;
  readonly status: SealStatus;
  /** Why a present signature is not counted, when it is not. */
  readonly detail: string | null;
  readonly signed: SignedSeal | null;
  /** The parsed statement, when the signature verified. */
  readonly statement: SealStatement | null;
}

/**
 * The seal as this deployment can vouch for it.
 *
 * `signed` means: the signature verifies, and it is over *this* edition's
 * *current* text root. It deliberately does not compare generation ids — a
 * metadata correction moves the generation over identical text, and forcing a
 * re-signature for that would teach publishers that signing is a chore to be
 * automated, which is the opposite of what a signature is for.
 *
 * It says nothing about whose key it is. That is the reader's to decide, by
 * pinning the key id the publisher announces elsewhere.
 */
export async function sealReport(
  translation: string,
  signatures: Readonly<Record<string, SignedSeal>> = SIGNATURES,
): Promise<SealReport> {
  const data = sealDataOf(translation);
  const base = { textRoot: data.TEXT_ROOT, chapters: data.CHAPTER_COUNT, leaves: data.LEAF_COUNT };
  const signed = signatures[translation] ?? null;
  if (signed === null) {
    return { ...base, status: "unsigned", detail: null, signed: null, statement: null };
  }
  const check = await verifySeal(signed);
  if (!check.ok) {
    return { ...base, status: "invalid", detail: check.reason, signed, statement: null };
  }
  if (check.statement.translation !== translation || check.statement.textRoot !== data.TEXT_ROOT) {
    return {
      ...base,
      status: "stale",
      detail:
        "The signature is valid but covers a different text root than the one now served. " +
        "The text changed after it was signed.",
      signed,
      statement: check.statement,
    };
  }
  return { ...base, status: "signed", detail: null, signed, statement: check.statement };
}

/** A leaf to prove: a verse, or one of a chapter's headings. */
export interface ProofTarget {
  readonly book: string;
  readonly chapter: number;
  /** Verse numbers wanted from this chapter, ascending. */
  readonly verses: readonly number[];
  readonly title: boolean;
  readonly subscription: boolean;
}

/**
 * Builds proofs for the wanted leaves of each chapter.
 *
 * One chapter is hashed per chapter asked about, and the edition-level path
 * comes from stored nodes — see `src/seal.ts`. Before answering, the bundle is
 * checked against the root that was baked in at build time: if the text this
 * Worker serves has drifted from what was sealed, that is a fault here, not bad
 * input, and refusing is the only honest response.
 */
export async function proveTargets(
  translation: string,
  targets: readonly ProofTarget[],
): Promise<ProofBundle> {
  const data = sealDataOf(translation);
  const chapters: ChapterProof[] = [];
  const proofs: LeafProof[] = [];

  for (const target of targets) {
    const position = chapterPosition(translation, target.book, target.chapter);
    if (position === -1) throw new RangeError(`${target.book} ${target.chapter} is not sealed in ${translation}`);
    const chapter = sealChapter(translation, target.book, target.chapter);
    const built = await buildChapter(chapter);

    chapters.push({
      key: chapter.key,
      leaf_count: built.tree.size,
      position,
      path: storedPath(data.TOP_TREE, data.CHAPTER_COUNT, position).map(toHex),
    });

    const wanted = new Set<string>(target.verses.map((verse) => `${chapter.key}.${verse}`));
    if (target.title) wanted.add(`${chapter.key}.title`);
    if (target.subscription) wanted.add(`${chapter.key}.subscription`);
    for (const [leafIndex, leaf] of chapter.leaves.entries()) {
      if (!wanted.has(leaf.id)) continue;
      proofs.push({
        kind: leaf.kind,
        id: leaf.id,
        text: leaf.text,
        note: leaf.note,
        chapter: chapter.key,
        leaf_index: leafIndex,
        path: (await built.tree.path(leafIndex)).map(toHex),
      });
    }
  }

  const bundle: ProofBundle = {
    scheme: SEAL_SCHEME,
    text_root: data.TEXT_ROOT,
    chapter_count: data.CHAPTER_COUNT,
    chapters,
    proofs,
  };
  const failed = await verifyBundle(bundle, data.TEXT_ROOT);
  if (failed.length > 0) {
    throw new Error(
      `Seal mismatch on ${failed.slice(0, 3).join(", ")}: ${translation} serves text that does not ` +
        `match the root it was sealed with. Run bun run seal:build, or find what changed the text.`,
    );
  }
  return bundle;
}
