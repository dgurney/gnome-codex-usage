# Codex Usage

A standalone GNOME Shell 51 extension that shows how much of each Codex
usage limit is left in the top bar. Click it to see your ChatGPT plan,
reset times, and any additional limits. The windows match what Codex
reports for your account, so you might see only a weekly limit.

When Codex reports a balance, the menu shows how many resets you have
banked. If you have any, choose **Use reset…** and confirm to spend one
on an eligible usage limit. The extension rechecks your account and
balance before redeeming, then refreshes your usage.

The menu also shows [OpenAI service status](https://status.openai.com)
and unresolved incidents. Click the status to open the status page, or
turn it off in the extension’s preferences.

Usage and status refresh every five minutes and when you open the menu
if the data is more than a minute old.

## Requirements

Install the [Codex CLI](https://developers.openai.com/codex/cli/) on the
PATH used by GNOME Shell. Run `codex login` and sign in with ChatGPT.
API keys do not provide ChatGPT plan limits.

Each refresh starts `codex app-server` locally and uses the documented
[account/read and account/rateLimits/read methods](https://developers.openai.com/codex/app-server/).
Confirmed resets use `account/rateLimitResetCredit/consume`.
Codex handles sign-in and token renewal. The extension never reads or
stores tokens. For file-based sign-ins, it watches for changes to
`$CODEX_HOME/auth.json` (by default `~/.codex/auth.json`) to refresh
immediately. Keyring changes take effect on the next refresh.

## Install

```sh
make install
```

Log out and back in so GNOME Shell discovers the extension, then run

```sh
gnome-extensions enable codex-usage@gurney.dev
```

## Test

`make test` runs offline with GJS. To test the packaged extension in a
temporary headless GNOME Shell with your current Codex sign-in and the
live OpenAI status feeds, run `make test-live`.

## Lint and format

```sh
bun install
bun run lint
bun run format
```
