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
every existing request and response stays valid. Its payload is `{ "url": ... }`,
and the pattern of `browserOpenPayload` is the whole address rule, the same for the
schema and the host: a lower-case `http` or `https` address of at most 4096
characters, with a host and without credentials, a port from 1 to 65535, and
printable ASCII only, without space, `"` and `\`. Those two are refused rather than
encoded, so that the opener on macOS and Windows gets exactly the checked address.
A client sends any other character in its encoded form: `new URL(address).href`, with a
backslash that it leaves in the query or the fragment written as `%5C`.

The host answers in this order: a refused address is `native_bridge.invalid_request`;
no window yet is `native_bridge.not_ready`; a window that does not show a page of
the app is `native_bridge.capability_unavailable`; a third start of the system
browser within 5 seconds is `native_bridge.rate_limited`; a launcher that reports
failure is `native_bridge.internal_error`; otherwise `opened`. A launcher that has
given no verdict after 5 seconds counts as `opened`, whatever it says later. The
host never logs or echoes the address. The client shows the author every answer but
`opened` as an address that could not be opened.

A request names its operation, and the payload must be the one of that operation: a `file.save`
with an empty payload, or a `session.reopen` with a file payload, is not a valid request. A
response carries no operation, only the ID of its request, so the schema cannot tie a result to
an operation: the caller that sent the request reads the result as its operation's.
