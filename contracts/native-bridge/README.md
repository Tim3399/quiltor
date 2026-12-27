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
no window yet is `native_bridge.not_ready`; a third start of the system
browser within 5 seconds is `native_bridge.rate_limited`; a launcher that reports
failure is `native_bridge.internal_error`; otherwise `opened`. A launcher that has
given no verdict after 5 seconds counts as `opened`, whatever it says later. The
host never logs or echoes the address. The client shows the author every answer but
`opened` as an address that could not be opened.

A request names its operation, and the payload must be the one of that operation: a `file.save`
with an empty payload, or a `session.reopen` with a file payload, is not a valid request. A
response carries no operation, only the ID of its request, so the schema cannot tie a result to
an operation: the caller that sent the request reads the result as its operation's.

## Transport (T-277)

The envelope above travels without `eval`. `contracts/fixtures/native-bridge/transport.v1.json`
holds one example of each message; the host's and the client's tests both read it.

This is the only way to the bridge: the host publishes no function to the page. The operations do
not ask which page a request comes from, as none is reached without the current key, and only the
app's own page is told that.

**Page to host.** The page sets `window.pywebview.state.quiltorRequest` to `{ key, request }`. The
port keeps nothing, and no other name of that state does anything. A request without an ID of 1 to
128 characters is dropped.

**Host to page.** The host dispatches the event `quiltor:native` on `window`, and only on a page of
the app's own origin. Its `detail` is a JSON text:

| `kind`     | Carries                    | When                                                |
| ---------- | -------------------------- | --------------------------------------------------- |
| `greeting` | `greeting`                 | after every load                                    |
| `accepted` | `id`                       | at once, before the operation starts                |
| `refused`  | `id`, `answer`, `greeting` | the key was missing, stale or wrong                 |
| `answer`   | `id`, `answer`             | when the operation is done; `answer` is version 1's |

- The greeting comes once the page's own scripts have run (`document.readyState` is `complete`), so
  a page that listens from its start hears it.
- `greeting` is `{ number, key }`. Every load ends the old key. Two greetings can overtake each
  other, so the page takes one only if its number is higher than the last one it took.
- A refused request was not carried out: its answer is `native_bridge.not_ready`, and the page may
  send it once more with the key it came with.
- An `answer` can arrive before its `accepted`, or without it. It settles the request either way;
  one that comes too late, or for an unknown ID, is dropped.
- The page waits 10 seconds for `accepted`, and one second more for each started 10 MB of a file.
  Then the request has failed (`native_bridge.invoke_failed`). An accepted `file.save` has no
  limit, as its dialog is open; `session.reopen` has 10 seconds in all; an accepted `browser.open`
  has 10 more and then counts as not opened, without a second try in the page.
- The event can be cancelled. The page calls `preventDefault()` on a message whose request still
  waits, and on no other.
- `browser.open` starts only once a waiting request has taken its `accepted` that way, within 2
  seconds. Otherwise the host answers `native_bridge.not_ready`, so an address is never opened by
  the host and by the page. The other operations start in any case.
