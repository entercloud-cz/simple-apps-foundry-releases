---
name: website-look
description: Use when changing how this public website looks - colours, fonts, the logo, layout, spacing, navigation, the phone view, dark mode or accessibility - and when public/theme/theme.css or theme/theme.json is created or edited, or the user asks for their company's brand or a nicer design.
---

# The website's look

The look (colours, fonts, corner radius) was chosen when the website was requested in the portal.
The platform wrote it into the repository once; from then on it is the website's own code: you
change it here, and changing the theme in the portal later changes nothing.

## Where the look lives

| File | What |
|---|---|
| `public/theme/theme.css` | the theme: `--brand-*` CSS variables on `:root` (published with the website) |
| `theme/theme.json` | the same values as data (not published), when the website has a theme |
| `public/css/site.css` | the website's styles, written with the variables; neutral defaults when the theme sets none |

Every page links `/theme/theme.css` before `/css/site.css`. The variables: `--brand-primary`,
`--brand-on-primary`, `--brand-background`, `--brand-surface`, `--brand-text`, `--brand-muted-text`,
`--brand-border`, `--brand-accent`, `--brand-font`, `--brand-heading-font`, `--brand-radius`.

## Rules

1. **Use the variables** for every colour, font and radius: `color: var(--brand-text)`. Never a
   hard-coded colour in a page or in `site.css` outside the defaults block.
2. **Contrast**: text at least 4.5:1 against its background (large text 3:1), for
   `--brand-text` on `--brand-background` and `--brand-surface`, and `--brand-on-primary` on
   `--brand-primary`. Check new colours before you use them.
3. **Fonts**: fonts on the visitor's device, or font files in this repository (`public/fonts/`, as
   `woff2`) when their licence allows it. Never fonts from another website.
4. **Logo and images** live in `public/images/`; never load them from another website (the page's
   Content-Security-Policy blocks it anyway).
5. **Own brand**: if `theme/theme.json` has `"placeholder": true`, the values are placeholders: replace
   them in both files with the brand's values, then remove `"placeholder": true` and the
   `PLACEHOLDERS` comment.
6. Change `theme.css` and `theme.json` together so they keep the same values.

## Accessibility (WCAG 2.2 AA)

- Headings in order, one `<h1>` per page, landmarks (`header`, `nav`, `main`, `footer`), the skip
  link to `#main` kept.
- Everything works with the keyboard; the focus is always visible (`:focus-visible` outline).
- Links say where they go ("Opening hours", not "click here").
- Text can be zoomed to 200% without content cut off; no text in images.
- Respect `prefers-reduced-motion` for animations.

## Phone view

Design for a phone first: one column, readable text without zooming (at least 16 px), touch targets
at least 44 px. Check both widths with `platform preview --url http://localhost:5173 --path /`
(desktop and phone screenshots).

## The Content-Security-Policy

Each page's `<head>` has a `Content-Security-Policy` meta tag: everything comes from the website itself.
Keep it. Inline `<script>` and `style="…"` attributes are refused by it: put scripts in `public/js/`
and styles in `public/css/`.
