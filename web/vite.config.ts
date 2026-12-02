import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { defineConfig, type Plugin, type ResolvedConfig } from "vite";

function appShell(): Plugin {
  let config: ResolvedConfig;
  return {
    name: "wonderswan-app-shell",
    apply: "build",
    configResolved(resolved) { config = resolved; },
    async writeBundle() {
      const dist = resolve(config.root, config.build.outDir);
      const worker = await readFile(join(config.root, "src/service-worker.js"), "utf8");
      const assets = (await readdir(dist, { recursive: true, withFileTypes: true }))
        .filter(entry => entry.isFile())
        .map(entry => relative(dist, join(entry.parentPath, entry.name)))
        .filter(path => path !== "service-worker.js" && !path.endsWith(".map"))
        .sort();
      const shell = JSON.stringify(await Promise.all(assets.map(async path => {
        const url = path.split(sep).map(encodeURIComponent).join("/");
        const hash = createHash("sha256").update(await readFile(join(dist, path))).digest("base64");
        return [url, `sha256-${hash}`];
      })), null, 2);
      const release = createHash("sha256").update(shell).update(worker).digest("hex");
      await writeFile(join(dist, "service-worker.js"),
        `const RELEASE = ${JSON.stringify(release)};\nconst APP_SHELL = ${shell};\n\n${worker}`);
    },
  };
}

export default defineConfig(({ command, isPreview }) => ({
  // Production and its local preview share the GitHub Pages repository subpath.
  base: command === "build" || isPreview ? "/wonderswan-rust/" : "/",
  plugins: [appShell()],
}));
