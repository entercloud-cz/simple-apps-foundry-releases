---
name: website-content
description: Use when adding, changing or removing pages, text, images, PDFs, fonts or other files of this public website, when linking between pages, when changing the 404 page, or when the user wants to put something on the website. Also use when platform check reports PC070, PC071, PC072 or a secret, and before publishing anything that might not be meant for the public.
---

# Website content

Everything in the published folder (`public/`, or `dist/` with `website.build: npm`) is public:
anyone on the internet can read every file, and search engines find them. There is no sign-in and no
"hidden" page: a file nobody links to can still be found.

## Before you publish anything: is it meant for the public?

Ask the user when in doubt, and refuse politely when the answer is no.

| Fine | Never |
|---|---|
| texts the owner wrote for visitors, product and event information, opening hours | internal documents, minutes, plans, drafts, anything marked internal or confidential |
| the team's shared contact address | a person's private phone number, private email or home address |
| photos the people in them agreed to | photos of people who didn't agree, screenshots of internal tools or mails |
| public price lists, public PDFs | customer, employee or order data in any form (also not as a "download") |
| | passwords, keys, tokens, connection strings, even "hidden" in JavaScript or HTML comments |

The pipeline scans the files for secrets and refuses the run; the platform team reviews nothing on
the pages themselves. You are the last check: say so to the user when something looks private.

## Files the platform publishes

`platform check` checks the published folder (PC072); the pipeline checks it again.

- **Web files only**: `html`/`htm`, `css`, `js`/`mjs`, `json`, `map`, `webmanifest`, `txt`, `xml`,
  `svg`, `png`, `jpg`/`jpeg`, `gif`, `webp`, `avif`, `ico`, `woff2`/`woff`/`ttf`/`otf`, `pdf`, `mp4`,
  `webm`, `mp3`, `wasm`. Nothing else: no `.csv`, `.xlsx`, `.docx`, `.sql`, `.db`, `.zip`, `.pem`,
  `.key`. Turn a document into a PDF or a page.
- **Names**: letters, digits and `-` `_` `.` `~` `@` `+` only. No spaces, no accents, no `#` or `?`:
  `team-photo-2026.jpg`, not `Team Photo (2026).JPG`. Lower case is easiest: addresses are
  case-sensitive (`/About.html` and `/about.html` are different pages).
- **No hidden files or folders** (names starting with `.`) except `.well-known/` (e.g.
  `security.txt`).
- **No links** (symbolic links): copy the file.
- **Limits**: at most 10,000 files and 500 MB in total. Keep images small (below).

## The two special pages

- `index.html` at the top is the start page. A folder's `index.html` is that folder's page too:
  `public/events/index.html` answers `/events/`.
- `404.html` at the top is shown, with the status 404, for every address the website doesn't have,
  at any depth. So its links and its CSS must be **root-relative** (`/css/site.css`, `/`), never
  relative (`css/site.css`). Keep a link back to the start page.

Their names come from the app definition in the portal (`index.html` and `404.html` unless the
platform team set others); `platform check` checks these two (PC071).

## Pages

- Start from an existing page: copy `public/index.html`, keep the `<head>` (the
  Content-Security-Policy, the theme and the site stylesheet), change the `<title>` and the content.
- One `<h1>` per page, then `<h2>`, `<h3>` in order. Set `<html lang>` to the page's language.
- Add `<meta name="description" content="…">` with one sentence about the page.
- Links between pages: root-relative (`/events/`) or relative within a folder. Never the website's
  full address: the draft has another one.
- Links to other websites: `rel="noopener"` when they open in a new tab; say in the text that they
  leave the website.
- Forms: a website can't receive anything. A `mailto:` link is fine; a form that sends data needs an
  app. Never send form data to another website's service.

## Images and media

- Every `<img>` has `alt`: what the image shows for someone who can't see it, or `alt=""` for pure
  decoration. Give `width` and `height` so the page doesn't jump while loading.
- Size: photos as `webp` or `jpg`, at most about 2000 px wide and a few hundred KB; logos and icons
  as `svg`. Large originals stay out of the repository.
- Video: short `mp4`/`webm` files only, with `controls` and no autoplay with sound. Never embed a
  player from another website.

## Caching: how fast a change shows

Pages and other files are served with `Cache-Control: no-cache`: neither the company's Front Door nor
a browser uses an old copy without asking, so a change shows on the next reload after it is
published. Files of the optional Vite build in `assets/` with a build hash in their name
(`index-B7x2kQ9a.js`) are cached for a year: a new version gets a new name, so it never shows stale.
Don't put such names on files by hand.

## Before you commit

1. Preview (`npm run dev`) and look at the changed pages with `platform preview --path <page>`.
2. Click through the links you touched; open a missing address to see the 404 page.
3. `platform check`: fix every error.
4. Note the change in `CHANGELOG.md` (skill `website-docs`).
