import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { probeBundleLimit } from "./probe-bundle-limit.ts";

test("bundle probes create and retire their own Worker even if the size check fails", async () => {
  const names = new Set<string>();
  for (const valid of [true, false]) {
    let directory = "";
    let deleted = false;
    const probe = probeBundleLimit(1, async (command) => {
      if (command[1] === "deploy") {
        directory = command[command.indexOf("--cwd") + 1]!;
        const code = await Bun.file(join(directory, "index.ts")).arrayBuffer();
        return { code: 0, out: valid ? `gzip: ${Bun.gzipSync(code).length / 1024} KiB` : "" };
      }
      const name = command[command.indexOf("--name") + 1]!;
      const config = await Bun.file(join(directory, "wrangler.toml")).text();
      expect(config).toContain(`name = "${name}"`);
      expect(command).toEqual(["wrangler", "delete", "--cwd", directory, "--name", name, "--force"]);
      names.add(name);
      deleted = true;
      return { code: 0, out: "" };
    });
    if (valid) expect(await probe).toBeGreaterThanOrEqual(1);
    else expect(await probe.catch((error: Error) => error.message)).toContain("gzip size");
    expect(deleted).toBe(true);
    expect(existsSync(directory)).toBe(false);
  }
  expect(names.size).toBe(2);
});
