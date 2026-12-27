# German writing tools

Manuscripts using writing language `de-DE` currently have local:

- dictionary lookup
- synonyms
- word translation
- spelling checks
- grammar checks
- style checks

Selected text can be looked up. Insertion, replacement, and correction happen only after an explicit action and remain undoable.

The guided setup installs the language tools by default:

```bash
quiltor install
```

Data is stored under:

```text
data/writing-assistance/
```

or, for pipx/CLI installations:

```text
~/.quiltor/data/writing-assistance/
```

Existing data in the former `data/language/` directory is migrated safely on first launch;
no manual move is required.

LanguageTool requires **Java 17+**. Browser spellchecking remains available without it.

Under "Rules" in the **Grammar** tab spelling, punctuation, grammar and word choice can each be switched off. That applies from the next check and is stored with the world.

In the writing aid's **Style** tab LanguageTool looks through a chapter for long sentences, several short sentences in a row, repeated words and stock phrases. The check runs only at the press of its button and apart from the grammar check; its marks stand in the text only while the tab is open. On a small screen they also stay when the writing aid is closed, until another tab or “Chapter” is chosen; after that, and while the style run has found nothing, the marks of the grammar check stand there. Under "Rules" the groups can be switched off and more switched on: filler words, passive voice, same sentence and paragraph openings, words used too often, weak verbs, modal verbs, sentences with "man", conjunctions at the start of a sentence and very simple text. They are off at first because they judge style and find no mistakes: much of it is meant in prose. Where a number stands there, the threshold can be changed; at a share of 0 every place is reported. A word that more than one rule finds is listed under one of them only. Both are stored with the world. "Word lists" holds the words Quiltor should report or ignore, up to 500 per list. Quiltor finds your own words as you write, and without LanguageTool too. Percentages count per section: Quiltor checks a long text in sections of at most 20,000 characters. A run takes 50 seconds at most; what was not checked by then is said above the findings: "12 of 40 paragraphs checked".

While the **Style** tab is chosen, every paragraph of ten words or more has a line beside it that says how easily it reads: solid for easy, dotted for a little harder, double for hard. The tab explains the three lines. The value for the whole chapter, from 0 to 100, stands under the word count in "Chapter". It comes from sentence length and syllables per word by the formula of Flesch and Amstad, and is a guide, not a verdict.

External LanguageTool-compatible services are only used when:

```bash
QUILTOR_LANGUAGETOOL_EXTERNAL_OPT_IN=1
```

is set. Without that opt-in, chapter text and lookup terms used by this feature stay on the device.

For servers without Java, such as the Docker image, run LanguageTool as a separate service:

```bash
QUILTOR_LANGUAGETOOL_URL=http://languagetool:8010
QUILTOR_LANGUAGETOOL_EXTERNAL_OPT_IN=1
```

With both set, grammar checks go to that server and the writing aid shows neither the install
button nor the Java notice. With only the URL set and no local installation, it reports the service as
configured but not enabled; with the JAR and Java installed it counts as ready, and the "not
enabled" notice only appears as an error when a check is run. If the server does not answer, the error code is `writing_assistance.grammar_unavailable`.
Quiltor writes no chapter text to the log or to error messages.

## Language data for dictionary, synonyms, and translation

The data is a prebuilt package from a separate data release. It is downloaded on demand and not shipped with Quiltor. On install, Quiltor checks size and checksum before it accepts the data. It comes from the German Wiktionary and OpenThesaurus and is licensed as a whole under CC BY-SA 4.0.

No package has been published yet. The interface then shows "Die Sprachdaten folgen mit einem späteren Update." ("The language data will follow in a later update."), and `quiltor install` cannot load the data yet. Browser spellchecking remains available.

If you run Quiltor as a server, you install the data yourself: run `quiltor install` once on the server as soon as a package is published. The file lives in the data directory, which for the Docker image is the `/data` volume, and survives an image update. A server never downloads anything on its own.

Sources, versions, checksums, licenses, and attribution are recorded in the installation manifest and [THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md).
