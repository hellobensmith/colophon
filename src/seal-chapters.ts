/**
 * An edition's text, arranged as the seal's tree sees it.
 *
 * Kept apart from the serving code in `src/seal-serve.ts` for a build-order
 * reason, not a tidy one: the generator that writes `src/data/<id>/seal.ts`
 * has to read the corpus, and the serving code imports what the generator
 * writes. One module doing both could never be run for the first time.
 *
 * Reads through `src/corpus.ts` — the same path a request takes — rather than
 * from the ingest's in-memory document. That is deliberate. What is sealed is
 * what is *served*, and a second view of the text built at ingest time is one
 * more place for the two to quietly disagree.
 */

import { descriptiveTitle, subscription, verseAt } from "./corpus.ts";
import type { Leaf, SealChapter } from "./seal.ts";
import { resolveTranslation, versificationOf } from "./translations.ts";

/** Every chapter an edition serves, in the edition's own order, as `[book, chapter]`. */
export function chapterOrder(translation: string): readonly (readonly [string, number])[] {
  const cached = ORDERS.get(translation);
  if (cached !== undefined) return cached;
  const { verseCounts } = resolveTranslation(translation);
  const order: (readonly [string, number])[] = [];
  for (const book of versificationOf(translation).order) {
    const chapters = verseCounts[book]?.length ?? 0;
    for (let chapter = 1; chapter <= chapters; chapter += 1) order.push([book, chapter]);
  }
  ORDERS.set(translation, order);
  return order;
}

const ORDERS = new Map<string, readonly (readonly [string, number])[]>();

/** A chapter's position among the edition's chapters, or -1 if it has none there. */
export function chapterPosition(translation: string, book: string, chapter: number): number {
  return chapterOrder(translation).findIndex(([b, c]) => b === book && c === chapter);
}

/**
 * One chapter's leaves: superscription, verses in order, subscription.
 *
 * The superscription and subscription are leaves in their own right. They are
 * text the API serves and a publisher would object to seeing changed, and
 * leaving them out would make the seal quietly narrower than it reads.
 */
export function sealChapter(translation: string, book: string, chapter: number): SealChapter {
  const { verseCounts } = resolveTranslation(translation);
  const count = verseCounts[book]?.[chapter - 1];
  if (count === undefined) throw new RangeError(`${book} ${chapter} is not in ${translation}`);

  const versification = versificationOf(translation);
  const first = versification.bookStart.get(book)! + versification.chapterOffset.get(book)![chapter - 1]!;
  const key = `${book}.${chapter}`;
  const leaves: Leaf[] = [];

  const title = descriptiveTitle(book, chapter, translation);
  if (title !== null) leaves.push({ kind: "title", id: `${key}.title`, text: title, note: null });

  for (let offset = 0; offset < count; offset += 1) {
    const verse = verseAt(first + offset, translation);
    leaves.push({ kind: "verse", id: verse.id, text: verse.text, note: verse.note });
  }

  const closing = subscription(book, chapter, translation);
  if (closing !== null) {
    leaves.push({ kind: "subscription", id: `${key}.subscription`, text: closing, note: null });
  }
  return { key, leaves };
}

/** The whole edition. Used by the generator and by tests; a request never needs it. */
export function sealChapters(translation: string): SealChapter[] {
  return chapterOrder(translation).map(([book, chapter]) => sealChapter(translation, book, chapter));
}
