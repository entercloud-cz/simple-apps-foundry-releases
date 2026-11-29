// Vite, for the local preview (npm run dev) and the optional build (npm run build).
//
// The website lives in public/ and is published as it is (platform.yaml website.build: none). With
// website.build: npm the pipeline runs `npm ci --ignore-scripts` and `npm run build` and publishes dist/
// instead: every page of public/ is an entry, its CSS and JavaScript go to dist/assets/ with a content hash
// in the name (cached for a year by the platform), and every other file (images, robots.txt, the theme)
// is copied as it is.
import { readdirSync, readFileSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { defineConfig } from "vite";

const root = resolve(import.meta.dirname, "public");

/** Every file below public/, as a path relative to it (no hidden files: they are never published). */
function filesOf(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name.startsWith(".")) return [];
    const abs = join(dir, e.name);
    return e.isDirectory() ? filesOf(abs) : [relative(root, abs).split("\\").join("/")];
  });
}

const BUNDLED = new Set([".html", ".css", ".js", ".mjs"]);

/** Copies the files Vite doesn't bundle (images, fonts, robots.txt, ...) to the same path in dist/. */
function copyOtherFiles() {
  return {
    name: "copy-other-files",
    generateBundle() {
      for (const file of filesOf(root)) {
        if (BUNDLED.has(extname(file).toLowerCase())) continue;
        this.emitFile({ type: "asset", fileName: file, source: readFileSync(join(root, file)) });
      }
    },
  };
}

export default defineConfig({
  root,
  publicDir: false,
  plugins: [copyOtherFiles()],
  build: {
    outDir: resolve(import.meta.dirname, "dist"),
    emptyOutDir: true,
    assetsDir: "assets",
    rollupOptions: {
      input: Object.fromEntries(
        filesOf(root)
          .filter((f) => f.endsWith(".html"))
          .map((f) => [f.replace(/\.html$/, ""), join(root, f)]),
      ),
    },
  },
});
