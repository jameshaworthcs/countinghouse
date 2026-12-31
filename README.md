# Counting House

When your money is spread across several UK banks, ISAs, pensions and cards, it is hard to see what it
all adds up to and where it is going: Counting House brings it together on your own computer.

- **One total:** everything you own minus everything you owe, and how it changes over time.
- **Spending:** where the money goes, which payments are regular and which have gone up in price.
- **Looking ahead:** projections of your savings and investments, and a retirement outlook.
- **UK tax:** ISA, LISA and pension allowances, and the figures to check for a Self Assessment return.
- **Imports you check:** bank exports, PDF statements and app screenshots, each a draft until you
  approve it.
- **Data you keep:** plain JSON files in a private git repository on your machine.

**What you need:** a computer to run it on, with Node.js; there is no hosted version for your own data.
You import files yourself, as it does not log in to your bank. The demo and CSV, OFX and QIF imports need no LLM and no
API key. Reading PDFs and screenshots well needs a model you set up: one on your own machine, or one
from a provider such as OpenAI, Google or Anthropic. See [Requirements](#requirements).

## What it does

A private, local-first personal finance tracker for the UK. It runs on your own machine, as a
website you reach on that machine or your private network. You feed it bank statements, CSV/OFX/QIF
exports and screenshots of banking, ISA, LISA, SIPP and pension apps. It turns them into structured,
validated, git-versioned data in a repository of your own, and shows you the whole picture:

- **Estate value.** Everything you hold minus everything you owe, over time. It can be split by tax
  wrapper (cash, ISAs, LISA, investments, pensions, property, debts) or by when you could spend it.
- **Spending habits.** Where the money goes and how that is changing, regular payments and price
  rises, weekday and time-of-day patterns, top merchants, and plain-English insights.
  Links to the Transactions page can filter by date and by the size of a payment in pounds. The CSV export uses the same filters.
- **Projections.** Where your estate value heads if your income, spending and saving carried on,
  with each account growing at its own rate after charges. Shown as a range, not a single line, in
  today's money or future pounds, with a spending slider and a comparison against any past period.
- **Investments & pensions.** Value against money paid in, money-weighted returns, holdings and
  allocation, LISA bonus and penalty-adjusted value, and a retirement outlook.
- **Tax year.** The ISA allowance, the LISA, the pension annual allowance with its taper and
  carry-forward, and interest against what you can earn tax-free.
- **Self Assessment prep.** The figures an SA100 return usually needs, gathered from your data with
  their sources and gaps flagged.
- **Assumptions & research.** Every modelling assumption (inflation, expected returns, fees,
  withdrawal rate…) is a dated, sourced record you can see and override. Agents can research your
  funds and providers from public sources and keep the assumptions current; the app says which
  figures are computed from your data and which are inferred.

Everything you import is a draft until you have reviewed it against the original document, side by
side.

![Overview, on generated demo data](docs/images/overview.png)

> **UK only, and not financial advice.** The tax rules, allowances and providers are the UK's. The
> app shows you your own figures and some arithmetic on them; it does not tell you what to do with
> your money. Its **Self Assessment** pages gather figures for you to check: **check everything
> yourself** against your own records and HMRC's guidance before you submit anything.

## Try it on demo data

[![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/jameshaworthcs/countinghouse?quickstart=1)

In a codespace of your own (on your GitHub account and its Codespaces quota), the demo builds and
opens in your browser after a minute or two: an invented household, nothing real, and no LLM. Its
sign-in page shows a throwaway login, made afresh each time it starts
([SELF_HOSTING.md](docs/SELF_HOSTING.md), "The demo in a codespace"). Or run it yourself:

```bash
git clone https://github.com/jameshaworthcs/countinghouse.git && cd countinghouse
npm install
npm run demo          # generated demo data at http://127.0.0.1:4770: nothing real is touched
npm run dev           # development on demo data: API on :4760, UI with hot reload on :4761
```

### Requirements

Node 22.18+ (24 recommended). To read PDFs and screenshots, you also need one of these:

- **A model on your own machine:** Ollama, vLLM or another OpenAI-compatible server.
- **A cloud model, with your own API key:** OpenAI, Gemini, OpenRouter, Anthropic or another
  OpenAI-compatible service.
- **A command-line tool you are signed in to:** Antigravity (`agy`) or Claude Code (`claude`).
- **Offline OCR:** `tesseract-ocr` and `poppler-utils`. It needs no model, but is less accurate.

The model must be able to read images. Install `poppler-utils` too: every model except Claude needs it
to read PDFs. Then, in Settings → Models:

1. Choose the model for *Read documents* and *Check a reading* (offline OCR needs only the first).
2. Unless the model runs on your own machine, turn on *Allow sending personal data to …* for its
   provider. This is off for every provider in a new data repository.

An Anthropic key goes in `.env` as `ANTHROPIC_API_KEY`. For Antigravity and every other provider, local
or cloud, see [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md#antigravity-and-extra-model-providers-optional).

Two optional features run on fewer models for now: monthly reviews and insights need Claude Code, and
web research needs Claude Code or Antigravity.

### How well a local model reads documents

On 5 October 2026, a fully local model (Qwen3.6-35B-A3B) got **99.3% of 2,614 fields** right on 40
synthetic documents, with nothing sent to a cloud model. Read that figure with care:

- **It is a development set, not a held-out one.** The local model's instructions were corrected after
  an earlier run on the same documents, so expect less on layouts it has not seen.
- The documents are invented and imitate common layouts. Four of the 40 are CSV files, which need no
  model.
- It was weakest on Premium Bonds screenshots, with 7 of 17 fields right on two of them.
- It is slow: the run took 5.4 hours on one machine.

[eval/README.md](eval/README.md) says what is measured and how to run it on your own model. Whatever
reads a document, you still check the draft before anything is saved.

## Use it with your own data

Your data lives in a private git repository of its own, apart from this code, with no remote:

```bash
npm run init-data -- ~/dev/finance-data    # makes it, and prints the .env lines that point here at it
npm run set-password                       # a login: real data always needs one, even on this machine
npm start                                  # build and serve on 127.0.0.1:4760
```

To run it as a long-lived service (systemd, Caddy on a private network, deploys that roll back,
sign-in with your OpenID Connect provider, backups), see
[docs/SELF_HOSTING.md](docs/SELF_HOSTING.md).

### The monthly routine (about ten minutes)

1. Open **Import**. The *Monthly update* list shows which accounts need data this month, and how to
   export it from each bank's app.
2. Drop everything in at once: CSV exports, PDF statements, screenshots of ISA, LISA and pension
   apps. On your phone, the same page opens your camera roll. Anything saved into the data
   repository's `inbox/` (point a Syncthing folder at it) is picked up automatically.
3. Each file becomes a draft:
   - CSVs, OFX and QIF files are parsed on your machine, instantly.
   - PDFs and screenshots are read by a model (see "Privacy") in seconds to minutes.
   - Accounts are matched, transactions categorised and duplicates flagged.
   - Statements are checked (opening balance + transactions = closing balance).
4. Click **Commit all ready** for the clean ones, and review the rest side by side with the
   original. Each commit becomes one git commit in your data repository.

Follow a transaction link in an insight to see the payments it cites or export them as CSV.

## Privacy

Nothing leaves your machine except:

- **Documents for reading.** PDFs and screenshots go to the model you choose for each task
  (Settings → Models): one on your own machine or private network, or a provider you choose, such as
  OpenAI, Google or Anthropic. Every import shows which read it. CSV, OFX and QIF files never leave
  the machine.
- **Your figures, for the AI features you use.** Asking a question, or having a monthly review or
  insights written, sends the figures it needs to the model chosen for that task. Nothing personal
  goes to an outside provider until you allow that provider in Settings → Models.
- **Research queries,** when you turn agents on (they are off in a new data repository). They carry
  only public, non-personal facts: fund names, ISINs, provider product pages. No balances,
  transactions or personal details ever go into one. Agents that read your figures get no web
  access.
- **Sign-in,** if you use an OpenID Connect provider: only the protocol goes there, never your data.
- **Trading 212,** only if you set up its optional live feed (an API key in `.env`): the app asks
  Trading 212 for your account's value and holdings. Only the key goes there; nothing of yours is
  sent ([docs/SELF_HOSTING.md](docs/SELF_HOSTING.md), "Trading 212 live feed").
- **Public market data,** only if you turn it on (Settings → Feeds & market data): exchange rates from
  Frankfurter and fund prices from Yahoo Finance. Only currency codes, ISINs, tickers and dates are
  sent, never holdings or balances.

There are no analytics, no CDNs and no fonts from the web.

## Security

- **Network exposure.** The server binds to `127.0.0.1` only. A reverse proxy (Caddy) can expose it
  to a private network such as a tailnet; never the public internet. The one exception is a read-only
  demo mode with no sign-in, which refuses to start on anything but generated demo data
  ([docs/HOSTED_DEMO.md](docs/HOSTED_DEMO.md)).
- **Login.** OpenID Connect (with PKCE; only a verified address on `FINANCE_OIDC_ALLOWED_EMAILS`
  gets in) or a password (a scrypt hash in `.env`, with throttling). The session is a signed
  HttpOnly, Secure, SameSite=Strict cookie. Without a login, the app answers only direct local
  requests, and refuses to start on real data.
- **Request guards.** A Host allow-list blocks DNS rebinding, a CSRF header plus an Origin check
  protects writes, and a strict CSP applies.
- **What's stored.** Account and card numbers are kept as their last 4 digits only. Original
  documents are archived in the data repository, which can be switched off in Settings.
- **Keep your data repository private.** It is your financial history. It has no remote and refuses
  to push; the app warns if it gets one.

Found a vulnerability? See [SECURITY.md](SECURITY.md).

## Commands

| Command | What it does |
|---|---|
| `npm run demo` / `npm run demo:reset` | Serve on :4770 / regenerate the synthetic dataset in `demo-data/` |
| `npm run dev` | Demo data, API with reload on :4760, Vite UI on :4761 (`FINANCE_DATA_DIR` to change) |
| `npm start` | Build the UI and serve on `127.0.0.1:4760` (`PORT` to change; real data needs a login) |
| `npm run init-data -- <dir>` | Make a private data repository |
| `npm run deploy` | Deploy `main` (or `-- <ref>`) to the live service, with rollback; `-- --status` shows what is live |
| `npm run import -- <files…>` | Queue files for import from the terminal (copies them to the inbox) |
| `npm run records -- keys \| status \| check \| write` | The validated write path for assumptions, research and insights ([docs/AGENTS.md](docs/AGENTS.md)) |
| `npm run set-password` | Set a password login (a scrypt hash into `.env`); not used where OIDC is set up |
| `npm run validate` | Check the data directory against the format (the same checks as start-up) |
| `npm run check` | Typecheck + lint + tests |
| `npm run screens` | Screenshot every page of the demo in headless Chrome (fails on console errors) |
| `npm run leak-guard` | Check code, tests, docs and commits for personal data ([docs/LEAK_GUARD.md](docs/LEAK_GUARD.md)) |
| `npm run fixture:anonymise -- <file>` | Turn a document a real import failed on into a synthetic test fixture |

## Your data

Your data is plain JSON and JSONL, documented field by field in
[docs/DATA_FORMAT.md](docs/DATA_FORMAT.md), with JSON Schemas in [`schemas/`](schemas/). Money is in
pounds (2 dp), signed from your point of view. Dates are `YYYY-MM-DD`. Every record points back to
the import and original document it came from. You can query it with anything:

```bash
jq -s 'map(select(.category=="groceries")) | map(.amount) | add' ~/dev/finance-data/data/transactions/*/2026.jsonl
duckdb -c "select category, sum(amount) from read_json('data/transactions/*/*.jsonl') group by 1 order by 2"
```

The app commits every change automatically, so git history is a complete audit log; back the data
repository up regularly. Format changes are handled by versioned migrations, and derived fields
(payees, categories, transfer links) can be recomputed from stored source fields at any time. You
never need to re-import old documents. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Documentation

| | |
|---|---|
| [docs/ROADMAP.md](docs/ROADMAP.md) | Principles, what is not built yet, and what to revisit |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | How it works: store, ingestion pipeline, analytics, web app |
| [docs/DATA_FORMAT.md](docs/DATA_FORMAT.md) | The data format, file by file and field by field |
| [docs/INGESTION.md](docs/INGESTION.md) | Importers, adding a bank, how document reading works |
| [docs/UK_RULES.md](docs/UK_RULES.md) | Tax-year rules and allowance tables, with sources |
| [docs/FORMULAS.md](docs/FORMULAS.md) | Every computed figure: the formula, its inputs and its tests |
| [docs/AGENTS.md](docs/AGENTS.md) | The contract for agents: research, assumptions, insights and the write path |
| [docs/SELF_HOSTING.md](docs/SELF_HOSTING.md) | Running it as a service behind Caddy on a private network |
| [docs/HOSTED_DEMO.md](docs/HOSTED_DEMO.md) | The public, read-only demo: its mode, its container image, and what is left before it is hosted |
| [docs/LEAK_GUARD.md](docs/LEAK_GUARD.md) | How personal data is kept out of this repository |
| [docs/DECISIONS.md](docs/DECISIONS.md) | Decision log |
| [CONTRIBUTING.md](CONTRIBUTING.md) | How to contribute: synthetic data only, the leak guard, commit messages |

## Licence

Counting House is released under the [MIT License](LICENSE).

Made by [James Haworth](https://j-h.ai).
