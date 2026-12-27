# Server log

The Quiltor server writes one JSON object per line. Each line has `timestamp`, `level` (the severity of that line, lower case), `event`, and the fields of that event. `src/quiltor/infrastructure/observability/schema.py` is the source of truth for events and fields; this page only describes how to find and read the log.

## Where the log goes

| How you run Quiltor               | Where to read it                                                                                     |
| --------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Docker / `docker compose`         | `docker compose logs quiltor` (stderr). Docker rotates it: 10 MB per file, 5 files.                  |
| Command line (`quiltor run`)      | The terminal (stderr).                                                                               |
| Desktop app with a console        | The console (stderr).                                                                                |
| Desktop app in window mode        | `quiltor-server.log` in the app's `logs` folder (a window has no console, so a file is the default). |
| Anywhere, with `QUILTOR_LOG_FILE` | stderr **and** that file.                                                                            |

Plain status lines the server prints (the start banner, "Manuscript saved") go to stdout and are not part of the structured log.

## Level and file

| Variable            | Values                                         | Default                               |
| ------------------- | ---------------------------------------------- | ------------------------------------- |
| `QUILTOR_LOG_LEVEL` | `DEBUG`, `INFO`, `WARNING`, `ERROR` (any case) | `INFO`                                |
| `QUILTOR_LOG_FILE`  | a file path; empty means no file               | none (desktop window mode: see above) |

- An invalid level stops the start with exit code 2 and a message on stderr. It is not silently replaced by `INFO`, so a typo is noticed.
- The file is rotated at 10 MiB and five backups are kept (`quiltor-server.log.1` ... `.5`). Its folder is created if missing. If it cannot be written, the start stops with exit code 2.
- `DEBUG` adds the access lines for the web client's own files (`route` is `client_asset`). At `INFO` only API requests are logged, and the status polls of the assistant (`/api/assistant/progress`, `/api/assistant/status`, `/api/assistant/usage`) are `DEBUG` as well. Errors are always logged.
- With Docker Compose set the variables in `.env` (see `.env.example`). A log file inside the container must live on a mounted volume, for example `/data/quiltor-server.log`; otherwise it is lost with the container.
- With the CLI, `quiltor config set QUILTOR_LOG_LEVEL DEBUG` persists the setting.

The server writes a `logging.configured` line at the start with the active `log_level` (and `file` when one is set).

## Finding a request from an error ID

Every response carries an `X-Request-Id` header. An error response also carries the same value as `error.requestId` in its JSON body. A request ID is 16 characters from `a-z` and `2-7`. A client may send its own `X-Request-Id`; it is kept only if it has that plausible shape, otherwise the server makes a new one.

When a save fails, the editor shows this ID next to the save status as “Fehler-ID”; the author can select it with one click and pass it on.

Given an ID, for example `7jweja5ku7bibso4`:

```bash
docker compose logs quiltor | grep 7jweja5ku7bibso4
```

or in a log file:

```bash
grep 7jweja5ku7bibso4 quiltor-server.log
```

You get the `http.access` line (method, route, status, duration, sizes) and, for a failure, the `http.error` line with the error `code`, plus the line that explains it (see below). To list every failure:

```bash
grep '"event": "http.error"' quiltor-server.log
```

## Events, roughly

| Event                                | When                                                                                         |
| ------------------------------------ | -------------------------------------------------------------------------------------------- |
| `http.access`                        | once per request                                                                             |
| `http.error`                         | every API answer with status 400 or above, with its error `code`                             |
| `http.unhandled`                     | an exception no route handled, with `error_type` and a `traceback`                           |
| `document.save_rejected`             | a save refused for its content or revision                                                   |
| `document.save_conflict`             | a save refused because the document changed in the meantime                                  |
| `world.resolve_failed`               | refused world: `invalid`, `forbidden`, `not_found` or `storage`                              |
| `world.command_held`                 | a delete, restore or removal of a world another program holds                                |
| `process_lock.unavailable`           | locks across processes do not work on the data folder, once                                  |
| `world.damaged`                      | the file of a world was found broken; `reason` names the step                                |
| `backup.check_failed`                | a world's backups cannot be checked for damage, once per start                               |
| `backup.damaged_history_skipped`     | a damaged world's history left out of its recovery list (`reason`)                           |
| `backup.rotation_failed`             | an old backup could not be removed, kept for the next rotation                               |
| `storage.failed`                     | the database or the disk failed, with the raw error code                                     |
| `storage.map_images_removed`         | opening a world removed map images unused for 30 days, with their number                     |
| `storage.map_images_kept`            | unused map images stay, because a version or backup cannot be read, or on another error      |
| `storage.map_image_note_failed`      | the note of what keeps a map image cannot be read or written; the copies are read instead    |
| `sync.baseline_not_saved`            | unused map images went, but the sync state was not saved: the world counts as changed here   |
| `logging.configured`                 | once at start                                                                                |
| `assistant.limits_unset`             | no limits file is set (`QUILTOR_ASSISTANT_LIMITS_FILE`), once                                |
| `assistant.limits_unavailable`       | the limits file is missing or invalid at start, with its path                                |
| `assistant.limits_invalid`           | the limits file became invalid; the previous limits stay                                     |
| `assistant.limits_loaded`            | the limits file was read, at start or after a change                                         |
| `assistant.usage_fold_failed`        | old usage rows could not be folded (`error_type`); retried later                             |
| `assistant.usage_ledger_unavailable` | the usage ledger is newer or damaged, with its path and reason; the server engine is refused |
| `install.forbidden_hosted`           | an install request refused because the server is hosted (OIDC)                               |
| `sync.forbidden_hosted`              | a device-sync request refused because the server is hosted (OIDC)                            |
| `identity.login_without_roles`       | a login whose ID token grants no role (`roles_claim_present`)                                |
| `backup.*_failed`                    | a backup, restore or backup sign-in step failed, with `error_type`                           |

A browser that walked away is no defect either: when the connection breaks (a cancelled upload, a closed tab), no `http.unhandled`, `storage.failed` or 500 is written, only the `http.access` line. If no answer had begun, that line carries `status: 0`.

A state of the disk is no defect: a disk that is full, read-only, held by another program or out of reach answers 503 and writes `storage.failed`, not `http.unhandled`. Two keep their `http.unhandled` line, because they can also be a defect: a file the operating system refuses (`PermissionError`) and a database SQLite cannot open (`SQLITE_CANTOPEN`), which may be a wrong path.

The backup failures are `backup.preview_failed`, `backup.remote_worlds_failed`, `backup.snapshot_failed`, `backup.remote_restore_failed`, `backup.local_restore_request_invalid`, `backup.local_restore_failed`, `backup.login_start_failed`, `backup.logout_failed`, `backup.login_callback_rejected` and `backup.login_callback_failed`; each carries the exception's type, never its text. `backup.local_restore_failed` also carries the cause by its number where there is one: `errno` for a failure of the operating system, `sqlite_code` for one of SQLite. `backup.remote_request_failed` is written when a call to the backup endpoint fails and carries the call's `operation` (`push`, `worlds`, `snapshots`, `fetch_blob`, `account`, `sync_head`, `label`) and `error_type`, never the endpoint or the exception's text. `backup.label_failed` is written when a version was kept, or restored or pulled, but its kind could not be recorded; it carries `error_type` only, the version itself is there and shows its stored name. `backup.file_left_out` is a warning, one line per folder and reason for each version made without files of the mirror folders: it carries `world_id`, the `folder` (`manuscripts` or `profiles`), the `count` and the `reason`, one of `name_refused`, `too_large` (over 8 MiB), `not_a_file` (such as a folder named `x.md`) and `unreadable`; never a file name. `backup.mirror_rename_failed` is a warning: the mirrors under refused names could not be rewritten before a version; it carries `error_type` only. `backup.login_store_set_aside` is a warning: the file of the backup logins (`credentials.dpapi` on Windows, `credentials.json` where no key store is used) held nothing readable any more and was renamed to a name of its own, the old one followed by `.broken-` and a random part, when a new or a renewed login had to be stored. Signing out never renames or changes it, and fails as long as it is there. The servers it held need a new sign-in. Quiltor never deletes these files and never reads them again, so a person may delete them. One from `credentials.json` can still hold logins in plain text. `backup.login_busy` is a warning: another Quiltor process held the backup logins for longer than a renewal or a sign-out waits; the person is asked to try again and nobody is signed out. `backup.login_not_stored_yet` is a warning: a sign-in succeeded but could not be stored for the same reason; this process keeps the login and stores it as soon as the logins are free again, at the latest when the server stops. Both carry `request_id` only, never the server or a token. Further events from other parts of the server (identity, assistant) keep their own fields.

`identity.login_without_roles` is a warning with the account's `sub` and `roles_claim_present`. With `false`, the ID token has no `roles` claim at all: the realm's client scope `quiltor-roles`, which puts the realm roles into that flat claim, is missing from the client. With `true`, the claim is there and simply empty: the account has no role yet. Either way the account cannot use the AI assistant until it has the premium role.

## What is never in the log

The log must be safe to attach to a bug report. These never appear in it:

- manuscript, world and storyboard content: titles, names, notes
- request and response bodies, in whole or in part
- query strings (they can carry `?token=`, `?renderToken=` or `?world=`)
- cookies and `Set-Cookie`, `Authorization` headers, bearer, master and render tokens, OIDC `code`, `state` and tokens
- API keys and backup tokens
- the session's `email` and `name` (only its opaque `sub` is logged)
- file system paths that contain world names (the one exception is the log file's own path in `logging.configured`)

This is enforced in the logger: only fields registered for an event are written, every value passes a pattern check, a field that fails it is written as `<invalid>`, and the `route` comes from the server's route table, never from the request URL. The text of an exception is written only for the server's own error types (their `code`) and in the `traceback` of `http.unhandled`, whose text has no exception message from foreign types.
