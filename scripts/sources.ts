/**
 * Where a text comes from, and in what shape.
 *
 * Until now the build could only fetch a public archive from eBible. That is
 * exactly backwards from what this project is for: eBible carries the texts that
 * are already free, and the publisher who most needs to run their own instance
 * is the one whose text no aggregator may serve. They cannot put a file on
 * eBible, and should not have to.
 *
 * So a source is either an archive to download or a path on disk that someone
 * handed you. The rest of the build does not care which.
 */

import { existsSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

export type Source =
  | {
      /** A public USFX archive published by eBible.org. */
      readonly kind: "ebible";
      readonly sourceId: string;
    }
  | {
      /**
       * A path on this machine: a single USFX or USX file, or a directory of
       * per-book USX files as a Digital Bible Library bundle ships them.
       *
       * Nothing is uploaded and nothing is fetched. The text stays where the
       * publisher put it.
       */
      readonly kind: "local";
      readonly path: string;
    };

export interface SourceDocument {
  /** The source text to parse — USFX, USX, or USFM, per `detectFormat()`. */
  readonly text: string;
  /** Human-readable location for the build log. */
  readonly origin: string;
  /** Bytes the identity is derived from — the archive, or the files as read. */
  readonly bytes: Uint8Array;
}

/** Per-book file extensions a bundle may use. */
const BOOK_EXTENSIONS = new Set([".usx", ".usfm", ".sfm", ".xml"]);

/**
 * Reads a local source into a single document.
 *
 * A directory is read as a per-book bundle: every book file, in filename order,
 * concatenated inside one wrapper so the parser sees one stream. Filename order
 * is what DBL bundles rely on to express canonical order, and sorting is done
 * with an explicit comparator rather than the default, whose behaviour depends
 * on locale.
 */
export async function readLocal(target: string): Promise<SourceDocument> {
  const resolved = path.resolve(target);

  if (!existsSync(resolved)) {
    throw new Error(
      `No such source: ${target}. Pass --source with a path to a USFX file, ` +
        `a USX file, or a directory of .usx files.`,
    );
  }

  if (statSync(resolved).isFile()) {
    const bytes = new Uint8Array(await Bun.file(resolved).arrayBuffer());
    return {
      text: new TextDecoder().decode(bytes),
      origin: resolved,
      bytes,
    };
  }

  const entries = (await readdir(resolved))
    .filter((name) => BOOK_EXTENSIONS.has(path.extname(name).toLowerCase()))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  if (entries.length === 0) {
    throw new Error(
      `${target} holds no .usx, .usfm, .sfm or .xml files. A Digital Bible ` +
        `Library bundle keeps them under a "release/USX_1" directory or ` +
        `similar; point --source at the directory that actually holds them.`,
    );
  }

  const parts: string[] = [];
  const chunks: Uint8Array[] = [];
  for (const entry of entries) {
    const file = Bun.file(path.join(resolved, entry));
    const bytes = new Uint8Array(await file.arrayBuffer());
    parts.push(new TextDecoder().decode(bytes));
    chunks.push(bytes);
  }

  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const bytes = new Uint8Array(total);
  let cursor = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, cursor);
    cursor += chunk.byteLength;
  }

  return {
    text: parts.join("\n"),
    origin: `${resolved} (${entries.length} files)`,
    bytes,
  };
}

/** Validate the complete build command before choosing an edition or opening a source. */
export function dataBuildOptions(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      translation: { type: "string" },
      source: { type: "string" },
      "apparatus-source": { type: "string" },
      report: { type: "boolean", default: false },
    },
  });
  for (const [name, value] of Object.entries(values)) {
    if (value === "") throw new Error(`--${name} needs a value`);
  }
  return values;
}
