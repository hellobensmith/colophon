import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Run = (command: readonly string[]) => Promise<{ code: number; out: string }>;

/** Deploy a uniquely named probe, measure its gzip size and retire it. */
export async function probeBundleLimit(targetMiB: number, run: Run): Promise<number> {
  const name = `colophon-probe-${randomUUID()}`;
  const directory = await mkdtemp(join(tmpdir(), "colophon-probe-"));
  try {
    const padding = randomBytes(targetMiB * 1024 * 1024).toString("base64");
    await Bun.write(join(directory, "index.ts"),
      `const pad = "${padding}";\nexport default { fetch: () => new Response(pad) };\n`);
    await Bun.write(join(directory, "wrangler.toml"),
      `name = "${name}"\nmain = "index.ts"\ncompatibility_date = "2026-09-02"\n`);

    const deploy = await run(["wrangler", "deploy", "--cwd", directory]);
    if (deploy.code !== 0) throw new Error(`Deployment of ${name} failed (exit ${deploy.code})`);
    const cleanup = await run(["wrangler", "delete", "--cwd", directory, "--name", name, "--force"]);
    if (cleanup.code !== 0) throw new Error(`Probe cleanup failed for ${name}`);

    const size = deploy.out.match(/gzip:\s*([\d.]+)\s*KiB/);
    const measured = Number(size?.[1]) / 1024;
    if (!Number.isFinite(measured) || measured < targetMiB) {
      throw new Error(`Could not confirm a deployed gzip size of at least ${targetMiB} MiB`);
    }
    return measured;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
