# WorkBuddy Proxy

A local server that puts WorkBuddy AI behind an OpenAI-compatible API.

It signs in through the browser, keeps the tokens on the machine, renews them
by itself, and can hold several accounts with a strict primary-first fallback
order. Requests stream, capacity is tracked per account and per model, and the
panel shows the credit balance read from WorkBuddy's own meter.

No API key is needed from WorkBuddy, and no external package is required: the
whole thing is plain Node.js with the standard library.

## Support and updates

If this project is useful to you, follow us to get support and hear about the latest releases and announcements.

<div align="center">

<table>
<tr>
<td align="center" width="50%">

<a href="https://t.me/tscsam" target="_blank" rel="noopener noreferrer">

<img src="https://img.shields.io/badge/Telegram-2AABEE?style=for-the-badge&logo=telegram&logoColor=white" alt="Telegram" width="180">

</a>

<br>

<b>Telegram channel</b>

<br>

Suggestions, support and Persian announcements

</td>
<td align="center" width="50%">

<a href="https://youtube.com/@tscsam" target="_blank" rel="noopener noreferrer">

<img src="https://img.shields.io/badge/YouTube-FF0000?style=for-the-badge&logo=youtube&logoColor=white" alt="YouTube" width="180">

</a>

<br>

<b>YouTube channel</b>

<br>

Tutorials and release walkthroughs

</td>
</tr>
</table>

</div>

On both channels we publish release updates, installation and troubleshooting guides, and announcements about changes to the service.

## Install and updates

The latest published version is always on the releases page.

```text
https://github.com/TSCSAM-DEV/workbuddy-proxy/releases
```

To update, download the new package from that page and run the installer again.
It replaces the previous version while keeping your settings and accounts.

## What it does

- **Browser sign-in.** The same flow WorkBuddy's own desktop app uses, with the
  tokens kept under the user's home directory.
- **OpenAI-compatible surface.** `GET /v1/models` and
  `POST /v1/chat/completions`, streamed or whole, plus a local proxy key for
  clients that run elsewhere.
- **Anthropic-compatible surface.** `POST /v1/messages`, streamed or whole,
  with the full event sequence (message_start, content_block_start,
  thinking_delta / text_delta / input_json_delta, content_block_stop,
  message_delta, message_stop), so Claude Code and Anthropic SDKs connect
  directly.
- **Harness-agnostic.** The proxy decides from the endpoint and the request
  fields only. Array content, the developer role, consecutive same-role
  messages and unknown harness parameters are normalised instead of refused.
- **Images reach the model.** Image parts in a message are kept and sent to
  the upstream service, so the model can see and describe the picture. Only
  HTTP(S) image URLs and inline base64 image data are forwarded; PDF, video
  and audio are reduced to placeholder text.
- **Function calling passes straight through.** A client declares its own tools
  and the proxy forwards them unchanged, so whatever harness is on top keeps its
  own toolset. Tool calls come back whole or streamed, several per turn, and a
  tool result sent back in a later turn is understood.
- **Several accounts, one order.** The primary account is always tried first,
  then the others in the order they were added. Never round-robin.
- **Per-model capacity.** Every account has its own allowance for every model.
  One model running out does not rest the account.
- **Stand-in model.** When a model is out everywhere, its free/paid twin from
  the plan is tried, because it draws on a separate allowance.
- **Credit awareness.** The balance is read from the same meter behind the
  plans-usage page, and zero-credit models never touch it.
- **A panel.** Dashboard, accounts, capacity, models, setup and about.

## Install

### Linux

Debian and Ubuntu, one command:

```bash
sudo apt install ./workbuddy-proxy_1.0.16_all.deb
```

Any distribution, with the self-contained installer:

```bash
sudo sh workbuddy-proxy-installer.run
```

Either way the prerequisites are resolved on the spot — the distribution's own
package first, then NodeSource, then the official portable build — the service
is registered with the init system the machine actually runs, enabled at boot,
started, and the panel address is printed.

### Windows 10 and 11

Unpack `workbuddy-proxy_1.0.16_windows.zip` and run:

```text
install.cmd
```

Node.js is installed when missing (winget, then Chocolatey, then the official
portable build), the program goes under `%LOCALAPPDATA%\WorkBuddyProxy`, a
logon task starts it with Windows, and the panel opens at the end.

## Use

Open the panel and press **Sign in** once.

```text
http://127.0.0.1:3000/
http://127.0.0.1:3000/login
```

Then point any OpenAI-compatible client at it.

```text
Base URL   http://127.0.0.1:3000/v1
API key    shown on the Dashboard page
Model      deepseek-v4.1-flash   (or any id from the Models page)
```

## Endpoints

| Path | What |
|---|---|
| `GET /v1/models` | OpenAI-style model list |
| `POST /v1/chat/completions` | OpenAI chat, streamed or whole |
| `POST /v1/messages` | Anthropic Messages API, streamed or whole |
| `GET /v1/key` | the proxy API key |
| `GET /health` | status, version, uptime and account count |
| `GET /capacity` | redirects to `/models` |
| `GET /capacity.json` | capacity and credits as JSON |
| `GET /` | panel overview |
| `GET /accounts` | accounts, credits and selection order |
| `GET /models` | model list with capacity |
| `GET /docs` | connect guide for every harness |
| `GET /about` | version, licence, developer |

Both API surfaces accept `Authorization: Bearer <key>` and `x-api-key: <key>`.
Streamed responses carry SSE keep-alive comments while the model is silent, and
failover happens only before the first byte reaches the client. A streamed
request gets its headers at once and a keep-alive comment is sent every
`WB_HEARTBEAT_MS` while the upstream is still prefilling, so a large
compaction prompt does not trip the client's own headers timeout.

The whole request has a five-minute window (`WB_CHAIN_MAX_MS`), because that
is what ZCode itself gives every model request before it cuts the connection;
every deadline in the proxy fits inside it, so the proxy always answers first.
An upstream that falls silent is not waited on forever: once the answer has
begun, `WB_STREAM_IDLE_MS` of silence (default 120000) ends the attempt with
one error frame and `[DONE]`, and a request that has delivered nothing yet is
opened once more before it fails (`WB_STALL_RETRIES`). The same applies when
the service closes the connection in the middle of an answer.

### Compacting a large conversation

The service reads a prompt completely before it writes anything, and for a
compaction — several megabytes of history — that took longer than the window,
so no answer ever arrived. The proxy now does the work in pieces. The history
is cut into pieces of about 400 KB, never through a message; each piece is
summarised on its own, with no tools and always on the zero-credit model, so a
compaction spends no credits; and the partial summaries are merged in one short
request whose result reaches the client as an ordinary answer. The harness's
own instruction is taken out of the history first: a piece that read it as
part of the conversation summarised it, and the summary ended with the
instruction quoted back.

Each piece has two deadlines. If nothing has arrived after a minute, the piece
is treated as hung. If writing has begun and then falls silent for a minute,
the piece is given up on. In both cases the piece is asked again on ANOTHER
account before anything else, because on live runs that is what was wrong;
only a piece that hangs twice is cut in two, and its halves are asked at the
same time. The final merge gets the same retry.

Pieces are spread over the accounts, two per account at a time. The first
account is still preferred and takes the first two; ordinary requests are
unchanged.

Reading a piece's answer never stops without reason. If the last chunk to
arrive completes no frame, the reading goes on, so one read is always waiting
on the service and the silence deadline works. That was what held one piece of
every compaction for 90–150 s on live runs.

```text
WB_COMPACT_CHUNK=0               send a compaction as one request again
WB_COMPACT_CHUNK_BYTES=393216    size of one piece
WB_COMPACT_PER_ACCOUNT=2         pieces one account is asked at once
WB_COMPACT_PIECE_HANG_MS=60000   wait for a piece's first content
WB_COMPACT_PIECE_IDLE_MS=60000   silence after a piece began writing
WB_COMPACT_SUMMARY_CHARS=4000    how much of a piece's summary is kept
WB_COMPACT_MERGE_BYTES=65536     most the final merge is asked to read
WB_COMPACT_MERGE_MS=110000       least time one attempt of the merge is given
WB_COMPACT_MERGE_MAX_MS=150000   most, while the window has room for a retry
```

A compaction summary (a request marked `x-zcode-query-source: compact`) is
held back until it is whole, so half a summary is never written over the
harness's context; the hold ends by itself when the request window is spent
(`WB_COMPACT_BUFFER_MS`), and `WB_COMPACT_BUFFER=0` turns it off.

## How capacity is handled

WorkBuddy meters each model separately, per account, and answers a spent
allowance with HTTP 429 and a reset stamp. The proxy records that per account
and per model, so:

1. an account with room is tried before one whose allowance for that model is
   spent, and the spent one is pushed back rather than removed;
2. when a model is out on every account, its twin from the plan is tried, and
   the answer names the model that actually served it: in streamed frames and,
   for a whole response, in the `workbuddy` field
   (`{"requested": "...", "served": "...", "account": "..."}`);
3. if the allowance returns within a few seconds, the request waits rather than
   failing.

Two environment variables tune this:

```text
WB_TWIN=0              turn the stand-in model off
WB_WAIT_MAX=15000      the wait budget in milliseconds
WB_STREAM_FLUSH_MS=30  merge consecutive same-kind stream deltas for this many milliseconds
REASONING_FORMAT=tag   wrap the reasoning phase in one <think> block for older harnesses
WB_HEARTBEAT_MS=15000  SSE keep-alive comment interval while the model is silent
WB_STREAM_IDLE_MS=120000  silence after the answer began that ends the attempt
WB_STALL_RETRIES=1  how often a stalled request that delivered nothing is reopened
WB_CHAIN_MAX_MS=300000  the whole request window; the harness cuts at 300 s, so this stays under it
WB_COMPACT_BUFFER_MS=300000  how long a compaction summary may be held back
```

### Credit usage switch

The Overview page of the panel has a Credit usage card with three states, each
with a short plain-language description. The choice applies to every client
using the proxy and is stored as `chargeMode` in `store.json`.

- **No credits** — never spends credits; only zero-credit models are called.
  A paid model with a zero-credit twin is served by the twin; one without a
  twin is refused with HTTP 402.
- **Prefer credits** — zero-credit models first; the account's credits are
  spent only when no zero-credit model can answer. Default, the previous
  behaviour.
- **Credit only** — always uses the account's credits on the model the client
  named, even when a zero-credit model exists. Accounts whose known balance is
  empty are tried last.

The switch is also available over the API:

```bash
curl http://localhost:3000/settings.json
curl -X POST http://localhost:3000/settings/charge-mode \
  -H "Content-Type: application/json" \
  -d '{"mode":"credit"}'
```

## Run from source

```bash
npm start
```

Node.js 18 or newer, no dependencies to install.

```bash
node src/index.js --login-only    sign in from the terminal
node src/index.js --accounts      list accounts and the order
node src/index.js --capacity      capacity and credit balance
node src/index.js --key           print the proxy key
```

## Build the packages

```bash
./build-deb.sh --test         Debian package
./build-windows.sh --test     Windows archive
./build-installer.sh          self-contained Linux installer
```

All three land in `dist/`.

## Files

```text
src/index.js        server, routes, process safety
src/auth.js         sign-in, token storage, renewal
src/store.js        the JSON store
src/pool.js         account selection and fallback
src/quota.js        per-account, per-model capacity ledger
src/credits.js      credit balance from WorkBuddy's meter
src/proxy.js        request rewriting, models, streaming
src/sse.js          stateful SSE converter
src/anthropic.js    Anthropic Messages adapter
src/compact.js      chunked compaction of large conversations
src/ui.js           the panel pages
install.sh          universal Linux installer
build-installer.sh  builds the single-file installer
build-deb.sh        builds the Debian package
build-windows.sh    builds the Windows archive
debian/             Debian metadata and maintainer scripts
windows/            Windows installer and launchers
```

## Notes

- The server listens on loopback only. Nothing is exposed to the network unless
  `HOST` is changed on purpose.
- Tokens stay in `~/.workbuddy-proxy` on Linux and `%USERPROFILE%\.workbuddy-proxy`
  on Windows, readable by the account that runs the proxy.
- This talks to WorkBuddy AI, which is a third-party service. Use it with an
  account you are allowed to use, and within that service's terms.

## Licence

MIT. See [LICENSE](LICENSE).

Built by tscsam — [Telegram](https://t.me/tscsam) ·
[YouTube](https://youtube.com/@tscsam) ·
[GitHub](https://github.com/TSCSAM-DEV) ·
[digitkey.online](https://digitkey.online)
