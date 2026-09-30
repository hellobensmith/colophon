#!/usr/bin/env node
// Runs verify/vectors.json through verify/verify.mjs using nothing but the runtime.
// No test framework, no Bun, no imports from src/: it exists so the verifier can be
// confirmed on a runtime that shares nothing with the server that produced the vectors.
//
//   node verify/selftest.mjs

import { readFileSync } from "node:fs";
import { leafHash, verifyBundle, verifySigned } from "./verify.mjs";

const vectors = JSON.parse(readFileSync(new URL("./vectors.json", import.meta.url), "utf8"));
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const problems = [];
const expect = (ok, what) => {
  if (!ok) problems.push(what);
};

for (const chapter of vectors.chapters) {
  for (const leaf of chapter.leaves) {
    expect(hex(await leafHash(leaf)) === vectors.leaf_hashes[leaf.id], `leaf hash ${leaf.id}`);
  }
}

const good = await verifyBundle(vectors.bundle, vectors.text_root);
expect(good.ok, `every proof verifies (${good.failures.join("; ")})`);
expect(vectors.bundle.proofs.length === 19, "the bundle has all 19 leaves");

for (const { why, mutate } of vectors.must_fail) {
  const tampered = structuredClone(vectors.bundle);
  Object.assign(tampered.proofs.find((p) => p.id === mutate.proof), mutate.set);
  expect(!(await verifyBundle(tampered, vectors.text_root)).ok, `must fail: ${why}`);
}

const signed = await verifySigned(vectors.signed);
expect(signed.ok && signed.statement.textRoot === vectors.text_root, "the published signature verifies and names the root");
const flipped = { ...vectors.signed, signature: vectors.signed.signature.replace(/^./, (c) => (c === "A" ? "B" : "A")) };
expect(!(await verifySigned(flipped)).ok, "a doctored signature is rejected");

if (problems.length > 0) {
  console.error(`FAILED (${problems.length}):\n  - ${problems.join("\n  - ")}`);
  process.exit(1);
}
console.log(
  `ok — ${vectors.bundle.proofs.length} leaves, ${vectors.must_fail.length} must-fail cases, signature, on ` +
    `${typeof Bun === "undefined" ? `Node ${process.version}` : `Bun ${Bun.version}`}`,
);
