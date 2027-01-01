# Saves a Markdown manuscript as a DOCX through Microsoft Word itself (T-339).
#
# A committed binary fixture has to carry what Word writes and a hand-built file does not
# (`w:lastRenderedPageBreak`, `w:sym`, Word's own styles), because that was the T-334 defect.
# So this is a generator for a committed file, run by hand on a Windows machine with Word
# installed. It is not a CI step. Without Word it stops with an error and downloads nothing.
#
#   powershell -NoProfile -File tools/fixtures/make-word-fixture.ps1
#       writes tests/fixtures/manuscript-import/large-novel.de.docx from the large part of the
#       test world (folder l-novel, German), exported by tests/world/export.mjs.
#   powershell -NoProfile -File tools/fixtures/make-word-fixture.ps1 -Source chapters.md -Out x.docx
#       does the same for any Markdown file made of "# title" lines, blank-line separated
#       paragraphs and "***" lines.
#
# What it does, as described in tests/fixtures/manuscript-import/WORD-FIXTURES.md: a new blank
# document; each "# title" in "Heading 1" (wdStyleHeading1), every other paragraph in "Normal",
# a manual page break in a paragraph of its own before every chapter after the first;
# Repaginate() and then SaveAs2(..., 16) (wdFormatDocumentDefault). Without the repagination a
# hidden Word saves one page and no lastRenderedPageBreak.

param(
    [string]$Source = "",
    [string]$Out = ""
)

$ErrorActionPreference = "Stop"
$root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
if (-not $Out) { $Out = Join-Path $root "tests\fixtures\manuscript-import\large-novel.de.docx" }
$Out = [IO.Path]::GetFullPath($Out)

$temporary = ""
if (-not $Source) {
    $temporary = Join-Path ([IO.Path]::GetTempPath()) ("quiltor-novel-" + [guid]::NewGuid().ToString("N") + ".md")
    $text = (& node (Join-Path $root "tests\world\export.mjs") --include base,large --lang de --folder l-novel --format md) -join "`n"
    if ($LASTEXITCODE -ne 0) { throw "tests/world/export.mjs failed." }
    [IO.File]::WriteAllText($temporary, $text + "`n", (New-Object Text.UTF8Encoding($false)))
    $Source = $temporary
}
$Source = (Resolve-Path $Source).Path

$wordType = [type]::GetTypeFromProgID("Word.Application")
if (-not $wordType) { throw "Microsoft Word is not installed; this fixture cannot be generated here." }

$wdStyleNormal = -1
$wdStyleHeading1 = -2
$wdPageBreak = 7
$wdFormatDocumentDefault = 16

$markdown = [IO.File]::ReadAllText($Source, [Text.Encoding]::UTF8) -replace "`r`n", "`n"
$blocks = $markdown.Trim() -split "`n`n"

$word = New-Object -ComObject Word.Application
$word.Visible = $false
$word.DisplayAlerts = 0
try {
    $doc = $word.Documents.Add()
    $chapters = 0
    foreach ($block in $blocks) {
        if ($block -eq "") { continue }
        $heading = $block.StartsWith("# ")
        if ($heading -and $chapters -gt 0) {
            $range = $doc.Paragraphs.Last.Range
            $range.Style = $wdStyleNormal
            $range.InsertBreak($wdPageBreak)
            $doc.Paragraphs.Last.Range.InsertParagraphAfter()
        }
        $range = $doc.Paragraphs.Last.Range
        if ($heading) {
            $range.Style = $wdStyleHeading1
            $range.InsertBefore($block.Substring(2))
            $chapters++
        } else {
            $range.Style = $wdStyleNormal
            $range.InsertBefore($block)
        }
        $doc.Paragraphs.Last.Range.InsertParagraphAfter()
    }
    # The loop leaves one empty paragraph after the last one.
    $last = $doc.Paragraphs.Last.Range
    if ($last.Text.Trim().Length -eq 0) {
        $last.MoveStart(1, -1) | Out-Null
        $last.Delete() | Out-Null
    }
    $doc.Repaginate()
    $pages = $doc.ComputeStatistics(2)
    $words = $doc.ComputeStatistics(0)
    New-Item -ItemType Directory -Force -Path ([IO.Path]::GetDirectoryName($Out)) | Out-Null
    if (Test-Path $Out) { Remove-Item $Out }
    $doc.SaveAs2($Out, $wdFormatDocumentDefault)
    $doc.Close([ref]0)
    $version = "$($word.Version) build $($word.Build)"
    Write-Output "Word $version, $chapters chapters, $pages pages, $words words (Word's count) -> $Out"
} finally {
    $word.Quit([ref]0)
    [void][Runtime.InteropServices.Marshal]::ReleaseComObject($word)
    if ($temporary -and (Test-Path $temporary)) { Remove-Item $temporary }
}
