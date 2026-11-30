import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmp } from "./helpers.js";
import { serveWebsite, websiteFileFor } from "../src/preview/serve.js";

/**
 * `platform preview` of a public website (ADR-0080 amended 2026-11-30): the CLI serves public/ itself, as the platform
 * publishes it (no npm, no dev server), on 127.0.0.1 only and never outside the folder.
 */
function site(): string {
  const dir = tmp("pc-preview-site-");
  const pub = join(dir, "public");
  mkdirSync(join(pub, "events"), { recursive: true });
  mkdirSync(join(pub, "css"), { recursive: true });
  writeFileSync(join(pub, "index.html"), "<h1>Start</h1>");
  writeFileSync(join(pub, "404.html"), "<h1>Not found</h1>");
  writeFileSync(join(pub, "events", "index.html"), "<h1>Events</h1>");
  writeFileSync(join(pub, "css", "site.css"), "body{}");
  writeFileSync(join(dir, "platform.yaml"), "kind: website\n");
  symlinkSync(join(dir, "platform.yaml"), join(pub, "outside.txt"));
  return pub;
}

describe("platform preview: a website's own server", () => {
  it("maps addresses to files inside public/ only", () => {
    const pub = site();
    assert.match(websiteFileFor(pub, "/") ?? "", /index\.html$/);
    assert.match(websiteFileFor(pub, "/events/") ?? "", /events[\\/]index\.html$/);
    assert.match(websiteFileFor(pub, "/events") ?? "", /events[\\/]index\.html$/, "a folder answers with its index page");
    assert.equal(websiteFileFor(pub, "/../platform.yaml"), undefined);
    assert.equal(websiteFileFor(pub, "/%2e%2e/platform.yaml"), undefined);
    assert.equal(websiteFileFor(pub, "/outside.txt"), undefined, "a link out of the folder is never followed");
    assert.equal(websiteFileFor(pub, "/missing.html"), undefined);
  });

  it("serves the pages with the platform's types and no-cache, a missing address with 404.html and the status 404", async () => {
    const server = await serveWebsite(site());
    try {
      assert.equal(server.url.hostname, "127.0.0.1");
      const home = await fetch(new URL("/", server.url));
      assert.equal(home.status, 200);
      assert.equal(home.headers.get("content-type"), "text/html; charset=utf-8");
      assert.equal(home.headers.get("cache-control"), "no-cache");
      assert.equal(await home.text(), "<h1>Start</h1>");
      const css = await fetch(new URL("/css/site.css", server.url));
      assert.equal(css.headers.get("content-type"), "text/css; charset=utf-8");
      await css.text();
      const missing = await fetch(new URL("/no-such-page", server.url));
      assert.equal(missing.status, 404);
      assert.equal(await missing.text(), "<h1>Not found</h1>");
      const post = await fetch(new URL("/", server.url), { method: "POST" });
      assert.equal(post.status, 405);
      await post.text();
    } finally {
      await server.close();
    }
  });
});
