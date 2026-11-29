// The website's own script. It runs in every visitor's browser: keep it small, never put a key,
// password or token here (everything on a public website can be read), and load nothing from
// other websites. The page must work without it.

for (const el of document.querySelectorAll("[data-year]")) {
  el.textContent = String(new Date().getFullYear());
}
