---
name: website-look
description: Use when changing how this public website looks - colours, fonts, the logo, layout, spacing, navigation, the phone view, dark mode or accessibility - when public/theme/theme.css is created or edited or starts with PLACEHOLDERS, and when the user asks for their company's brand or a nicer design.
---

# The website's look

The platform wrote the website's look into `public/theme/theme.css` once, when the repository was
created; from then on it is the website's own file: you change it here, and the portal never
changes it again.

## Its own brand: start here when theme.css says PLACEHOLDERS

A website starts with its own brand unless the owner chose a ready look in the portal. Then
`public/theme/theme.css` begins with a `PLACEHOLDERS` comment and holds only starting values.
Before you build pages:

1. Ask the owner, in plain words, for:
   - the **logo** (an SVG or PNG file; put it in `public/images/`);
   - the **brand colours** (as codes like `#0B5C78`, or a picture or page that shows them);
   - an **existing website or brand guide** to take the look from (fonts, spacing, tone).
2. Fill in every `--brand-*` value from what you got, check the contrast (below), and delete the
   `PLACEHOLDERS` comment.
3. Show the result with `platform preview` and ask whether it fits. If the owner has nothing, offer
   a calm look of your own and say so.

## Where the look lives

| File | What |
|---|---|
| `public/theme/theme.css` | the theme: `--brand-*` CSS variables on `:root`, published with the website |
| `public/css/site.css` | the website's styles, written with the variables; neutral defaults when the theme sets none |
| `public/images/logo.svg` | the logo in the header |

Every page links `/theme/theme.css` before `/css/site.css`. The variables: `--brand-primary` (buttons,
links, the hero), `--brand-on-primary` (text on it), `--brand-background`, `--brand-surface`,
`--brand-text`, `--brand-muted-text`, `--brand-border`, `--brand-accent`, `--brand-font`,
`--brand-heading-font`, `--brand-radius`.

## Rules

1. **Use the variables** for every colour, font and radius: `color: var(--brand-text)`. Never a
   hard-coded colour in a page, or in `site.css` outside its defaults block.
2. **Contrast**: text at least 4.5:1 against its background (large text 3:1): `--brand-text` on
   `--brand-background` and `--brand-surface`, `--brand-on-primary` on `--brand-primary`. Check new
   colours before you use them.
3. **Fonts**: fonts on the visitor's device, or font files in `public/fonts/` (as `woff2`) when their
   licence allows it. Never fonts from another website.
4. **Logo and images** live in `public/images/`; never load them from another website (the page's
   Content-Security-Policy blocks it anyway).

## Accessibility (WCAG 2.2 AA)

- Headings in order, one `<h1>` per page, landmarks (`header`, `nav`, `main`, `footer`), the skip
  link to `#main` kept.
- Everything works with the keyboard; the focus is always visible (`:focus-visible` outline).
- Links say where they go ("Opening hours", not "click here").
- Text can be zoomed to 200% without content cut off; no text in images.
- Respect `prefers-reduced-motion` for animations.

## Phone view

Design for a phone first: one column, readable text without zooming (at least 16 px), touch targets
at least 44 px. `platform preview` takes a desktop and a phone screenshot of the first page, and
`--path <page>` of another one.

## The Content-Security-Policy

Each page's `<head>` has a `Content-Security-Policy` meta tag: everything comes from the website
itself. Keep it. Inline `<script>` and `style="…"` attributes are refused by it: put scripts in
`public/js/` and styles in `public/css/`.
