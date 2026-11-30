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

Version 1 also exposes `browser.open`, added without a version change because
every existing request and response stays valid. Its payload is `{ "url": ... }`;
the host accepts only absolute `http` and `https` addresses without credentials
or control characters, hands them to the system browser and answers `opened`.
A rejected address is `native_bridge.invalid_request`; a launcher that reports
failure is `native_bridge.internal_error`. The host never logs the address.
