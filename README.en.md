# WorkBuddy Proxy

A local server that puts WorkBuddy AI behind an OpenAI-compatible API.

It signs in through the browser, keeps the tokens on the machine, renews them
by itself, and can hold several accounts with a strict primary-first fallback
order. Requests stream, capacity is tracked per account and per model, and the
panel shows the credit balance read from WorkBuddy's own meter.

No API key is needed from WorkBuddy, and no external package is required: the
whole thing is plain Node.js with the standard library.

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
sudo apt install ./workbuddy-proxy_1.0.13_all.deb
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

Unpack `workbuddy-proxy_1.0.13_windows.zip` and run:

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

## How capacity is handled

WorkBuddy meters each model separately, per account, and answers a spent
allowance with HTTP 429 and a reset stamp. The proxy records that per account
and per model, so:

1. an account with room is tried before one whose allowance for that model is
   spent, and the spent one is pushed back rather than removed;
2. when a model is out on every account, its twin from the plan is tried, and
   the answer carries `X-WorkBuddy-Model` naming the model that actually served
   it;
3. if the allowance returns within a few seconds, the request waits rather than
   failing.

Two environment variables tune this:

```text
WB_TWIN=0              turn the stand-in model off
WB_WAIT_MAX=15000      the wait budget in milliseconds
WB_STREAM_FLUSH_MS=30  merge consecutive same-kind stream deltas for this many milliseconds
REASONING_FORMAT=tag   wrap the reasoning phase in one <think> block for older harnesses
WB_HEARTBEAT_MS=15000  SSE keep-alive comment interval while the model is silent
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
