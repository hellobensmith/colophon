/**
 * The source layer is what makes the pitch honest.
 *
 * "Run this with your own text" was not true while the build could only fetch a
 * public archive from eBible: the publisher who most needs to self-host is the
 * one whose edition no aggregator may carry, and they have nothing to point a
 * URL at. These tests cover reading what someone hands you instead.
 */
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { dataBuildOptions, readLocal } from "./sources.ts";

let dir = "";

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "colophon-source-"));
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe("a single file handed over directly", () => {
  test("is read whole, and its bytes are what identity binds to", async () => {
    const file = path.join(dir, "one.xml");
    await Bun.write(file, "<usfx>a</usfx>");
    const source = await readLocal(file);
    expect(source.text).toBe("<usfx>a</usfx>");
    expect(source.bytes.byteLength).toBe(14);
    expect(source.origin).toContain("one.xml");
  });
});

describe("a directory of per-book files, as a DBL bundle ships them", () => {
  test("is concatenated in filename order, not filesystem order", async () => {
    const bundle = path.join(dir, "bundle");
    await mkdir(bundle, { recursive: true });
    // Written out of order on purpose.
    await Bun.write(path.join(bundle, "03-LEV.usx"), "<usx>lev</usx>");
    await Bun.write(path.join(bundle, "01-GEN.usx"), "<usx>gen</usx>");
    await Bun.write(path.join(bundle, "02-EXO.usx"), "<usx>exo</usx>");
    // Anything that is not a book file is ignored.
    await Bun.write(path.join(bundle, "metadata.json"), "{}");

    const source = await readLocal(bundle);
    expect(source.text.indexOf("gen")).toBeLessThan(source.text.indexOf("exo"));
    expect(source.text.indexOf("exo")).toBeLessThan(source.text.indexOf("lev"));
    expect(source.text).not.toContain("{}");
    expect(source.origin).toContain("3 files");
  });

  test("reading it twice gives byte-identical results", async () => {
    // Ingest has to be deterministic: the same files must produce the same
    // revision id, so the ordering cannot depend on how the directory is read.
    const bundle = path.join(dir, "bundle");
    const first = await readLocal(bundle);
    const second = await readLocal(bundle);
    expect(second.text).toBe(first.text);
    expect([...second.bytes]).toEqual([...first.bytes]);
  });
});

describe("it refuses rather than guessing", () => {
  test("a path that does not exist says so, and says what is accepted", async () => {
    // bun-types declares .rejects.toThrow() as returning void; it's genuinely async at runtime.
    // oxlint-disable-next-line typescript/await-thenable
    await expect(readLocal(path.join(dir, "nope"))).rejects.toThrow(/No such source/);
  });

  test("a directory with no book files points at the likely mistake", async () => {
    const empty = path.join(dir, "empty");
    await mkdir(empty, { recursive: true });
    await Bun.write(path.join(empty, "readme.txt"), "hello");
    // bun-types declares .rejects.toThrow() as returning void; it's genuinely async at runtime.
    // oxlint-disable-next-line typescript/await-thenable
    await expect(readLocal(empty)).rejects.toThrow(/no \.usx, \.usfm/);
  });

  test("invalid build options fail before the default edition can be selected", () => {
    for (const args of [["--source"], ["--source", "--report"], ["--source="], ["--translation"], ["--translaton", "dra"]]) {
      expect(() => dataBuildOptions(args)).toThrow();
    }
  });
});

describe("build inputs", () => {
  test("absent source selects the registered archive", () => {
    expect(dataBuildOptions(["--translation", "dra"]).source).toBeUndefined();
  });

  test("independent text and apparatus paths are preserved", () => {
    const args = ["--source", "./text/", "--apparatus-source", "./notes/"];
    expect(dataBuildOptions(args)).toMatchObject({ source: "./text/", "apparatus-source": "./notes/" });
  });
});
