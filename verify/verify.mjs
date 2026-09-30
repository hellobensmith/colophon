#!/usr/bin/env node
// Colophon seal verifier — colophon-seal-v1.
//
// One file, no dependencies, no imports from the rest of this repository. It runs
// under Node 20+, Bun, Deno and in a browser, and it is written from verify/SPEC.md
// alone. That is the point of it: if it shared code with the server it would prove
// only that the server agrees with itself.
//
//   node verify/verify.mjs <base-url> "<reference>" [--translation asv]
//                          [--pin <key-id>] [--root <hex>]
//
//   --pin   the key id the publisher announced. Without it a signature proves only
//           that *someone* signed — anyone can make a key.
//   --root  check against a root you obtained yourself, and do not consult the
//           server's /seal at all.
//
// Exit status: 0 verified, 1 not verified, 2 usage error.

const SCHEME = "colophon-seal-v1";
const te = new TextEncoder();

/* ---------------------------------------------------------------- bytes */

const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

function unhex(text) {
  if (typeof text !== "string" || text.length % 2 !== 0 || /[^0-9a-f]/.test(text)) {
    throw new Error("malformed hex");
  }
  return Uint8Array.from(text.match(/../g) ?? [], (pair) => parseInt(pair, 16));
}

function unb64url(text) {
  const std = text.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(std + "=".repeat((4 - (std.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function join(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** 4-byte big-endian length, then the bytes. */
function lp(bytes) {
  const head = new Uint8Array(4);
  new DataView(head.buffer).setUint32(0, bytes.length);
  return join(head, bytes);
}

const sha = async (bytes) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));

/* --------------------------------------------------------------- hashing */

/** Hash of one content leaf. `note` is null when there is no footnote — which is not the empty footnote. */
export async function leafHash({ kind, id, text, note }) {
  const noteBytes = note === null || note === undefined ? Uint8Array.of(0) : join(Uint8Array.of(1), te.encode(note));
  return sha(
    join(
      Uint8Array.of(0),
      lp(te.encode(`${SCHEME}/leaf`)),
      lp(te.encode(kind)),
      lp(te.encode(id)),
      lp(te.encode(text)),
      lp(noteBytes),
    ),
  );
}

/** Hash binding a chapter's key to its own root, as a leaf of the edition tree. */
export async function chapterHash(key, chapterRoot) {
  return sha(join(Uint8Array.of(0), lp(te.encode(`${SCHEME}/chapter`)), lp(te.encode(key)), lp(chapterRoot)));
}

const pair = (left, right) => sha(join(Uint8Array.of(1), left, right));

/**
 * The root an inclusion proof implies (RFC 9162 §2.1.3.2), or null if the proof
 * cannot be a proof for a tree of that size.
 */
export async function climb(leaf, index, size, path) {
  if (!Number.isInteger(index) || !Number.isInteger(size) || index < 0 || index >= size) return null;
  let fn = index;
  let sn = size - 1;
  let r = leaf;
  for (const p of path) {
    if (sn === 0) return null;
    if (fn % 2 === 1 || fn === sn) {
      r = await pair(p, r);
      while (fn % 2 === 0 && fn !== 0) {
        fn = Math.floor(fn / 2);
        sn = Math.floor(sn / 2);
      }
    } else {
      r = await pair(r, p);
    }
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  return sn === 0 ? r : null;
}

/* ---------------------------------------------------------------- proofs */

/**
 * Checks every proof in a /proof response against `root`.
 * Returns `{ ok, failures }`; each failure names the leaf and says why.
 */
export async function verifyBundle(bundle, root) {
  const failures = [];
  if (bundle.scheme !== SCHEME) return { ok: false, failures: [`scheme is ${bundle.scheme}, not ${SCHEME}`] };
  if (bundle.text_root !== root) {
    return { ok: false, failures: [`response claims root ${bundle.text_root}, expected ${root}`] };
  }
  if (!Array.isArray(bundle.proofs) || bundle.proofs.length === 0) {
    return { ok: false, failures: ["the response contains no proofs"] };
  }
  // For each chapter: the chapter root that was carried all the way up to the
  // edition root. Every leaf in that chapter must reach *that same* chapter root
  // by its own path — checking the chapter once and trusting the rest would
  // verify one leaf per chapter and wave the others through.
  const proven = new Map();
  for (const proof of bundle.proofs) {
    try {
      const chapter = bundle.chapters.find((c) => c.key === proof.chapter);
      if (chapter === undefined) throw new Error(`no chapter entry ${proof.chapter}`);
      if (!proof.id.startsWith(`${proof.chapter}.`)) throw new Error("leaf id is not inside its chapter");

      const chapterRoot = await climb(await leafHash(proof), proof.leaf_index, chapter.leaf_count, proof.path.map(unhex));
      if (chapterRoot === null) throw new Error("path is not a valid path for that index and chapter size");

      if (!proven.has(chapter.key)) {
        const top = await climb(await chapterHash(chapter.key, chapterRoot), chapter.position, bundle.chapter_count, chapter.path.map(unhex));
        proven.set(chapter.key, top !== null && hex(top) === root ? hex(chapterRoot) : null);
      }
      const expected = proven.get(chapter.key);
      if (expected === null) throw new Error("does not reach the root");
      if (hex(chapterRoot) !== expected) throw new Error("does not reach the root");
    } catch (error) {
      failures.push(`${proof.id}: ${error.message}`);
    }
  }
  return { ok: failures.length === 0, failures };
}

/* ------------------------------------------------------------- signature */

/**
 * Verifies a signed envelope. `pin`, if given, is the key id the publisher announced.
 * Returns `{ ok, statement, keyId, pinned }`; `pinned` is null when nothing was pinned,
 * which means the signature proves consistency and not authorship.
 */
export async function verifySigned(envelope, pin) {
  try {
    const key = unb64url(envelope.publicKey);
    if (key.length !== 32) return { ok: false, reason: "public key is not 32 bytes" };
    const keyId = hex(await sha(key));
    if (keyId !== envelope.keyId) return { ok: false, reason: "keyId does not match the public key" };
    const payload = unb64url(envelope.payload);
    const imported = await crypto.subtle.importKey("raw", key, "Ed25519", false, ["verify"]);
    if (!(await crypto.subtle.verify("Ed25519", imported, unb64url(envelope.signature), payload))) {
      return { ok: false, reason: "signature does not verify" };
    }
    const statement = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload));
    if (statement.scheme !== SCHEME) return { ok: false, reason: `unrecognised scheme ${statement.scheme}` };
    return { ok: true, statement, keyId, pinned: pin === undefined ? null : pin === keyId };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

/* -------------------------------------------------------- against a host */

/**
 * The whole check, against a live host. Fetches the passage *and* its proofs and
 * requires them to agree word for word — a host must not be able to show one text
 * and prove another.
 */
export async function verifyHost(base, reference, { translation, pin, root } = {}) {
  const query = (path, extra = {}) => {
    const url = new URL(path, base);
    url.searchParams.set("ref", reference);
    if (translation) url.searchParams.set("translation", translation);
    for (const [k, v] of Object.entries(extra)) url.searchParams.set(k, v);
    return url;
  };
  const get = async (url) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url.pathname} answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return res.json();
  };

  const report = { root: null, rootSource: null, signature: null, proofs: null, shown: null, ok: false, problems: /** @type {string[]} */ ([]) };

  const bundle = await get(query("/proof"));
  const passage = await get(query("/passages"));

  // Where the root comes from decides what the result means.
  if (root !== undefined) {
    report.root = root;
    report.rootSource = "supplied by you";
  } else {
    const sealUrl = new URL("/seal", base);
    if (translation) sealUrl.searchParams.set("translation", translation);
    const seal = await get(sealUrl);
    if (seal.signed === null) {
      report.rootSource = "the host's own claim — nobody has signed it";
      report.root = seal.text_root;
      report.signature = { present: false };
    } else {
      const checked = await verifySigned(seal.signed, pin);
      if (!checked.ok) {
        report.problems.push(`signature: ${checked.reason}`);
      } else {
        report.signature = {
          present: true,
          keyId: checked.keyId,
          pinned: checked.pinned,
          issuer: checked.statement.issuer,
          issuedAt: checked.statement.issuedAt,
        };
        report.root = checked.statement.textRoot;
        report.rootSource = checked.pinned === true ? "signed by the key you pinned" : "signed by an unpinned key";
        if (checked.pinned === false) report.problems.push(`signed by ${checked.keyId}, not the pinned ${pin}`);
        if (checked.statement.translation !== bundle.translation.id) {
          report.problems.push("the signature is for a different translation");
        }
      }
    }
  }
  if (pin !== undefined && report.signature?.pinned !== true && root === undefined) {
    report.problems.push("a key was pinned but no signature by it was found");
  }

  if (report.root !== null) {
    const checked = await verifyBundle(bundle, report.root);
    report.proofs = { checked: bundle.proofs.length, failures: checked.failures };
    report.problems.push(...checked.failures);
  }

  // The text a reader was shown must be the text that was proved.
  const proved = new Map(bundle.proofs.map((p) => [p.id, p]));
  let shown = 0;
  for (const verse of passage.verses) {
    if (verse.verse === 0) continue; // a superscription shown as verse 0 under Hebrew numbering; proved by its own leaf
    shown += 1;
    const p = proved.get(verse.id);
    if (p === undefined) report.problems.push(`${verse.id}: shown but not proved`);
    else if (p.text !== verse.text || p.note !== verse.note) report.problems.push(`${verse.id}: shown text differs from proved text`);
  }
  report.shown = shown;

  report.ok = report.problems.length === 0 && report.root !== null;
  return report;
}

/* ------------------------------------------------------------------- CLI */

async function main(argv) {
  const args = argv.slice(2);
  const flag = (name) => {
    const at = args.indexOf(`--${name}`);
    if (at === -1) return undefined;
    const [, value] = args.splice(at, 2);
    return value;
  };
  const translation = flag("translation");
  const pin = flag("pin");
  const root = flag("root");
  const [base, reference] = args;
  if (!base || !reference) {
    console.error('usage: verify.mjs <base-url> "<reference>" [--translation id] [--pin <key-id>] [--root <hex>]');
    return 2;
  }

  const report = await verifyHost(base, reference, { translation, pin, root });
  const say = (label, value) => console.log(`${label.padEnd(11)}${value}`);
  say("root", report.root ?? "(none)");
  say("root from", report.rootSource ?? "(unknown)");
  if (report.signature?.present) {
    say("signed by", `${report.signature.keyId}${report.signature.issuer ? `  (${report.signature.issuer})` : ""}`);
    say("pinned", report.signature.pinned === null ? "no — anyone can make a key; pass --pin to say whose you trust" : report.signature.pinned ? "yes" : "NO — a different key");
  }
  if (report.proofs) say("proofs", `${String(report.proofs.checked - report.proofs.failures.length)} of ${String(report.proofs.checked)} reach the root`);
  if (report.shown !== null) say("shown", `${String(report.shown)} verses returned by /passages, each matched to its proof`);
  for (const problem of report.problems) console.log(`  ✗ ${problem}`);

  if (!report.ok) {
    console.log("\nNOT VERIFIED");
    return 1;
  }
  const authored = report.signature?.pinned === true || root !== undefined;
  console.log(
    authored
      ? "\nVERIFIED — this text is in the edition the root commits to."
      : "\nVERIFIED AGAINST THE HOST'S OWN ROOT — internally consistent, but nothing ties it to a publisher. " +
          "Pin a key, or supply --root from the publisher, to establish that.",
  );
  return 0;
}

if (typeof process !== "undefined" && (process.argv?.[1] ?? "").endsWith("verify.mjs")) {
  main(process.argv).then(
    (code) => process.exit(code),
    (error) => {
      console.error(`verify: ${error.message}`);
      process.exit(1);
    },
  );
}
