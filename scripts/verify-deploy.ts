/**
 * After a deploy, confirm production serves the data this checkout built.
 *
 * For every edition under src/data, ask production for one verse and compare
 * its `x-generation-id` with the committed manifest. A cache-buster sends each
 * request past the platform cache to the Worker itself, since a deploy does not
 * purge that cache (see docs/STATE.md, "Traps").
 *
 * What this proves: the published data matches. What it cannot prove: that a
 * code-only change went out, because GENERATION_ID covers the build manifest,
 * not the Worker's code. Wrangler's own exit status covers that half.
 *
 *   bun scripts/verify-deploy.ts [base-url]
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";

const base = process.argv[2] ?? "https://colophon.hellobensmith.workers.dev";
const dataDir = join(import.meta.dir, "../src/data");
const ATTEMPTS = 6;
const WAIT_MS = 5_000;

const editions = readdirSync(dataDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort((a, b) => a.localeCompare(b, "en"));

async function servedGeneration(id: string): Promise<string | null> {
  const url = `${base}/passages?ref=${encodeURIComponent("John 1:1")}&translation=${id}&deploycheck=${Date.now()}`;
  let response: Response;
  try {
    response = await fetch(url);
  } catch (error) {
    // A network blip right after a deploy is retried by the caller, not fatal.
    console.warn(`  ${id}: request failed: ${String(error)}`);
    return null;
  }
  if (!response.ok) {
    console.warn(`  ${id}: HTTP ${response.status}`);
    return null;
  }
  return response.headers.get("x-generation-id");
}

let failures = 0;
for (const id of editions) {
  const manifest: unknown = JSON.parse(await Bun.file(join(dataDir, id, "manifest.json")).text());
  if (
    typeof manifest !== "object" || manifest === null ||
    !("generationId" in manifest) || typeof manifest.generationId !== "string"
  ) {
    throw new Error(`src/data/${id}/manifest.json has no string generationId`);
  }
  let served: string | null = null;
  // Isolates still running the previous version can answer for a few seconds.
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    served = await servedGeneration(id);
    if (served === manifest.generationId) break;
    if (attempt < ATTEMPTS) await Bun.sleep(WAIT_MS);
  }
  const ok = served === manifest.generationId;
  if (!ok) failures++;
  console.log(
    `${ok ? "ok  " : "FAIL"} ${id.padEnd(8)} expected ${manifest.generationId.slice(0, 12)}, served ${served?.slice(0, 12) ?? "no response"}`,
  );
}

if (failures > 0) {
  console.error(`${failures} edition(s) not serving the committed build.`);
  process.exit(1);
}
console.log(`Production serves the committed build for all ${editions.length} editions.`);
