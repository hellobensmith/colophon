/**
 * The seal is a claim about every word an edition serves, so these tests are
 * built to fail loudly when it stops being true — and to check the claim with
 * code that did not write it.
 *
 * Two implementations exist on purpose: `src/seal.ts` builds and serves, and
 * `verify/verify.mjs` checks, sharing nothing. Most tests here run the verifier
 * against what the server produced. A shared bug would pass a self-check; it
 * cannot pass this one unless it is also in a second, independently written file.
 */
import { afterAll, describe, expect, test } from "bun:test";

import app from "./index.ts";
import { identityOf, verseAt } from "./corpus.ts";
import {
  buildChapter,
  fromBase64Url,
  leafHash,
  rootFromPath,
  sealEdition,
  signSeal,
  storedPath,
  toHex,
  verifyBundle as verifyBundleInternal,
  verifySeal,
  type LeafProof,
  type ProofBundle,
  type SealStatement,
  type SignedSeal,
} from "./seal.ts";
import { chapterOrder, sealChapters } from "./seal-chapters.ts";
import { sealDataOf, sealReport, SEALED_TRANSLATIONS } from "./seal-serve.ts";
import { TRANSLATION_IDS } from "./translations.ts";
import * as independent from "../verify/verify.mjs";

const VECTORS = JSON.parse(await Bun.file(new URL("../verify/vectors.json", import.meta.url)).text()) as {
  chapters: Parameters<typeof sealEdition>[0];
  leaf_hashes: Record<string, string>;
  chapter_roots: Record<string, string>;
  text_root: string;
  bundle: ProofBundle;
  signed: SignedSeal;
  must_fail: { why: string; mutate: { proof: string; set: Record<string, unknown> } }[];
};

describe("test vectors", () => {
  test("the server-side implementation reproduces every hash and the root", async () => {
    const seal = await sealEdition(VECTORS.chapters);
    expect(seal.textRoot).toBe(VECTORS.text_root);
    for (const chapter of VECTORS.chapters) {
      for (const leaf of chapter.leaves) {
        expect(toHex(await leafHash(leaf))).toBe(VECTORS.leaf_hashes[leaf.id]!);
      }
      expect(toHex((await buildChapter(chapter)).root)).toBe(VECTORS.chapter_roots[chapter.key]!);
    }
  });

  test("the independent verifier accepts every proof against the root", async () => {
    const result = await independent.verifyBundle(VECTORS.bundle, VECTORS.text_root);
    expect(result.failures).toEqual([]);
    expect(VECTORS.bundle.proofs.length).toBe(19);
  });

  test("both implementations reject every must-fail mutation", async () => {
    expect(VECTORS.must_fail.length).toBeGreaterThanOrEqual(6);
    for (const { why, mutate } of VECTORS.must_fail) {
      const tampered = structuredClone(VECTORS.bundle);
      const proof = tampered.proofs.find((candidate) => candidate.id === mutate.proof)!;
      Object.assign(proof, mutate.set);
      const theirs = await independent.verifyBundle(tampered as never, VECTORS.text_root);
      const ours = await verifyBundleInternal(tampered, VECTORS.text_root);
      expect({ why, independent: theirs.ok, internal: ours.length === 0 }).toEqual({
        why,
        independent: false,
        internal: false,
      });
    }
  });

  test("the published signature verifies in both implementations, and survives no edit", async () => {
    expect((await verifySeal(VECTORS.signed)).ok).toBe(true);
    expect((await independent.verifySigned(VECTORS.signed)).ok).toBe(true);

    const payload = fromBase64Url(VECTORS.signed.payload);
    payload[payload.length - 3]! ^= 1;
    const edited = { ...VECTORS.signed, payload: btoa(String.fromCharCode(...payload)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "") };
    expect((await verifySeal(edited)).ok).toBe(false);
    expect((await independent.verifySigned(edited)).ok).toBe(false);
  });

  test("a leaf with no footnote and a leaf with an empty footnote hash differently", async () => {
    const base = { kind: "verse" as const, id: "X.1.1", text: "t" };
    expect(toHex(await leafHash({ ...base, note: null }))).not.toBe(toHex(await leafHash({ ...base, note: "" })));
  });

  test("field boundaries cannot be shifted: moving a word from text to note changes the hash", async () => {
    const a = await leafHash({ kind: "verse", id: "X.1.1", text: "ab", note: "c" });
    const b = await leafHash({ kind: "verse", id: "X.1.1", text: "a", note: "bc" });
    expect(toHex(a)).not.toBe(toHex(b));
  });
});

describe("every edition's seal matches the text it serves", () => {
  test("every registered edition has a seal, and nothing else does", () => {
    expect([...SEALED_TRANSLATIONS].sort()).toEqual([...TRANSLATION_IDS].sort());
  });

  for (const id of TRANSLATION_IDS) {
    test(`${id}: root recomputes from the served text, and the seal is not behind the data`, async () => {
      const data = sealDataOf(id);
      const chapters = sealChapters(id);
      const seal = await sealEdition(chapters);

      // If this fails after a rebuild, run `bun run seal:build`. If it fails
      // without one, the text changed under a seal that still claims it.
      expect(seal.textRoot).toBe(data.TEXT_ROOT);
      expect(seal.topTree).toBe(data.TOP_TREE);
      expect(data.SEALED_GENERATION_ID).toBe(identityOf(id).generationId);
      expect(data.CHAPTER_COUNT).toBe(chapters.length);
      expect(data.LEAF_COUNT).toBe(chapters.reduce((total, chapter) => total + chapter.leaves.length, 0));
      expect(data.TOP_TREE.length).toBe((2 * data.CHAPTER_COUNT - 1) * 64);
    });

    test(`${id}: every verse is a leaf exactly once, in order`, () => {
      const verses = sealChapters(id).flatMap((chapter) => chapter.leaves).filter((leaf) => leaf.kind === "verse");
      expect(verses.length).toBe(sealDataOf(id).LEAF_COUNT - titlesAndSubscriptions(id));
      expect(new Set(verses.map((leaf) => leaf.id)).size).toBe(verses.length);
      // Spot-check that the leaves are the served words, not a copy of them.
      const first = verseAt(1, id);
      expect(verses[0]).toEqual({ kind: "verse", id: first.id, text: first.text, note: first.note });
    });

    test(`${id}: the stored edition path for EVERY chapter reaches the root, by the independent verifier`, async () => {
      const data = sealDataOf(id);
      const chapters = sealChapters(id);
      for (const [position, chapter] of chapters.entries()) {
        const built = await buildChapter(chapter);
        const top = await independent.climb(
          await independent.chapterHash(chapter.key, built.root),
          position,
          data.CHAPTER_COUNT,
          storedPath(data.TOP_TREE, data.CHAPTER_COUNT, position),
        );
        if (top === null || toHex(top) !== data.TEXT_ROOT) throw new Error(`${chapter.key} does not reach the root`);
      }
    });
  }
});

function titlesAndSubscriptions(id: string): number {
  return sealChapters(id)
    .flatMap((chapter) => chapter.leaves)
    .filter((leaf) => leaf.kind !== "verse").length;
}

describe("changing one character of any verse in a chapter changes the root", () => {
  // A mutation test over a whole chapter, including the longest one: if any
  // leaf, or any position in the tree, were not actually covered, one of these
  // would still verify.
  for (const [id, book, chapter] of [
    ["asv", "PSA", 119],
    ["asv", "HAB", 3],
    ["dra", "EST", 14],
    ["sblgnt", "JHN", 1],
  ] as const) {
    test(`${id} ${book} ${chapter}`, async () => {
      const data = sealDataOf(id);
      const position = chapterOrder(id).findIndex(([b, c]) => b === book && c === chapter);
      const sealed = sealChapters(id)[position]!;
      const built = await buildChapter(sealed);
      const path = storedPath(data.TOP_TREE, data.CHAPTER_COUNT, position);

      const rootWith = async (leaves: typeof sealed.leaves): Promise<string> => {
        const changed = await buildChapter({ key: sealed.key, leaves });
        const top = await rootFromPath(
          await (await import("./seal.ts")).chapterNodeHash(sealed.key, changed.root),
          position,
          data.CHAPTER_COUNT,
          path,
        );
        return toHex(top!);
      };
      expect(await rootWith(sealed.leaves)).toBe(data.TEXT_ROOT);
      expect(built.tree.size).toBe(sealed.leaves.length);

      for (const index of sealed.leaves.keys()) {
        const leaves = sealed.leaves.map((leaf, at) =>
          at === index ? { ...leaf, text: leaf.text + "." } : leaf,
        );
        expect(await rootWith(leaves)).not.toBe(data.TEXT_ROOT);
      }
      // Dropping a leaf, reordering two, or appending one must each be caught too.
      expect(await rootWith(sealed.leaves.slice(0, -1))).not.toBe(data.TEXT_ROOT);
      expect(await rootWith([...sealed.leaves].reverse())).not.toBe(data.TEXT_ROOT);
      expect(await rootWith([...sealed.leaves, sealed.leaves[0]!])).not.toBe(data.TEXT_ROOT);
    });
  }
});

describe("GET /seal", () => {
  test("reports the root, the identities, and that nobody has signed yet", async () => {
    const body = (await (await app.request("/seal")).json()) as Record<string, unknown>;
    const data = sealDataOf("asv");
    expect(body["text_root"]).toBe(data.TEXT_ROOT);
    expect(body["revision_id"]).toBe(identityOf("asv").revisionId);
    expect(body["generation_id"]).toBe(identityOf("asv").generationId);
    expect(body["scheme"]).toBe("colophon-seal-v1");
    expect(body["status"]).toBe("unsigned");
    expect(body["signed"]).toBeNull();
  });

  test("answers for the edition asked for, and refuses an unknown one", async () => {
    const dra = (await (await app.request("/seal?translation=dra")).json()) as { text_root: string };
    expect(dra.text_root).toBe(sealDataOf("dra").TEXT_ROOT);
    expect((await app.request("/seal?translation=nope")).status).toBe(404);
  });
});

/** Signs the real ASV root with a throwaway key, for the status tests. */
async function signedWith(root: string, translation = "asv"): Promise<SignedSeal> {
  const pair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const raw = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const statement: SealStatement = {
    format: "colophon.seal.v1",
    scheme: "colophon-seal-v1",
    translation,
    editionId: identityOf(translation).editionId,
    revisionId: identityOf(translation).revisionId,
    generationId: identityOf(translation).generationId,
    textRoot: root,
    chapters: sealDataOf(translation).CHAPTER_COUNT,
    leaves: sealDataOf(translation).LEAF_COUNT,
    issuer: "test",
    issuedAt: "2026-01-01T00:00:00Z",
  };
  return signSeal(statement, pair.privateKey, raw);
}

describe("signature status", () => {
  test("a valid signature over the current root is signed", async () => {
    const signature = await signedWith(sealDataOf("asv").TEXT_ROOT);
    const report = await sealReport("asv", { asv: signature });
    expect(report.status).toBe("signed");
    expect(report.statement?.issuer).toBe("test");
  });

  test("a valid signature over an older root is stale, not signed and not dropped", async () => {
    const signature = await signedWith("f".repeat(64));
    const report = await sealReport("asv", { asv: signature });
    expect(report.status).toBe("stale");
    expect(report.detail).toContain("text changed");
  });

  test("a signature over another edition's root is not accepted for this one", async () => {
    const signature = await signedWith(sealDataOf("dra").TEXT_ROOT, "dra");
    expect((await sealReport("asv", { asv: signature })).status).toBe("stale");
  });

  test("a doctored signature is invalid", async () => {
    const good = await signedWith(sealDataOf("asv").TEXT_ROOT);
    const flipped = fromBase64Url(good.signature);
    flipped[0]! ^= 1;
    const bad = { ...good, signature: btoa(String.fromCharCode(...flipped)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "") };
    expect((await sealReport("asv", { asv: bad })).status).toBe("invalid");
  });

  test("a key id that does not match the key is invalid", async () => {
    const good = await signedWith(sealDataOf("asv").TEXT_ROOT);
    expect((await sealReport("asv", { asv: { ...good, keyId: "0".repeat(64) } })).status).toBe("invalid");
  });
});

type Editable = Omit<ProofBundle, "proofs"> & { proofs: { -readonly [K in keyof LeafProof]: LeafProof[K] }[] };

describe("GET /proof", () => {
  test("proves a verse, and the independent verifier accepts it against the sealed root", async () => {
    const body = (await (await app.request("/proof?ref=John+3:16")).json()) as ProofBundle & { reference: string };
    expect(body.proofs.map((proof) => proof.id)).toEqual(["JHN.3.16"]);
    expect(body.proofs[0]!.text).toBe(await passageText("John 3:16"));
    const result = await independent.verifyBundle(body as never, sealDataOf("asv").TEXT_ROOT);
    expect(result).toEqual({ ok: true, failures: [] });
  });

  test("a titled psalm's superscription is proved with verse 1, its subscription with the last verse", async () => {
    const psalm = (await (await app.request("/proof?ref=Psalm+23:1-2")).json()) as ProofBundle;
    expect(psalm.proofs.map((proof) => proof.kind)).toEqual(["title", "verse", "verse"]);
    const habakkuk = (await (await app.request("/proof?ref=Habakkuk+3:18-19")).json()) as ProofBundle;
    expect(habakkuk.proofs.map((proof) => proof.kind)).toEqual(["verse", "verse", "subscription"]);
    const middle = (await (await app.request("/proof?ref=Psalm+23:3")).json()) as ProofBundle;
    expect(middle.proofs.map((proof) => proof.kind)).toEqual(["verse"]);
  });

  test("a footnoted, empty verse is proved with its note", async () => {
    const body = (await (await app.request("/proof?ref=Matthew+17:21")).json()) as ProofBundle;
    expect(body.proofs[0]!.text).toBe("");
    expect(body.proofs[0]!.note).toContain("But this kind goeth not out");
    expect((await independent.verifyBundle(body as never, sealDataOf("asv").TEXT_ROOT)).ok).toBe(true);
  });

  test("works across chapters and books, and for every edition", async () => {
    for (const [ref, translation] of [
      ["Genesis 1:31-2:2", "asv"],
      ["Esther 14:1", "dra"],
      ["Jude 1:1", "sblgnt"],
      ["Romans 16:24", "sblgnt"],
    ] as const) {
      const body = (await (await app.request(`/proof?ref=${encodeURIComponent(ref)}&translation=${translation}`)).json()) as ProofBundle;
      expect(body.proofs.length).toBeGreaterThan(0);
      expect(await independent.verifyBundle(body as never, sealDataOf(translation).TEXT_ROOT)).toEqual({ ok: true, failures: [] });
    }
  });

  test("tampering with a served word is caught, and so is moving it under another id", async () => {
    const body = (await (await app.request("/proof?ref=Genesis+1:1-3")).json()) as ProofBundle;
    const root = sealDataOf("asv").TEXT_ROOT;

    const edited = structuredClone(body) as Editable;
    edited.proofs[1] = { ...edited.proofs[1]!, text: edited.proofs[1]!.text.replace("earth", "Earth") };
    expect((await independent.verifyBundle(edited as never, root)).ok).toBe(false);

    const swapped = structuredClone(body) as Editable;
    swapped.proofs[0] = { ...swapped.proofs[0]!, text: body.proofs[1]!.text };
    expect((await independent.verifyBundle(swapped as never, root)).ok).toBe(false);

    const rerooted = { ...structuredClone(body), text_root: "0".repeat(64) };
    expect((await independent.verifyBundle(rerooted as never, root)).ok).toBe(false);
  });

  test("refuses what would cost too much, and says why", async () => {
    const verses = await app.request("/proof?ref=Psalm+119:1-101");
    expect(verses.status).toBe(413);
    const chapters = await app.request("/proof?ref=Psalm+131:1-135:21");
    expect(chapters.status).toBe(413);
    expect(((await chapters.json()) as { detail: string }).detail).toContain("each chapter is hashed");
  });

  test("bad input is a 400 or 404, exactly as /passages answers it", async () => {
    expect((await app.request("/proof")).status).toBe(400);
    expect((await app.request("/proof?ref=Jo+3:16")).status).toBe(400);
    expect((await app.request("/proof?ref=John+3:99")).status).toBe(404);
    expect((await app.request("/proof?ref=John+3:16&translation=nope")).status).toBe(404);
  });
});

async function passageText(ref: string): Promise<string> {
  const body = (await (await app.request(`/passages?ref=${encodeURIComponent(ref)}`)).json()) as { verses: { text: string }[] };
  return body.verses[0]!.text;
}

describe("verifying against a live host — the whole check, over HTTP", () => {
  const server = Bun.serve({ port: 0, fetch: (request) => app.fetch(request) });
  const base = `http://localhost:${server.port}`;
  afterAll(() => server.stop(true));

  test("an honest host verifies, and is honest about what that does and does not establish", async () => {
    const report = await independent.verifyHost(base, "Psalm 23");
    expect(report.ok).toBe(true);
    expect(report.rootSource).toContain("nobody has signed it");
    expect(report.signature).toEqual({ present: false });
    expect(report.proofs).toEqual({ checked: 7, failures: [] });
    expect(report.shown).toBe(6);
  });

  test("a root supplied by the caller is trusted over the host's", async () => {
    const good = await independent.verifyHost(base, "John 3:16", { root: sealDataOf("asv").TEXT_ROOT });
    expect(good.ok).toBe(true);
    expect(good.rootSource).toBe("supplied by you");
    const bad = await independent.verifyHost(base, "John 3:16", { root: "a".repeat(64) });
    expect(bad.ok).toBe(false);
  });

  test("a host that shows one text and proves another is caught", async () => {
    const liar = Bun.serve({
      port: 0,
      fetch: async (request) => {
        const response = await app.fetch(request);
        if (new URL(request.url).pathname !== "/passages") return response;
        const body = (await response.json()) as { verses: { text: string }[] };
        body.verses[0]!.text = body.verses[0]!.text.replace("God", "god");
        return Response.json(body);
      },
    });
    const report = await independent.verifyHost(`http://localhost:${liar.port}`, "Genesis 1:1");
    expect(report.ok).toBe(false);
    expect(report.problems.join(" ")).toContain("shown text differs from proved text");
    await liar.stop(true);
  });

  test("a host that alters the proved text is caught by the root", async () => {
    const forger = Bun.serve({
      port: 0,
      fetch: async (request) => {
        const response = await app.fetch(request);
        if (new URL(request.url).pathname === "/health") return response;
        const body = (await response.json()) as { proofs?: { text: string }[]; verses?: { text: string }[] };
        for (const list of [body.proofs, body.verses]) {
          if (list !== undefined) list[0]!.text = list[0]!.text.replace("God", "god");
        }
        return Response.json(body);
      },
    });
    const report = await independent.verifyHost(`http://localhost:${forger.port}`, "Genesis 1:1");
    expect(report.ok).toBe(false);
    expect(report.proofs!.failures.length).toBeGreaterThan(0);
    await forger.stop(true);
  });

  test("a signed host verifies as authored only when the pinned key is the signer's", async () => {
    const signed = await signedWith(sealDataOf("asv").TEXT_ROOT);
    const signedHost = Bun.serve({
      port: 0,
      fetch: async (request) => {
        const response = await app.fetch(request);
        if (new URL(request.url).pathname !== "/seal") return response;
        const body = (await response.json()) as Record<string, unknown>;
        return Response.json({ ...body, status: "signed", signed });
      },
    });
    const at = `http://localhost:${signedHost.port}`;

    const unpinned = await independent.verifyHost(at, "John 3:16");
    expect(unpinned.ok).toBe(true);
    expect(unpinned.signature?.pinned).toBeNull();
    expect(unpinned.rootSource).toBe("signed by an unpinned key");

    const pinned = await independent.verifyHost(at, "John 3:16", { pin: signed.keyId });
    expect(pinned.ok).toBe(true);
    expect(pinned.rootSource).toBe("signed by the key you pinned");

    const wrong = await independent.verifyHost(at, "John 3:16", { pin: "b".repeat(64) });
    expect(wrong.ok).toBe(false);
    expect(wrong.problems.join(" ")).toContain("not the pinned");
    await signedHost.stop(true);
  });

  test("the CLI verifies under Node, a runtime that shares nothing with this one", async () => {
    const node = Bun.which("node");
    if (node === null) return; // CI images without Node skip; the library path above still ran
    // Async on purpose: the server under test lives in this process, so a
    // synchronous spawn would block the very event loop the CLI is calling.
    const cwd = new URL("..", import.meta.url).pathname;
    const run = Bun.spawn([node, "verify/verify.mjs", base, "John 3:16"], { cwd, stdout: "pipe", stderr: "pipe" });
    expect(await run.exited).toBe(0);
    expect(await new Response(run.stdout).text()).toContain("1 of 1 reach the root");
    const refused = Bun.spawn([node, "verify/verify.mjs", base, "John 3:16", "--root", "c".repeat(64)], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await refused.exited).toBe(1);
    expect(await new Response(refused.stdout).text()).toContain("NOT VERIFIED");
  });
});
