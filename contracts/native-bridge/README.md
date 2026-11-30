# Native bridge

Native hosts expose a versioned request/response bridge to the shared client.
The bridge provides application operations and platform capabilities without
publishing arbitrary host objects to JavaScript.

Every public operation appears in the schema, enforces bounded payloads and
returns a structured verdict. Native objects, filesystem paths and exception
tracebacks never cross the boundary directly.

Version 1 exposes `file.save`. Its payload carries a safe suggested file name
and base64 bytes. The successful result is either `saved` or `cancelled`;
failures use the shared structured-error contract. The response echoes every
valid request ID, including validation, version and operation errors.

`session.reopen` (T-460) takes an empty payload and answers with `{ "code": <one-time open
code> }`. The page spends the code on its own origin to get the owner cookie again, so a window
whose session ended keeps what was typed. A host without a local identity answers
`native_bridge.capability_unavailable`.

`browser.open` (T-278) was added to version 1 without a version change because
every existing request and response stays valid. Its payload is `{ "url": ... }`;
the host accepts only absolute `http` and `https` addresses without credentials
or control characters, hands them to the system browser and answers `opened`.
A rejected address is `native_bridge.invalid_request`; a launcher that reports
failure is `native_bridge.internal_error`. The host never logs the address.

A request names its operation, and the payload must be the one of that operation: a `file.save`
with an empty payload, or a `session.reopen` with a file payload, is not a valid request. A
response carries no operation, only the ID of its request, so the schema cannot tie a result to
an operation: the caller that sent the request reads the result as its operation's.
