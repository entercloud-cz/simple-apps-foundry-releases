import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmp } from "./helpers.js";
import {
  CACHE_IMMUTABLE,
  CACHE_SHORT,
  isHashedAsset,
  websiteContentHash,
  websiteDocumentProblems,
  websiteFiles,
  websiteOutputDefault,
  websitePathProblem,
} from "../src/website.js";

/** The content of a public website (ADR-0080 sections 3, 8 and 9): what may be published, how, and its hash. */
function site(files: Record<string, string>): string {
  const dir = tmp("pc-site-");
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  return dir;
}

describe("website content (ADR-0080)", () => {
  it("publishes web files with their type and cache class, sorted, and hashes them", () => {
    const dir = site({ "index.html": "<h1>Hi</h1>", "404.html": "no", "assets/index-B7x2kQ9a.js": "x", "css/site.css": "a{}", ".well-known/security.txt": "c" });
    const { files, problems } = websiteFiles(dir, "npm");
    assert.deepEqual(problems, []);
    assert.deepEqual(files.map((f) => f.path), [".well-known/security.txt", "404.html", "assets/index-B7x2kQ9a.js", "css/site.css", "index.html"]);
    const js = files.find((f) => f.path.endsWith(".js"))!;
    assert.equal(js.contentType, "text/javascript; charset=utf-8");
    assert.equal(js.cacheControl, CACHE_IMMUTABLE);
    assert.equal(files.find((f) => f.path === "index.html")!.cacheControl, CACHE_SHORT);
    assert.equal(files.find((f) => f.path === "index.html")!.sha256, "0f8ca7467b0a55599c03aad0aed980d35f15acafcfa344cfdcd152af3044f7e8");
    assert.equal(files.find((f) => f.path === "index.html")!.size, 11);
    const hash = websiteContentHash(files);
    assert.match(hash, /^sha256:[0-9a-f]{64}$/);
    assert.equal(websiteContentHash([...files].reverse()), hash, "order doesn't matter");
    const plain = websiteFiles(dir, "none");
    assert.notEqual(websiteContentHash(plain.files), hash, "the cache class is part of the hash");
  });

  it("refuses what isn't a web file, hidden files, odd names and links", () => {
    const dir = site({ "index.html": "x", ".env": "SECRET=1", "data/export.csv": "a,b", "my photo.jpg": "j", "keys/server.pem": "k", ".git/config": "g" });
    symlinkSync("/etc/hostname", join(dir, "link.txt"));
    const { files, problems } = websiteFiles(dir, "none");
    assert.deepEqual(files.map((f) => f.path), ["index.html"]);
    const text = problems.join("\n");
    assert.match(text, /^\.env: hidden files/m);
    assert.match(text, /^\.git: hidden files|^\.git\/config: hidden files/m);
    assert.match(text, /^data\/export\.csv: a \.csv file is not a web file/m);
    assert.match(text, /^keys\/server\.pem: a \.pem file/m);
    assert.match(text, /^my photo\.jpg: use only letters/m);
    assert.match(text, /^link\.txt: links are not published/m);
  });

  it("caches only an npm build's hashed assets for a year", () => {
    assert.equal(isHashedAsset("assets/index-B7x2kQ9a.js", "npm"), true);
    assert.equal(isHashedAsset("assets/index-B7x2kQ9a.js", "none"), false, "a plain copy never");
    assert.equal(isHashedAsset("assets/logo-finalver.png", "npm"), false, "no digit");
    assert.equal(isHashedAsset("assets/team-20261128.jpg", "npm"), false, "no letter");
    assert.equal(isHashedAsset("img/index-B7x2kQ9a.js", "npm"), false, "only under assets/");
  });

  it("needs the index and 404 documents at the top, and knows the output defaults", () => {
    assert.deepEqual(websiteDocumentProblems([{ path: "index.html" }, { path: "404.html" }], { indexDocument: "index.html", notFoundDocument: "404.html" }), []);
    assert.equal(websiteDocumentProblems([{ path: "en/index.html" }], { indexDocument: "index.html", notFoundDocument: "404.html" }).length, 2);
    assert.equal(websiteOutputDefault("none"), "public");
    assert.equal(websiteOutputDefault("npm"), "dist");
    assert.equal(websitePathProblem(".well-known/security.txt"), undefined);
    assert.match(websitePathProblem(".well-known") ?? "", /hidden/);
    assert.match(websitePathProblem("README") ?? "", /no extension/);
  });
});
