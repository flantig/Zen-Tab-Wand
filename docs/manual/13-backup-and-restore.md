---
title: "Skip Domains, backup and restore"
group: "Settings and data"
order: 120
summary: "Keep sites out of sorting, and export or import your rules."
---

![Skip Domains and Backup and Restore](images/data-and-skip.png "Data & Skip | Skip Domains and Backup and Restore are both on this tab.")

## Skip Domains

Click **+**, type a site and press <kbd>Enter</kbd>. A site also covers its subdomains; `*.example.com` covers only
subdomains. Skipped tabs are left out of rules and AI, and are moved to the top, above groups, on each click. Brainstorm
only leaves them out, and Auto-Tidy moves them only when it applies.

## Export

**Export JSON** saves your rules, Skip Domains and custom icons to your Downloads folder, with a name like
`wand-backup-4groups-20260101-120000.json`. If the file cannot be saved, the mod copies the text to the clipboard.

A backup does not include your AI, appearance or rule behavior settings.

## Import

**Import JSON** replaces the lists found in the file. You see the old and new counts and must confirm. An older file
that contains only a list of rules also works. A rule that points to a custom icon missing from the file and your
profile loses its icon.

Export first if you might want your current rules back: Undo does not reverse an import.
