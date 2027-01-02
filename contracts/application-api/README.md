# Application API

EPUB export extends the shared preview route with `{ preset: "epub" }` and a
separate frozen `manuscript-epub-export/v1.schema.json` contract. The response adds
`metadata: { title, author, language }`, read from the saved manuscript's
`bookLayout.bookTitle`, `bookLayout.author` and `language`. Blank title defaults
to `Manuskript`; absent author and language default to an empty string and `de`.
Title and author are trimmed and bounded to 1,000 Unicode code points; language
is bounded to 64 characters and a supported BCP 47 shape. Metadata participates
in the source digest, so changes require another review even if a caller cannot
observe a revision change. The EPUB download is
`POST /api/manuscript-export/epub?world=ID` with the same reviewed request fields.
The DOCX download rejects EPUB presets and the EPUB download rejects DOCX presets.
The EPUB response uses `application/epub+zip`, `Quiltor-Manuskript.epub`, and the
same authorization, warning acknowledgements, source-read-only and no-cache rules.

The single EPUB 3 reading preset is reflowable. Its local package includes one
XHTML document per included chapter, ordered spine and navigation, semantic
headings and paragraphs, bold/italic marks, soft breaks, and a small stylesheet.
Reader settings control fonts and pagination; there is no fixed page count.
Only title, author and manuscript language are publication metadata in this slice.
Subtitle, series, volume, print typography, generated numbering and cover/title-page
extras are not exported. Notes, references, folders, excluded chapters and unknown
extensions retain the shared explicit loss warnings. No remote resources, fonts,
scripts or source paths are embedded. The ZIP mimetype is first and uncompressed;
publication identifier is bound to the reviewed source digest and modification
time describes generation of the publication, not modification of the source.

Manuscript DOCX export uses the strict `manuscript-export` v1 boundary. Both
`POST /api/manuscript-export/preview?world=ID` and
`POST /api/manuscript-export/docx?world=ID` require an authenticated, authorized
world. Preview accepts `{ preset: "editor" | "normseite" }`. The download accepts
the preset, revision, source SHA-256 and acknowledged warning codes returned by
preview. A changed saved snapshot or preset requires a new preview and returns
`manuscript_export.preview_mismatch`; it cannot silently export an older review.
The client flushes pending saves before both operations. Neither operation writes
project data or retains generated files. DOCX uses its standard OOXML MIME type,
a fixed safe filename, and `Cache-Control: no-store`.

Only `inBook` chapters are exported, in flattened binder order. Counts compare
all active chapters with the exported subset; word counts cover body text only
and follow the client counter's ECMAScript whitespace definition. Chapter titles
are exported exactly, including author-supplied numbering. Folder names, chapter
notes, entity/time references, set-aside chapters and unknown extensions are
reported as explicit counted warnings and require acknowledgement. The content
preview shows chapter titles and the first 280 Unicode code points of each body;
it is not a page-layout preview. World data, trash, history, existing print layout
and import provenance are outside this manuscript document.

The bounded local OOXML writer preserves text, paragraph breaks, soft line breaks,
tabs, and visible bold/italic formatting using UTF-16 ranges. It never generates
macros or external relationships. Invalid text/formatting and excessive output
fail explicitly. Its errors use `manuscript_export` with suffixes
`invalid_request`, `empty_book`, `invalid_content`, `limit_exceeded`,
`preview_mismatch`, and `warnings_unacknowledged`.

The application API is independent of its transport. HTTP and native hosts
implement the same operation names and response semantics.

A document `PUT` may carry two optional headers (T-428). `Quiltor-Save: <writer>:<seq>`
names a line of work (8 to 64 characters of `[A-Za-z0-9-]`, random and kept in memory
only) and its save number (1 to 2^53 - 1, one higher with every save, answered or not). When the
expected revision is not the current one, but the current one is this writer's own last save
on the same expected revision, the answer to that save was lost: a higher number is stored on
top of it, the same number is the same request again and writes nothing, and a lower one
arrived late and conflicts. `Quiltor-Save-Continues` lists at most four marks of earlier pages
whose saves the document contains; the own mark decides first. Everything else is
`document.revision_conflict` as before. An unusable value reads as absent and never prevents a
save. The answer to a continued or repeated save carries `world`, the world's current entry,
because the lost answer may have been the one that made a preview a real world.

A writer is one line of work: every save under it must contain the text of the one before,
answered or not, because the server stores the next one on top of it without a comparison. A
client therefore begins a new line, with a new writer and number 1, whenever the version it works
on changes by anything other than its own next save: a version loaded or adopted, another world,
a conflict, and every save against an expected version, such as a draft taken over or a conflict
resolved. Only the very same request, sent again after its answer was lost, keeps its writer. The
answer to a save of an earlier line changes nothing for the line that came after it. The HTTP
client does this in one place, `documentTransport.ts`. Two saves of one writer must never be out
at the same time.

Between the selection of a world and the load of its documents, only the client keeps the
documents of the world before from being saved into it (`bound` in the application): the server
takes every save that expects the right revision.

`GET` and `PUT` on document routes exchange the explicit `quiltor.story-world`,
`quiltor.manuscript`, or `quiltor.storyboards` v1 wire envelope. Persistence
keeps the payload itself unchanged; the HTTP producer wraps after loading and
the consumer unwraps before validation and storage. `contract`, `version`, and
`payload` are required; an absent `revision` supports read-only and
non-concurrent transports. HTTP is neither: a `PUT` names the revision it replaces, in
`If-Match`, in the envelope or in both. One that names none is answered 428
`document.revision_required` and writes nothing (T-556). Explicit `null` is not absence and is rejected, as
are explicit nulls for every other non-nullable optional property.

`GET /api/revisions` answers the stored revision of each document of one world, read under one
lock, with the same permission as reading the documents and without any of their content. After a
restore or sync whose answer was lost, the client compares them with its own (T-447). A server
without the route answers `route_not_found`.

A successful save may carry `health`: `"ok"` or `"damaged"`, only when that save
made a local backup and the copy was checked. A consumer ignores an absent or
unknown value. An operation on a world whose file is broken fails with
`world.damaged` (500, not retryable); `params.operation` is `save` or `version`
where that is what failed.

Payload schemas require only fields already required by the current application
validators. The envelope is strict and rejects unknown routing or protocol
fields. `additionalProperties: true` remains deliberate at payload and record
levels because SQLite round-trips extensions it does not understand.
JSON Schema validates wire shape; referential rules (unique IDs, valid edge
endpoints, mention ranges, and temporal ordering) remain semantic validation.

An optional manuscript chapter `storyTime` reference has a required
`startMomentId` and an optional distinct `endMomentId`. The referenced IDs belong
to the canonical story-world timeline. Absence means that the chapter is
deliberately unanchored. A single start identifies one moment; start plus end is
an inclusive chronological range whose end must be later. A one-moment chapter
omits the end instead of storing an equal pair. This metadata never controls
chapter array order, so narrative order and flashbacks remain independent from
world time.

Each operation is added here before a native implementation is introduced.
Golden examples pin document round-trips, while the registered differential
corpora are consumed by both Python and TypeScript to pin absence versus null,
safe integers, Unicode code-point lengths, aliases, booleans, and extension
fields. Structured errors never contain translated user-facing prose: clients
resolve their stable `code` and `params` in the active interface locale.
An error answered by the HTTP server also carries an optional `requestId`: the
id under which the server logged that request, for a user to report and an
operator to search for. It is never needed to understand the error.

Manuscript v1 mention and mark offsets are zero-based UTF-16 code-unit offsets,
matching CodeMirror and JavaScript string indexing. Both ends of a range must be
Unicode-scalar boundaries; an offset between the surrogate halves of an astral
character is invalid. Human-readable string length limits continue to count
Unicode code points as required by JSON Schema.

External manuscript import uses the authenticated `manuscript-import` v1 JSON
contract. Preview parses a bounded DOCX without writing, and publication derives
the manuscript from the original bytes and the reviewed chapter selection.
Source indexes partition the original chapter order exactly once; adjacent
chapters may be merged. A request UUID is scoped to the owner and retained with
the import fingerprint so a lost-response retry returns the same new project.
Warning codes are finite and require explicit acknowledgement. The optional
manuscript `importSource` extension records version 1, format, filename, source
SHA-256, import time, source/result counts and warnings; document edits and
portable project transfer preserve it. See the
[follow-up sprint contract](../../docs/plans/roadmap-followup-sprints.md#frozen-http-boundary-for-s13)
for the current format limits and count semantics.

The manuscript may carry goals: `wordTarget` on a chapter, and `writingGoal` with `wordTarget`,
`dailyWords` and `dueDate` for the book. `writingDays` holds the words written per day, added minus
removed, by the author's local calendar day (`YYYY-MM-DD`, at most 4,000 days). A day the author
wrote on stands there at 0 too: the entry says so by itself, and nobody may drop it as empty.
`writingGarden` holds what the writing garden cannot derive from them: `minimums`, the words a day
needs to count, each from its day on (100 before the first), and `keptDays`, days that have counted
and stay. All are optional.

The UI now uses `manuscript-import` v2 at
`/api/manuscript-import/v2/preview` and `/api/manuscript-import/v2/import`.
It adds Markdown and TXT, ordered source paragraph units, and reviewed
`folderPath` arrays. V2 source indexes partition paragraph units, allowing
splits and adjacent merges while retaining source order. Folder paths must
form contiguous subtrees; the preview rejects mappings that would reorder
chapters. Publication validates the staged folder structure as well as text,
marks and provenance. Its request fingerprint includes the protocol version.
V2 imports record `importSource.version: 2` and format `docx`, `markdown` or
`txt`; existing version 1 DOCX records remain valid. The original unversioned
v1 routes keep their frozen chapter-index behavior. A v2 preview of a Word file
with tracked changes holds their accepted form and says how many there were in
the optional `trackedChanges`. It is absent without any, and it is no warning:
the finite warning codes also stand in stored manuscripts, where an older
version would refuse a new one. The v1 routes refuse such a file. See
[S14](../../docs/plans/roadmap-followup-sprints.md#s14-contract-and-acceptance)
for encoding, parsing and review boundaries.

Story-world alias identity is frozen as
`quiltor.story-world.alias-ascii-v1`; its committed table lives in
`story-world/alias-normalization.v1.json`. It folds only ASCII `A-Z`, treats the
listed ASCII control/punctuation ranges as collapsed separators, and preserves
every non-ASCII code point exactly. It never depends on a runtime Unicode
version. Adding non-ASCII case folding or normalization therefore requires a
new version and a migration rather than silently changing existing identities.

Canonical entity resolution semantics are frozen by
`semantics.entity-resolution` v3. The resolver returns only `resolved`,
`ambiguous`, or `not_found`; exact name/alias collisions never use context to
guess, while local context may break a conservative fuzzy tie only when it
selects exactly one candidate. Candidate ordering and reasons are deterministic.

Assistant and MCP create workflows additionally use revision-bound `ensure_*`
decisions for elements, relationships, timeline moments, presence, and aliases.
Only a server-created `not_found` decision may produce a create proposal;
`resolved` becomes reuse, update, or an idempotent no-op, and `ambiguous` requires
author choice. Serialized resolution mappings are audit receipts, not authority:
consumers cannot submit `checked` or `status` metadata to bypass resolution, and
results become non-actionable when their figures revision is stale. Manual UI
creation remains a separate author-controlled path.

Before producing its final structured reply, the local Assistant can run a
backend-controlled JSON tool loop over exactly six transport-neutral operations:
`resolve_entity`, `get_entity`, `get_relationships`, `find_timeline_events`,
`get_world_state`, and `search_manuscript`. Every operation reads copied document
snapshots, returns a revision-bound bounded envelope, and is declared read-only
and side-effect-free. A step may contain at most six calls, the loop may execute
at most four read rounds, and aggregate call/result budgets are enforced by the
backend. Invalid catalogs, calls, revisions, or results fail closed without
proposals. Apply, delete, filesystem, SQL, URL, and manuscript-mutation
operations are not part of this interface. MCP exposes the same service with a
host-only `worldId` argument while retaining its separate proposal-only tools.

The explicit Assistant manuscript-extraction workflow is selected with
`mode: "world_extraction"`. Its server-owned prompt and empty history prevent UI
text from redefining the task; `chapterIds` selects the current/selected scope,
while an empty list means the whole manuscript. Extraction always uses batch
orchestration and returns `proposalGroups`, aligned `proposalEnvelopes`, and an
`extraction` scope summary. Each envelope contains its evidence, optional entity
resolution receipt, and begins with `claimStatus: "unresolved"`. The author must
classify a statement as `objective_fact` before the current world proposal kinds
may be applied. Narrator claims, character knowledge/belief/claims, and unresolved
statements remain non-canon review outcomes until generalized epistemic state can
represent them without information loss.

The `quiltor.storyboards` document is an independent, non-canon planning
aggregate. Its flat `boards`, `nodes`, and `edges` arrays keep one revision for
all boards while preserving explicit board ownership on every canvas record.
Node kinds are limited to `note`, `reference`, `storyboard`, and `group` in v1.
Reference nodes point to existing world-object IDs, board-link nodes point to a
board in the same document, and edges may connect only nodes on their declared
board. Cycles between board links are valid because navigation uses a stack,
not a persisted parent tree. The registered default fixture pins one empty
`Main Storyboard`; this planning state never implies a Story World mutation.
Storyboard-owned board, node, edge, and note-reference record IDs use the
document's compact generated-ID limit. A reference target ID instead preserves
the complete non-empty ID accepted by its source document; it is not truncated,
trimmed, or otherwise normalized at this boundary.

`POST /api/assistant/jobs` takes `assistant-job-request/v1.schema.json` with an
`Idempotency-Key` header and answers `assistant-job/v1.schema.json`, 202 for a new job and 200
for the job the key already has. `GET /api/assistant/job` and `POST /api/assistant/job/cancel`
answer the same shape without `created`. A failed job names its reason as a code in `errorType`;
`engineError` (`code` and, for the log, `detail`) is there only when the author's own engine
failed or an extraction ended on its own account. The client words the code and never shows
`error` or `detail`.

A world extraction keeps its finished parts with the job, as long as the job is kept, when
something was left unread. `resumePart` then names the first part without an answer, and a new
request that names the job as `resumeFrom` takes the parts before it as they were answered,
without asking a model again. When that job took them and ends with something left unread as well,
the parts are its own and the earlier job has none any more; else it leaves them there. A job keeps
8 MiB of parts at most; what is beyond is asked again. The ended jobs of one account take 64 MiB at
most, results and parts together; beyond it the oldest are removed before their time. The server
compares what both runs read: the chosen chapters, the world, the engine and its model
(`engineModel` for one in the browser), the language and the product version. Anything else than
equal starts with the first part.

`GET /api/assistant/usage` (`assistant-usage/v1.schema.json`) tells a hosted account how much
of its day and month limit of the server assistant is used: `percent` (integer 0 to 100,
rounded down, capped; a limit of 0 is 100) and `resetAt` (UTC, `…Z`) for each. It never
carries an amount. `{ ok: true, metered: false }` answers the single local owner, an account
without the premium role and a hosted deployment without a limits file. A blocked account gets
403 `assistant.account_blocked`, unreadable limits 503 `assistant.usage_unavailable`. A refused
job submit answers 429 `assistant.quota_exceeded` (`params.scope` `day` or `month`,
`params.resetAt`), 429 `assistant.budget_exhausted` (`params.resetAt`), 403
`assistant.account_blocked` or 503 `assistant.usage_unavailable`, all with `retryable: false`;
a failed job carries the same `resetAt` as a field of the job.

`GET /api/assistant/consent` says whether this account must agree before the server engine sees
its texts: `{ ok: true, required: false }`, or `required: true` with `version` (of the notice),
`agreed` and, once agreed, `agreedAt` (UTC, `…Z`). `POST /api/assistant/consent` takes
`{ agree: true, version }` or `{ agree: false }` and answers the same; another version is 409
`assistant.consent_outdated`. Without the agreement a job submit for the server engine answers
403 `assistant.consent_required`, and a queued job fails with that reason as `consent_required`.
A hosted server limits job submits per session and per address: 429 `assistant.rate_limited`
with `params.retryAfter` (seconds) and a `Retry-After` header.

`GET /api/assistant/usage` and `GET /api/assistant/status` are polled by an open drawer and
refresh no token. While an account's roles are too old to say whether it has the premium role,
both answer `{ ok: true, state: "unknown" }` and nothing else: neither `premium: false` nor
`metered: false`. The client keeps what it shows and keeps polling; the roles are confirmed by
the next request the author causes.
