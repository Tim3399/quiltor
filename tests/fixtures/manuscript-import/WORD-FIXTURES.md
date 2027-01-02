# Word-saved DOCX fixtures (T-334)

`harbor.docx` is assembled by hand. These two are saved by Microsoft Word itself, so they
carry what Word writes and a hand-built file does not: `docProps/app.xml` naming
"Microsoft Office Word", Word's full `styles.xml`, and `w:lastRenderedPageBreak` in every
run where its layout began a page.

- **Word:** 16.0, build 16.0.20625 (Microsoft 365, Windows), 2026-11-22.
- **Made by:** Word automation over COM from PowerShell: a new blank document; each chapter
  title in "Überschrift 1" (`wdStyleHeading1`), its paragraphs in "Standard", a manual page
  break before every chapter after the first; `Repaginate()` and then `SaveAs2(…, 16)`
  (`wdFormatDocumentDefault`). Without the repagination a hidden Word saves one page and no
  `lastRenderedPageBreak`.
- **Text:** the eight chapters of the base test world, `tests/world/texts/base.de.mjs`
  (`ch.c1` to `ch.c8`, title and body). No real manuscript.

| File                  | Pages | What it is for                                                                                                                                                                                                                                                                                                                                               |
| --------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `word-multipage.docx` | 8     | F0: plain multi-page Word file, no footnotes. 7 × `w:lastRenderedPageBreak`.                                                                                                                                                                                                                                                                                 |
| `word-symbol.docx`    | 8     | F1: F0 plus one paragraph at the end of chapter 1, "Kompassrose ⟨sym⟩ und Windrichtung ⟨sym⟩", inserted with `InsertSymbol`: `<w:sym w:font="Wingdings" w:char="F0AB"/>` and `<w:sym w:font="Symbol" w:char="F05E"/>`.                                                                                                                                       |
| `word-markers.docx`   | 1     | F2 (v3.26.2, F-334-1 and F-337-1): chapter 1 only. A bookmark over body paragraphs 2 and 3 (`Bookmarks.Add`), so Word writes `w:bookmarkEnd` directly in `w:body`; body paragraph 5 set to English (`LanguageID = 1033`, `w:lang` on its runs); "Iven Rook" in it set to `NoProofing` (`w:noProof`). Nothing of it is lost, so the import brings no warning. |

Word did not write `word/footnotes.xml` for either file: it creates that part only once a
note has been inserted, and then keeps its separator entries even after the note is deleted.

F2 was made the same way on 2026-11-22 (Word 16.0, build 16.0.20625), from chapter 1 of
`tests/world/texts/base.de.mjs`, then the bookmark, language and proofing settings above
were applied over COM before `Repaginate()` and `SaveAs2(…, 16)`.

## Tracked changes, written by hand (T-202)

`tracked-changes.xml` is the `word/document.xml` of a file with tracked changes, **written by hand
after ECMA-376, not saved by Word**: Word cannot be driven on the machine it was made on. The tests
pack it into a DOCX. It holds an insertion, a deletion, a moved paragraph next to an inserted one, a
deleted paragraph mark, two neighbouring paragraphs turned into list entries, a change of the look only and two comments; the
changes in a table and in a footnote stand in `test_tracked_changes.py`.

A file with tracked changes that Word itself saved is still missing. Until there is one, two things
are read from the standard and not from Word: how Word splits one change into elements, and which
style a paragraph has after the mark before it was deleted (here: that of the mark that stays).

The file to be saved by Word, with changes tracked, holds at least:

- a heading before text, and text before a heading, each with a deleted paragraph mark between them;
- a heading whose paragraph mark is deleted together with the whole text of the next paragraph,
  whose own mark stays: what a selection from the end of the heading to the end of that paragraph
  leaves;
- several list entries inserted one after the other, and several paragraphs turned into a list;
- a table of contents, in a second file: it is refused, and the reason must be the structure.

## large-novel.de.docx (T-339)

A 28-chapter novel of about 80,000 words (155 pages, 162 KB), for the import at the size of a
real book. At this length Word writes `w:lastRenderedPageBreak` into every run that began a
page, which the T-334 defect could not survive.

- **Text:** `l-novel`, the large part of the test world (`tests/world/parts/large.mjs`), German.
  Its Markdown form is `node tests/world/export.mjs --include base,large --lang de --folder l-novel --format md`;
  the sha256 of that output, first 16 hex digits, is **`e0621c40b0770797`**.
  `LargeNovelImportTests` compares it with the text the world generates today and fails when
  the generator has changed, which is the signal to make the file again.
- **Made by:** `powershell -NoProfile -File tools/fixtures/make-word-fixture.ps1`, on a
  Windows machine with Word. It exports the Markdown above and saves it through Word over COM
  the way the section above describes: "Heading 1" for each `# title`, "Normal" for every other
  paragraph (a scene break is the paragraph `***`), a manual page break in a paragraph of its
  own before every chapter after the first, `Repaginate()`, `SaveAs2(…, 16)`. It is not a CI
  step; without Word it stops and downloads nothing.
- **Word:** 16.0, build 16.0.20625 (Microsoft 365, Windows), 2026-11-25.
- **Markdown and text** of the same size are not committed; the tests export them from the
  same world.
