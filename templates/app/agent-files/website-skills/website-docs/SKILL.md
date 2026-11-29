---
name: website-docs
description: Use after every change visitors or the owner would notice, and whenever editing README.md or CHANGELOG.md of this website. Also use when the user asks to write release notes, describe the website, or when platform check warns that the docs are stale.
---

# Keeping the website's docs current

The docs are part of the change, in the same commit. The owner reads `README.md` and `CHANGELOG.md`
in the portal; the platform team reads the CHANGELOG before approving a production release.
`platform check` warns when files changed and the CHANGELOG didn't (PC040).

## CHANGELOG.md

[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), newest first. Add each change under
`## [Unreleased]` in one of `Added`, `Changed`, `Fixed`, `Removed`, written for the owner, not for
developers:

```markdown
### Changed
- The opening hours on the start page show the winter times.
```

Not: "Updated index.html". One line per change a visitor would notice.

## README.md

What the website is for, who it is for, who looks after its content, its sections, and how to
preview it locally. Keep it short. Update it when a section is added or removed, or the people
looking after it change.

## What doesn't go in the docs

Nothing that isn't public either: the repository is not the website, but the docs are no place for
passwords, private contacts or internal plans.
