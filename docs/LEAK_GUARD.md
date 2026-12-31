# The leak guard

Everything in this repository (code, tests, fixtures, docs and commit messages) uses invented
values. The leak guard (`scripts/leak-guard.ts`) checks that, at every place something could leave:
before a commit, in a commit message, before a push, in CI, and before Claude Code writes a file.
Most real values that reach code arrive the same way: a regression test or a comment written
while debugging a real import. The guard catches those.

It runs under plain Node (types stripped, no build), so a hook takes a fraction of a second. Its
output is always masked (`O*** P********`, `£2*,***.**`): it never prints a value it found, so CI
logs and Claude transcripts stay clean.

## What it looks for

1. **The denylist**, built from your own data directory and never committed. It looks for the
   data in this order: the `--data` option, `dataDir` in `~/.config/finance/leak-guard.json`, then
   `FINANCE_DATA_DIR`. With none, it runs on patterns and extras only, and says so. It collects:
   - from `profile.json`: your name, your surname, and your date of birth in the usual formats;
   - from `people.json`: every name and alias, and a surname on its own when it is in no dictionary
     ("Jones" and "Baker" would find everyone);
   - from `accounts.json`: names and aliases that are not just a provider and a product ("Chase
     Saver" is left out), and last-4s;
   - from `employments.json`, payslips, figures and HMRC's records: employers and their aliases
     (and each name's own distinctive word), PAYE references with their spacing variants, and
     payroll numbers;
   - from `companies.json` and `agreements.json`: names, numbers, counterparties, references and
     the details that name a place or a person;
   - from a company's books (`companies.json`, `books`): each filing's reference with four digits
     or more (a submission receipt, a payment reference; a form's name such as "CT600" is not one),
     and every figure its filings hold (VAT boxes, micro-entity lines A–K, Corporation Tax, a VAT
     return's corrections of earlier errors and its own errors reported separately, with HMRC's
     reference) at a small company's threshold: £100 or more with pence, or £250 or more in whole
     pounds that is not a multiple of £10 or a year, and not a placeholder. The VAT number is not stored.
     The director who signed accounts filed (`approvedBy`, in the books and in decided proposals) or
     is to sign them (`signingDirector`), and each dividend's director and shareholders, by name and surname;
     where the board met, a dividend's note and its totals; and the registered office the accounts state (`registeredOffice`), whole, by its
     parts and by its own words; and what the owner wrote in each period's accounts notes (`accountsNotes`: the
     commitments, arrangements and directors' notes, an advance's interest and conditions, and what the company did) when more
     than common words, with their own distinctive words (each of them), their totals and amounts written off or waived
     at the same small company's threshold;
   - from a company's general ledger: every money figure of its own accounts' rows (their amounts,
     codings and split lines) and of its journals (`journals.jsonl`, and those decided proposals wrote
     or kept), at the same small company's threshold; and each journal's memo and evidence when they
     are more than common words, the memo's own distinctive words, and an evidence's reference;
   - from transactions: payees that are not on the public lists (`src/shared/merchants.ts` and
     `src/shared/institutions.ts`) and not plain bank wording, with their places; and, for a payee
     seen at most three times, its descriptions and references;
   - from what you wrote yourself: the names, purposes, rules and reasons of money set aside
     (`earmarks.json`); your rules' names, payees and the words they match (`rules.json`; a pattern's are
     left out); your notes and what was proposed from them (`notes.jsonl`); your plans and facts
     (`context.jsonl`); your goals (`goals.json`); categories you added (`categories.json`); what
     reviews asked of you and what you answered (`actions.json`); what you noted when confirming an
     account's records (`coverage.json`); why you set an assumption (`assumptions.jsonl`; an agent's
     come from published research, so only their figures); what receipts say (`receipts.jsonl`: the shop, its lines and notes); and your
     return's answers (`returns.json`); and your notes on capital gains records (`cgt.json`). A short phrase is taken whole. From any of them, a capitalised
     word that no dictionary, name list or public list has is taken alone, and so is a distinctive
     amount written with a £;
   - amounts that are distinctive (£100 or more with pence, or £1,000 or more in whole pounds that
     is not a multiple of £50 or a year, and not a placeholder such as 9999 or 999.99), from every
     record that holds money, except figures the UK rules make public (`src/shared/uk.ts`,
     `docs/UK_RULES.md`); and holdings' units.

   Words the system dictionary (`/usr/share/dict`) knows in lower case count as plain wording for
   payees, descriptions and places; an initial ("J Smith") keeps a name a name. A town a payment
   was made in is not an employer's word: a city may show. With no dictionary installed, surnames and
   words in what you wrote are not taken alone, and the guard says so when it builds the list.
   The denylist is cached in `~/.cache/finance/leak-denylist.json` (0600) and rebuilt when a file
   in the data directory changes. The guard refuses to write the cache inside a git repository.
2. **Extras**, `~/.config/finance/leak-extra.txt` (0600): what the data cannot supply, such as your
   addresses, NI number, phone numbers, private hostnames and addresses on your network. One token
   per line, `#` for comments, `re:` before a regular expression (matched against lower-cased
   text). `head:` before either flags it everywhere except a `--history` scan, for a name that is
   fine in old commits but must not appear again. `npm run leak-guard -- --deep` writes postcode
   and address candidates from the readings under `data/imports` to
   `~/.config/finance/leak-extra.candidates.txt` for you to pick from; nothing is added by itself.
3. **The allowlist**, `.leakguard-allow` (public): generic or invented terms that collide with the
   denylist or a pattern. `path-glob:term` allows a term only in matching paths (the part before the
   first colon has no spaces). Never add a real value to silence a finding: change the value.
4. **Built-in patterns**, which need no data, so CI runs them too:
   - NI numbers with a valid prefix (HMRC's examples, such as `QQ123456C`, are allowed);
   - card numbers (13 to 19 digits that pass Luhn), except the networks' test numbers and
     timestamps;
   - IBANs that pass the mod-97 check, except documented examples;
   - a sort code followed by an 8-digit account number within 20 characters;
   - email addresses outside `example.com`/`.org`/`.net`, `*.test`, `*.invalid`, `*.example`,
     `*.localhost`, `users.noreply.github.com` and GitHub's own `noreply@github.com`;
   - addresses on a tailnet: CGNAT IPv4 (`100.64.0.0/10`) and Tailscale's IPv6 range (a prefix or
     a range on its own is documentation, not an address);
   - UK postcodes;
   - employer PAYE references (tax offices 000 and 123 are left for examples).
5. **File rules**: a new PDF, image, spreadsheet, CSV, OFX, QIF or Word file outside
   `tests/fixtures/`, `eval/`, `docs/images/` and `src/web/public/`; an image carrying GPS or camera
   (EXIF) metadata; and, as a warning, any file over 1 MB.

Text is NFKC-normalised and lower-cased, and characters that show nothing (zero-width spaces and
joiners, marks of text direction, a byte order mark, a soft hyphen) are taken out; names are looked for
again with a space for each, which may be all that parts two words. A token must be bounded by something that is
not a letter or a digit. The words of a token match however they are joined: any whitespace, so one
wrapped across lines is found; any dash; a slug, an identifier or an address (`jo-bloggs`,
`jo_bloggs`, `jo.bloggs`); a URL (`jo+bloggs`, `jo%20bloggs`, `jo%2Dbloggs`); or camelCase, inside a longer name too (`getJoBloggsPot`). An allowed
term is allowed in each of those forms. ’ and ' are the same. An amount is found however it is written (`-£1,234.56`,
`1234.5`), and an integer of six or more digits is read as pence with `--pence`. A last-4 counts
only within 24 characters after "ending", "last 4", `**`, `xx`, `•`, "account" or "card".

## Modes

| Command (`npm run leak-guard -- …`) | Scans |
|---|---|
| `--staged` | Added lines and new files in the index (the pre-commit hook) |
| `--commit-msg <file>` | A commit message (the commit-msg hook) |
| `--range <a>..<b>` | Each commit's message, its author's and committer's email (they must be yours, or GitHub's own on commits it makes: a merge on the website, Dependabot's updates), the lines it adds and its new files |
| `--pre-push <remote>` | The same, for what git is about to push (the pre-push hook): the commits its remote does not have yet, as far as this clone knows ([below](#what-a-push-checks)) |
| `--tree [<rev>]` | Every file at a revision |
| `--worktree` | Every file as it is on disk, tracked or new (ignored files are left out) |
| `--history` | Every file version and every message reachable from a branch, a tag or a remote: what can be published. Other refs (a stash, a tool's checkpoints) stay on the machine, and the pre-push hook checks anything leaving it. `--json` adds each finding's line key (sha256 of the line) |
| `--stdin --path <p>` | Standard input, as the content of `<p>` |
| `--claude-hook` | A Claude Code PreToolUse call (Write, Edit, NotebookEdit) |
| `--deep` | Postcode and address candidates from the readings, for the extras file |
| `--rebuild` | Rebuild the denylist now |

Options: `--data <dir>`, `--patterns-only` (CI, which has no data), `--json`, `--summary` (counts
only), `--pence`, `--exclude <glob>` (repeatable), `--repo <dir>`. Exit codes: 0 clean, 1
findings, 2 error. For `--claude-hook`, 2 blocks the write; a guard that cannot run blocks it too.

`data/` and `ops/` are private paths. In a repository that tracks its data beside the code (where
`data/meta.json` is tracked), they are left out of every scan, and a commit that changes nothing
else (the app's own data commits) is not scanned at all. Anywhere else, adding a file under them is
itself a finding.

### What a push checks

Every commit being pushed is checked, except those the remote being pushed to already has: the branch's old
tip there, as git reports it, and what that remote's own tracking refs (`refs/remotes/<remote>/`) hold. So a
branch can be rebased over someone else's commit already on `origin/main`, while a new or rewritten commit
is always checked.

- **Another remote's refs never count.** A commit on `origin` is checked before it goes to `backup`.
- **Some pushes leave out the old tip alone:** one to a URL, and one to a remote whose push address is
  another repository than it fetches from. HTTPS and SSH addresses of one GitHub repository are the same.
- **Tracking refs are as of your last fetch.** If a push stops on commits its remote has, `git fetch <remote>`
  first. On a fork, bring its `main` up to date and fetch it before you push a branch made from the original's.
  After pointing a remote at another repository, run `git fetch --prune <remote>`, or the old one's refs still count.

## Hooks

- **Git:** `npm run hooks:install` (also run by `npm install`, as `prepare`) writes `pre-commit`,
  `commit-msg` and `pre-push` into the repository's common hooks directory, which every worktree
  shares. A hook that was already there is kept as `<name>.chained` and runs after the guard. An
  older checkout's `npm install` never replaces a newer version of the hooks. If you set
  `core.hooksPath`, make its hooks call the repository's own.
  - The data-only check runs in the shell before Node starts, so the app's commits work wherever
    it runs.
  - Never commit with `--no-verify`.
  - They run no tests. Git sets `GIT_DIR` and others for whatever a hook starts, and a test's own git
    commands would then act on the repository being committed to: `vitest.config.ts` and
    `scripts/workspace-setup.sh` clear them, for a hook of yours that does run tests.
- **Claude Code:** `.claude/settings.json` runs `--claude-hook` before every Write, Edit and
  NotebookEdit. A write into the project that holds a finding is blocked, and Claude is told
  what was found, masked. Paths outside the project or ignored by git are not checked.

### A clone with no data

The guard finds your data by your own settings, not by the checkout, so its hooks read it from every clone
on the machine. A clone meant to stay apart from it (a coding agent's, say) can be set to run on the
built-in patterns alone, as CI does:

```bash
git config leakguard.patternsOnly true     # in that clone: its hooks, its worktrees and Claude Code's writes
LEAK_GUARD_PATTERNS_ONLY=1 git push        # or for one command
```

Neither the data, its cached denylist nor the extras are read, and the guard says so on each run. Nothing
sets this for you, and without it every check is as before. It cannot see your own names and amounts, so
never set it in a checkout you use with your data. To keep it from being set by accident:

- `leakguard.patternsOnly` counts only in the clone's own configuration, never in your global one. A clone's
  worktrees share it, so a worktree of your usual checkout is checked in full: use a separate clone.
- A repository that tracks its data beside the code ignores both, and says so.
- `--data <dir>` on the command line is still followed. `--deep` refuses to run.

## When it finds something

Replace the value with an invented one, keeping what the test or example means: adjust the expected
results and keep the arithmetic consistent. A test never needs a real value; build a fixture from
invented names, shifted dates and changed amounts. If the match is a generic term that happens to
collide (a product name that is also an account's name), add it to `.leakguard-allow`.

Run `npm run leak-guard -- --history` now and then: the denylist grows with the data, so an old
commit can match something new. Most such matches are coincidences.
