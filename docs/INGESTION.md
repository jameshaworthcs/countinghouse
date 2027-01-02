# Ingestion

How files become data. The pipeline itself is described in [ARCHITECTURE.md](ARCHITECTURE.md);
this page covers the formats, the engines, and how to extend them.

## Ways in

- **Import page**: drag and drop, paste a screenshot or file (`Ctrl/⌘+V`), or *Choose files*. On a phone this opens the camera roll.
- **Anywhere in the app**: drop a file on any page, or paste a screenshot or file (`Ctrl/⌘+V`) to review a preview and optionally choose an account before uploading (on an account's page, that account is pre-selected).
- **An account page** (or a row in the monthly checklist): the upload is pinned to that account,
  so no matching is needed.
- **The inbox**: the data repository's `inbox/`, or wherever `FINANCE_INBOX_DIR` points. Drop
  statements, exports and screenshots there while the app runs: each is ingested when it stops
  growing, moved into the work area, and waits for your review on the Import page (on commit it
  goes into `data/documents/`). The inbox is gitignored. Point a Syncthing folder at it and phone
  screenshots arrive automatically.
- **The terminal**: `npm run import -- files…` copies them to the inbox. If a name is already taken, the copy gets a number before the extension, e.g. `statement (2).csv`.

The same file twice (by SHA-256) is recognised as already imported, or as already waiting, even when
both arrive at once. One already waiting that you upload again onto an account goes to that
account: a draft you have not changed is drafted again for it, and one you have keeps your changes.
That holds whatever it is waiting for: its turn, its columns to be mapped, or another try after a
reading failed. Of an export split by currency, the part in that account's currency goes there.

## Deterministic formats (parsed on this machine)

| Format | Parser | Notes |
|---|---|---|
| Monzo CSV | profile `monzo` | Keeps time, transaction id, merchant name/address, Monzo category, local-currency amount |
| Starling CSV | `starling` | Running balance; "Opening Balance" row becomes the opening balance |
| Revolut CSV | `revolut` | Completed rows only, fee applied, split into one account per product × currency |
| Barclays CSV | `barclays` | Newest-first handled; last 4 of the account column |
| Chase UK CSV | `chase` | Running balance and time; the description is "Transaction Description", and "Transaction Type" (Transfer, Payment, the FX rate of a cash withdrawal abroad) is kept as the type. No account type: Chase exports its current account, saver and card alike, so the account is the one you upload it to, or your choice. Its card payments ("To Credit Card", "To Revolving Line Account") are card payments |
| Lloyds / Halifax / Bank of Scotland / TSB CSV | `lloyds-group` | Debit/credit columns |
| NatWest / RBS / Ulster CSV | `natwest-group` | Blank first line, spaced headers |
| Nationwide CSV | `nationwide-current`, `nationwide-credit-card` | Windows-1252 `£`, preamble with account name and balance |
| Amex CSV | `amex` | Positive = charge (signs inverted); merchant address; reference as id |
| Aqua CSV | `aqua` | Positive = charge (signs inverted); the Note column, what the statement shows, as the reference |
| PayPal Credit CSV | `paypal-credit` | Positive = charge (signs inverted); `date,id,amount,description`, amounts as `£3.49` |
| Tide CSV (business account) | `tide` | Money in and out in two columns ("Paid in", "Paid out", both positive), date and time in one "Date" column (`YYYY-MM-DD HH:MM:SS`), Tide's "Transaction ID" as the row's id, "Transaction type" (FasterPaymentIn, CardPaymentOut, DirectDebit, Fee…) kept as the type, "Category name" as the bank's category, the description and reference joined. Only rows with Status "Cleared": any other (pending, declined) is left out and counted among the rows skipped. From, To and "Initiated by" stay in the row as read. Current account by default; any account you upload it to |
| Capital on Tap CSV (business card) | `capital-on-tap` | Purchases positive and repayments negative (signs inverted); the clearance date is the date, as the posting date is for other cards, with the authorisation date kept as the transaction date (a row not yet cleared has no date, and is skipped with a note). "Merchant Name" is the payee, "Original Amount" and "Original Currency" a payment's amount abroad (blank or padded currencies tolerated), "Card Ending" the card's last 4 digits; the cardholder's name stays only in the row as read |
| Tesco Bank credit card CSV | `tesco-bank-card` | Sign from `Debit/Credit Flag` (a payment is `-£9.99`, `Credit`); posting date is the date, transaction date kept; Windows-1252 |
| Virgin Money credit card CSV | `virgin-money-card` | Tesco Bank's columns but for "Merchant State" (Tesco has "Merchant County"), read the same way |
| Wise balance statement CSV | `wise` | "TransferWise ID" as the id, "Payment Reference" as the reference, the running balance of each currency. Every currency in it is an account of its own (below) |
| Midata CSV (Santander's semicolon-separated export, among other banks') | `midata` | One signed amount column headed "Debit/Credit"; names no bank, and masks who some payments were with. Current account |
| HSBC CSV (no header) | `hsbc` | Matched by the shape of the first row |
| first direct and other Date/Description/Amount CSVs | `date-description-amount` | Day first or month first, whichever the whole file shows (below). A "Balance" and a "Currency" column are read when it has them. Names no bank, so says nothing about signs: a file for a credit card is read card style on the same rule as an auto-detected mapping (below), with the same warning, and the review page can change the signs back |
| Trading 212 CSV | `trading-212`, `trading-212-utc` | Both layouts: "Time", and the current one with "Time (UTC)", notes, withholding tax, stamp duty and conversion-fee columns. "Total" is the cash moved (fees and tax included); buys and withdrawals are money out; deposits count as contributions, a free-shares promotion as income in the account. UTC times become the UK day and time, in both: the older layout's "Time" is UTC's without saying so. Rows with impossible calendar dates are reported and skipped. A stock split's two rows ("Stock split close", the units before it, and "Stock split open", those after) are kept at £0.00, whatever their "Total" says the holding was worth, as Buy / sell rows with no bank id: they carry the id of the purchase they are of, and would pass for copies of it. Imports from before `csv-3` left them out: reading such a document again (below) lists them to add. No account type: Invest and Stocks ISA export alike, so the account is the one you upload it to, or your only Trading 212 one |
| Holdings exports (interactive investor's portfolio export, Hargreaves Lansdown's account summary, and any CSV with a name, quantity and value column but no dates) | `holdings-csv` | One snapshot per currency, using the value heading, Currency column or price heading in that order, then the mark on a value, or a price in pounds or pence. A holding with none of them is in the file's currency when it names one, in GBP (with a note) when it names several, and in its account's when it names none. Currency totals are excluded. Value, book cost and gain each use their own heading. Sterling costs and gains, including the printed gain total, are omitted for other currencies. GBX, GBp, pence or p means that column, including any printed total, is converted from pence to pounds unless the cell says £ or GBP. Prices can carry £, $ or €. A price in a different currency is omitted. Mixed exports use each currency’s own sum. Each snapshot records units ("Qty", "Units held"…; a "Holding" column is the units only when it has numbers in it and no other column gives them), price (in pence when a price says "p" or its column is headed "Price (pence)", "Price (p)", "Price (GBX)" or "Price (GBp)", unless the price itself says "£"; kept in pounds), value, book cost and gain per holding, SEDOL or ticker from the symbol; the account's value is what the holdings are worth (cash is not in the file), and its growth the totals line's gain. Hargreaves Lansdown's gives its cash, total value and day above the columns: used when cash and holdings come to that total (your name and client number are not kept); the wrapper from the file name (`…-ISA.csv`, `…-SIPP.csv`). A "Price Date" (or "Valuation date", "As at") column dates it, when every fund is priced on the same day, and "Unit Price" is a price. With no date in it, it is dated by the date in its file name, else the day the file was saved: an export is made as it is downloaded. It gives no asset classes, so the model takes each fund's from the latest statement that gave one ([FORMULAS.md §1](FORMULAS.md)) |
| Fund trade histories (a pension provider's "Trade Date, Transaction Type, Fund name, Value, Traded Units, Trade Price") | `pension-csv` | One row per trade, oldest first. The description is the type and the fund ("Contribution · Global Equity Fund"), the type is kept as the type and the fund as the payee, and the units (signed), price and fund as the row's `attributes`. A total line per fund ("Overall Total", no date) gives the units held: the rows are checked against it, and when every fund's rows add up to it the file is the account's whole history, so its period runs to the day it was downloaded (the date in its file name, else the day it was saved) rather than to its last trade. Rows that miss a total are named in a note |
| Investment platforms' lists: Freetrade's activity feed, Vanguard's cash and investment transactions, AJ Bell's transaction history | `investment-csv` | "Investment platforms' lists", below |
| Contribution summaries ("Contributor, Contribution Type, Contribution Amount", no dates) | `pension-csv` | What you ("You") and your employer ("Your Employer") paid in, one figure per row (`pension_contribution_employee`, `pension_contribution_employer`), as at the day it was downloaded. A file name that says "tax year to date" (or "ytd", "this year") makes them that tax year's so far (6 April to that day); otherwise they are since the start, with no tax year ([DATA_FORMAT.md](DATA_FORMAT.md)). Uploaded to a pension account, they are its figures |
| Anything else CSV | auto-detected mapping | Confident mappings import straight away (flagged), and the review page can change their columns and signs and save them as a profile; otherwise you map the columns once and save them. Money out and money in with a column each ("Debit Amount" and "Credit Amount", "Payments In" and "Payments Out") are read as the two they are, whichever comes first and even when one holds nothing (blank, 0.00, a dash or "N/A"), never one of them as the amount. A numeric column that is no money ("Credit Reference", "Payment Code") is never either of them, and with only one of the two, or with both filled on the same rows, you map the columns. Of several amounts on a row, the one billed or settled is read first, then a plain one ("Amount", "Value"), and one from before it was exchanged ("Original Amount", "Foreign Amount", "Local Amount") or that is a fee or a tax only when you confirm it; the currency read is that amount's own. The description is a column named for it ("description", "details", "narrative"…) before one naming the other party, and never a type column ("Transaction Type") while another will do. A file for a credit card (the one you upload it to, or the one a committed import went to when it is read again) reads a single amount column card style, money out positive, when its rows fail the card-signs check ([FORMULAS.md §13](FORMULAS.md)) as they stand and pass it flipped: a card's own export lists purchases as positive |
| Excel `.xlsx`, `.xls`, and HTML tables saved as `.xls` | `xlsx` → the CSV profiles | The first sheet with a table becomes rows (`src/server/ingest/xlsx.ts`, SheetJS), which go through the same profiles, holdings detection and column mapping as a CSV. Date cells become `YYYY-MM-DD`, counted from 1904 in a workbook that does (Excel for Mac once did); a cell shown only as a time becomes `HH:MM`, and a length of time (`[h]:mm`) its hours, past 24 too (`37:30`), each with its seconds when it has any and a minus below nothing; text cells stay text, so "01/09/2026" is read day first; numbers keep full precision. The review page shows the sheets as tables, one at a time. Only cells with a value are visited, whatever range a sheet claims, and a workbook too big to read says why: over 300,000 cells, 50,000 rows in a sheet, a value past column SR (512), 20 million characters, or 64 MB unpacked (`SHEET_LIMITS`). An `.xlsx` whose zip is damaged, or is not what its own directory says, is refused. The reading is done in a process of its own (`sheetRowsSafe`, `workbookSheetsSafe`; `xlsx-worker.ts`), stopped after 30 seconds or 768 MB, so no file can hold up or bring down the server. A formula gives the value saved with it. A spreadsheet that is not a list of payments (a timesheet, a sheet a month) is read by Claude instead: see "Spreadsheets that are not a list of payments" below |
| OFX / QFX (1.x SGML and 2.x XML) | `ofx` | Bank and credit-card statements, FITID as id, XML comments ignored, CDATA read literally, named and numeric character references decoded once, amounts, balances and exchange rates with a decimal point or comma; foreign amounts per `<ORIGCURRENCY>` (already converted) or `<CURRENCY>` (converted at CURRATE). With no `<CURDEF>` it is in its account's currency. A time with a zone is dated by the UK's day (below). A payment whose amount, once converted, is more than can be counted to the penny is left out and named, and a file with over 100 tags open inside one another (tags never closed) is refused as damaged |
| QIF | `qif` | Day/month order is one answer for the whole file, from the dates that can only be read one way; when some can only be read the other, a note says how many, and each of those records is left out and named. Unreadable dates are reported and skipped. A record with no end mark (`^`) before the next one starts (another date, amount, or whichever field it began with) is left out and named, and the next one is read: every record is either imported or listed as left out. A file of several accounts (an `!Account` record before each one's transactions, or a `!Type` of its own) gives an account for each, under its name when an `!Account` record of its own, of the same kind, comes before it; lists of accounts, categories, securities and the like are not transactions. An account's first record with the payee "Opening Balance", and no category but an account in brackets, is what it opened with and not a payment: the closing balance is that and every row since, on the day of the last, and none when a row could not be read. The format has no field for a currency, so it is in its account's, unless its amounts carry a mark (£, $, €) |
| Santander text export | `santander-txt` | Newest-first, running balances. Santander exports at most 600 transactions: a file with 600 covers from its oldest row, not from the "From" date in its header, and a note says which days to download separately (otherwise the days it lacks would count as covered) |

### Investment QIF files

Only cash movements are imported. Purchases, expenses and transfers out are negative.
Sales, distributions and transfers in are positive. This includes the corresponding actions
ending in `X`. Reinvestments, share transfers and splits do not move cash and are omitted.
Other actions keep the printed sign. In ordinary bank accounts the cheque number never sets the sign.

### The day of a timestamp

A timestamp that says its zone (`Z`, `UTC` or a numeric offset: `+02:00`, `+0200`, `+02`) is dated by the UK day it
fell on, in any CSV and any date format: `2026-04-05T23:30:00Z` is 00:30 on 6 April in BST, so in 2026/27, and
`2026-04-06T00:30:00+02:00` is 5 April. Its time is the UK's too, but a midnight on its own day stays one, as that is how
a date alone is often written. One with no zone keeps the day it prints.

An OFX file gives its zone in brackets, as hours from UTC, and since `ofx-8` it is read the same way: `20260405233000[0:GMT]`
is 6 April, and so are `20260405190000[-5:EST]` and `20260406043000[5.5:IST]` (minutes written as minutes, `[+5.30:IST]`, are taken
as such: no zone is 5.3 hours out). A midnight, in any zone, is a date alone and keeps its day.

The last day of a list and of a balance (`DTEND`, `DTASOF`), when its stamp falls past the UK's midnight, depends on the
payments of the UK's day (`lastDay`, `ofx.ts`), as a balance is what the account held at the end of its day:
- made by then, by their own zoned times: it is of the UK's day;
- all made later, or with no time or no zone: it is of the day written, and they count after it;
- none: it is of the UK's day, or of the day written at its last second (`235959`);
- some of each: the balance is the end of neither day, so none is recorded. A warning gives the figure printed and
  when it was taken, and holds the import for you.

Rows imported before `csv-10` or `ofx-8` keep the day the stamp printed. They are not moved by themselves, but `raw` has the stamp, so
rows are compared on the UK's day and time both sides (`inUkTime`, `src/server/ingest/uk-time.ts`): the same file imported
again, or a newer export of the same days, finds them recorded. A row whose day came from a column with no zone, or whose
stamps do not agree, is compared as recorded (an OFX row goes by the stamp that dates it, `DTPOSTED`, else `DTUSER`). Reading a
CSV again (below) offers each one's right day as a change; an OFX file is not read again, so a day is put right on the payment.

### What a CSV says as a whole

`src/server/ingest/csv.ts` (`csv-10`) settles seven things from the whole file, never row by row:

- **Which way round it is** (`src/shared/order.ts`). Newest first or oldest first is told from
  its first and last days. Rows of one day, and a file of only one, go by which order makes each
  running balance follow from the one before; with no balances, by the rows' times, else as listed. Balances
  are tried as money held (spending lowers them) and as money owed (a card's export, where spending raises
  them), one way for the whole file; when they fit both ways, they are owed only on a debt. The
  closing balance is the last row's, so the order decides it. Santander's text export is put in order
  the same way. When either order fits a single day's balances, the last row in Santander's
  newest-first export came first.
- **Whether its dates are day first or month first** (`detectDateOrder`, `src/shared/dates.ts`), for
  the plain Date/Description/Amount layout, and columns worked out or mapped with the order left to the app. One date that can only be read one way
  (13/01/2026, 01/13/2026) says how to read them all; with none, day first. When some can only be read
  each way, the more common wins, the others' rows are left out, and a warning says so.
- **Which way its money went**, for the plain Date/Description/Amount layout and columns worked out. Some
  exports print every amount without a sign, beside a column that says which way it went ("Dr/Cr",
  "Debit or Credit", "Transaction Type"). When every payment says debit (`Debit`, `DBIT`, `DR`, `DB`, `D`)
  or credit (`Credit`, `CRDT`, `CR`, `C`) there, and no debit is negative, a debit is money out and a credit
  money in. A file that signs its debits is kept as it is. A heading that names a card or an account ("Card
  Type", "Account Type", "Acct Type", "A/C Type") is never such a column: "Debit" and "Credit" there are the
  kind held. One that says both ways for an account ("Account Dr/Cr", "A/C Dr/Cr") is one. A negative credit
  is read as money in, as a card's own export prints it, only when at least one row says debit; with credits
  alone, the printed signs stand. Signs you choose on the review page take the column's place.

  Columns you save from a file that prints its signs keep such a column too, as a later file may print none
  and would be read as all money in. That is when every payment in the file says debit or credit there, every
  debit is negative and no credit is, and there is one of each; under a heading that says both ways ("Dr/Cr",
  "Debit/Credit"), debits alone will do. The file you save from is still read by its own signs. Not when you
  chose card-style signs. When the column changes a printed sign on a later file (a debit with no minus becomes
  money out), a warning holds the import back for you to look, as a refund can be marked "Debit" too. Save the
  columns again from that file and later ones like it are read without asking.

  Columns saved before 2026-12-30 do not have it, and a file they fit offers no columns to save. Delete the layout
  in Settings, then import the bank's next file and save its columns. Columns you save take the place of any saved
  before for the same headings.

  Saved columns are held to the same rule on each later file: where a debit is negative, or
  there are only credits and one is, that file's printed signs stand (but for a card's account, where a
  negative credit is a payment to it). When that is not what the saved column says, a warning holds the
  import back for you to look, and the columns are there to apply as you saved them. A payment to a card
  uploaded with no account is held the same way, and stays held once you choose the card.
- **How it prints money out and money in with a column each** (`sidesPrinted`, `src/shared/csv-sides.ts`). Most files
  print both without a sign, and some put a minus on every payment out. An amount against its column's own way is a
  reversal: `-12.00` under "Debit Amount" beside debits with no minus is £12 back. A column is printed the way most of
  its amounts are, unless the running balances follow only when read the other way. With no money in the other column,
  balances fit every sign turned round just as well (money owed for money held), so they settle nothing, whatever the
  kind of account. A column with both kinds of amount that the balances do not settle is a warning, which holds the
  import back. So is a column whose only amount has a minus: `-12.00` alone under "Debit Amount" can be a payment in a
  file that prints a minus on each, or £12 back. It is read as the first, and the warning says it could be the other.
  Two or more, all with a minus, are how the file prints them. The first row's own balance settles nothing, but a line
  of the opening balance before it does, in a file of one account (one currency, and one account number where a column gives it). Lines of a balance are never put among the payments,
  so an empty one, or a closing one, changes nothing. On an account known to be of your money, balances held that agree with most of
  the column settle it. An amount marked DR or CR says itself which way it went: `50.00 DR` and `-50.00 DR` are £50 out.
  The column form's preview (`src/web/lib/csv-preview.ts`) reads the signs by the same rule, from the few rows it shows.
- **Which rows have moved no money.** In a layout with no rule of its own for it (Revolut's and Tide's have one), a
  "Status" or "State" column (each is looked at, as a "State" can be a place) that says a row is pending, processing, uncleared, declined, rejected, failed, cancelled,
  reverted, void or expired leaves it out, and a note says how many. A refund listed as pending and again as posted
  is one refund. Any other word there leaves nothing out.
- **How many currencies it has.** A row's currency is its currency column's (a code, a sign or a name:
  "USD", "US$", "US Dollar"), else the mark on its amounts, else the one their headings give ("Amount
  (GBP)", "Amount in USD"). "C$" and "A$" are Canadian and Australian dollars. A "$" or "¥" alone is the
  dollars, yen or yuan that a heading, else another row, names, and US dollars or yen when none does. A
  currency column that says something else is read as blank, with a warning. A file with more than one
  gives an account for each, with its own rows and balances: money in one currency is never added to another.
  Uploaded to an account, the part in that account's currency goes there. A row that names no currency
  takes the file's when there is one; GBP, with a warning, when there are several; and its account's
  when the file names none ("From extraction to draft", below).
- **Whether its quotes are sound.** An opening quote that never closes would swallow every row after
  it, or join two rows into one. Such a file is read line by line instead: a cell may still run over
  several lines, and a line that cannot be read with its quotes is read without them when that gives
  the columns the rest of the file has. Two stray quotes pair up, with no error: what is between them is one
  cell to any reader, so two payments become one with the second's amount, or a payment takes its balance for
  its amount. A cell over several lines, or a row short of a column, is looked at for that: when its lines
  begin as the file's rows do, they are read as rows, and said.

What is wrong with the file is a warning on the import, with the line numbers, so it waits for you and
is never in "Commit all ready": malformed quotes (rows read without them, and rows that could not be
read at all, each counted), a row with more values than there are columns, mixed date orders,
characters that are not valid text, and **any row left out as its date or amount could not be read**, named by
its row and what it has there. That goes for every list read from a CSV (holdings, fund trades and contributions
too, and for an OFX, QIF or Santander text file). A total or a balance under the rows ("Total", "Closing balance": the whole of a cell, as "TOTAL FITNESS" is a
shop), a line of words, and a card payment not cleared yet (it has the day
it was made and no other) are not payments left out.

A text file (CSV, OFX, QIF, Santander's) is UTF-8 when its bytes
make at least as many UTF-8 characters as they leave stray, else Windows-1252, so one damaged byte shows as
"�" and leaves every "é" and "£" as it was. A "€", dash, curly quote or emoji with one byte changed or lost counts as
UTF-8, as what is left of it is nothing anyone writes in Windows-1252 (a letter before a curly quote, "Niccolò’s", is). A byte that Windows-1252 has no character for
shows as "�" too, and is said.

### Investment platforms' lists

A platform's own list of trades, dividends and money in and out, in a layout whose exact columns are
known (`src/server/ingest/investment-csv.ts`, `investment-csv-2`). A profile you saved for the file goes
first; one no layout here fits is mapped like any other CSV.

- **Each row is the cash it moved**, with the sign the file prints, dated by the UK's day. Where a file
  prints none, the sign is what the row says it is (below). The trade
  is kept beside it in `attributes`: `tradeType` (`buy`, `sell`, `free-share`, `dividend`, `interest`,
  `deposit`, `withdrawal`, `transfer`, `fee`, `tax-relief`, `reversal`, `other`), `symbol`, `isin` or
  `sedol`, `units` and `unitPrice` (in the account's currency, pence made pounds), `fee` (stamp duty and
  conversion, counted in the amount already) and `taxWithheld`, each only when the file gives it.
  Freetrade gives the tax in the share's currency: it is put in the account's by what the net
  distribution beside it came to when it was paid in.
- **A file is read whole or not at all.** A kind of row the layout does not know, a printed sign that is not
  its kind's (a dividend of -£1.20, a charge of +£3.00), or a balance that does not follow leaves the file to
  be mapped. A printed minus is never dropped.
- **A file with no sign on any amount always waits for you**, with a warning that says which rows were taken as
  money out: which way money went is then only what the words say. Freetrade's feed never prints one. (Vanguard's
  balances show it, row by row.)
- **Freetrade**: the activity feed, with its older and newer column names. Which way each
  entry went is its type, and "Buy / Sell". A share given to you moves no
  cash, so its amount is £0.00, with its price that day kept. Monthly statements and tax certificates in
  the feed are left out, and said. A trade whose units and price do not come to what it moved is a
  warning, so the import waits for you.
- **Vanguard**: the "Cash Transactions" table, whose balance is the account's cash and must follow row
  by row, with units and prices from the "Investment Transactions" table when the file has it. Its four
  columns (Date, Details, Amount, Balance) are any bank's, so without either title every row must be
  worded as Vanguard words them, with a trade or a dividend among them.
- **AJ Bell**: Date, Transaction, Description, Quantity, Price, Amount (GBP), Reference, signed or not,
  with prices in pounds or pence, whichever comes to the amount. With no sign, a row is money in only when its
  type is wholly the words of one ("Cash dividend", "Regular subscription"). Any other wording ("Overdraft
  interest", "Dividend clawback", "Unpaid subscription", or a dividend "Reinvested in…") can be money out, so with
  no sign on it the file is left to be mapped, and with one it has to be the way it goes ("Interest charged" of
  +£1.50 is not). Written from its published description,
  not yet from a real export: another set of columns is mapped as before.

### Adding a bank's CSV layout

The easy way: import the file, map the columns on the review screen and give the mapping a name. It
is saved to `data/csv-profiles.json`, and the next file with the same headers imports
automatically.

To make it built in:

1. Add an entry to `src/server/ingest/csv-profiles.ts`.
2. Add a synthetic fixture to `tests/fixtures/`.
3. Add a test to `tests/parsers.test.ts`.

A profile is data:

- `headerSignature` identifies the file.
- `columns` map roles (date, description, amount or debit/credit, balance, id, time, type,
  reference, category, merchant fields…) to header names.
- The rest are options: `dateOrder`, `amountSign`, `filter`, `splitBy`, `negativeWhen`, `positiveWhen`.

### HMRC's pages

A page saved or printed from HMRC's online services (gov.uk) is a PDF with its words as text, in one
layout per kind of page. `src/server/ingest/govuk.ts` reads it from that text (`pdftotext`, engine
`govuk`, "gov.uk page, read on this machine"): nothing goes to Claude. A PDF that is none of these,
or has no text (a scan), goes to Claude as before.

| Page | Gives |
|---|---|
| Check your Income Tax: taxable income from an employer | a `payment` for each pay date, as the employer reported it, and the job's estimate or leaving date |
| Check your Income Tax: your taxable income for a year | each job's pay for the year (figures) |
| PAYE Service: employment details | the `employment` as HMRC shows it that day: payroll number, dates, tax code |
| PAYE Service: all activity | `tax-code` notices and `event`s (a job started or ended, an allowance changed) |
| Check how much Income Tax you paid | the year's `settlement`: underpaid, overpaid or settled, and what is outstanding |
| Check your State Pension: summary | the `state-pension-forecast` |
| Check your State Pension: National Insurance record | an `ni-year` for each year |

The records go to `hmrc.jsonl` ([DATA_FORMAT.md](DATA_FORMAT.md)) under the job each is about.
The same record read twice (two printouts of one page) is stored once. To read another page: a
reader in `govuk.ts`, an invented fixture in `tests/fixtures/govuk/` and a test in
`tests/govuk.test.ts`. Bump `GOVUK_ENGINE_VERSION` when a reader changes what it reads.

### P60, P45 and SA302

Three forms have one official layout, whoever makes the PDF, and are read by rule from their laid-out
text by the same engine (`readHmrcForm`, `govuk.ts`). Pounds and pence can be in boxes of their own
("3,286 00"). Each has arithmetic of its own, and one that fails it, or lacks something needed, goes to a
model like any other document.

| Form | Gives | Must hold |
|---|---|---|
| P60 | the job's pay, tax, National Insurance and student loan for the year (figures, with its tax code and PAYE reference). Pay in a previous employment and the NI table are kept as printed values, and not counted | this employment and the one before come to the year's total, for pay and for tax; every line of the NI table is read (one with an empty cell or a refund, "R", which nothing else on the form can check, leaves it to a model, as leaving the line out would give less than you paid); so is each student and postgraduate loan amount, beside its label or alone on the line under it (a refund, pence, or one whose label is not certain leaves it to a model) |
| P45 | the `employment` as it ended (leaving date, pay, tax code, payroll number), and its pay and tax to that day (figures) | a leaving date, code, reference and employer; this employment's boxes, when filled in, no more than the total; the month number is the month it ended, or one beside it, or, paid by the week, the week number is within four of it |
| SA302 | the year's `settlement`, as at the date it prints; every line of it as printed values | income less allowances is the income taxed; each band is its amount at its rate, to a penny either way (HMRC taxes whole pounds, so only a rate with a fraction of a percent is rounded), and they come to the tax charged to the penny; that less the tax taken already is what is due or overpaid |

Your name, address and National Insurance number are never kept. The fixtures are
`tests/fixtures/govuk/*.layout.txt`.

### Several forms in one PDF

One PDF can hold two payslips, a P60 from each of two jobs, or the same P60 printed twice. Forms and
payslips are read one at a time, each from its own page (`eachForm`, `src/server/ingest/bundle.ts`), so none
is dropped and none added to another:

- **Two are two**, with their own employer, figures and dates. The same one printed again, the same in
  every figure, is counted once, and a note says so; a P60's employer is the same one as "Ltd" or "Limited", in
  capitals or not. One PAYE scheme under two names in a year leaves it to a model.
- **A P45's parts for a new employer** (2 and 3) are of the copy for you (1A) when they give the same job,
  leaving date, code and totals.
- **All of the PDF is accounted for, or a model reads it.** That is when one of them cannot be read or does
  not add up, two are on one page, two of one job and year differ, another kind of form is beside it, or a
  page no form is read from has an amount (its pence in a box of their own too), one of a form's boxes ("In this
  employment") or a picture on it (`pdfimages`), which could be another. HMRC's own page with a P60 or P45
  beside it goes to a model too. A blank page or one of notes changes nothing.

### Payslips read on this machine

A payroll prints the same layout every month, so a payslip PDF in a layout known here is read by
rule from its text (`src/server/ingest/payslips.ts`, engine `payslip`), in full, and goes to no model. A scan, a
layout not known here, or a payslip that does not add up goes to a model as before.

| Layout | How it is told | Read from |
|---|---|---|
| SAP paystub | a boxed table: `PAYMENTS` and `DEDUCTIONS`, then `CUMULATIVES`; `Week/Month No.`; amounts as `1.234,56`, with a trailing minus for a negative | the page laid out (`pdftotext -layout`), cell by cell |
| The classic UK payslip | `EMPLOYER`, `DATE`, `TAX CODE`, `PAY METHOD` and `PERIOD` headings; a `YEAR TO DATE` column; `EMPLOYERS N.I.`; `NET PAY` | its text in drawing order (`pdftotext -raw`): the year-to-date lines come first, then the payment and deduction lines. A line with two amounts is a payment and a deduction; a line with one is a deduction when its words say so (tax, NI, pension, student loan, a scheme or loan…), else a payment |
| Payments and deductions in tables (Sage, BrightPay, Xero and others) | a "Payments" or "Earnings" heading over columns of units, rate and amount, a "Deductions" one beside or under it, `Tax Code` and `Net Pay` | the page laid out, cut where the second table starts. Each number is told by its column's heading ("This Period", "Year to Date"); every other value by its label, beside it or under it. The employer is the one labelled so, else the one company named. A line with fewer numbers than its headings need is not guessed |

- **Everything printed is kept** (`payslips.jsonl`): every payment and deduction line with its sign,
  quantity and rate; the totals; the net pay; what the employer paid on top; the tax code and its
  basis; the NI category letter; the pay date, period and its number; the payroll number, pay
  method and department; the year-to-date column. Your name and National Insurance number are
  never kept: only the letter after the number is.
- **Its tax figures** are what a reader always gave: the total of its payments as gross pay (with the
  tax code), and the tax, NI, pension and student loan lines, each kind added up.
- **Several in one PDF** are each read ("Several forms in one PDF", above).
- **Checked against itself** (`payslipAddsUp`). The lines must add up to the totals printed, and the
  totals to the net pay. One that does not is not believed, whichever layout it is in: a model reads it.
- **Its job** is matched by the payroll number it prints, else its employer's name ("Jobs", below).
  The same payslip read twice is one record (its id is what identifies it), and is left unticked.
- To read another layout: a reader in `payslips.ts`, an invented fixture in
  `tests/fixtures/payslips/` and a test in `tests/payslips.test.ts`. Bump `PAYSLIP_ENGINE_VERSION`
  when a reader changes what it reads.

**Reading one of these another way.** "Read again" reads it by rule again; choosing an engine or a model by
name has that read it instead, as for any document (where it may go is still your approval, Settings →
Models).

### interactive investor's transactions

The platform's "Transactions" page saved as a PDF is read by rule from its laid-out text
(`src/server/ingest/ii-pdf.ts`, engine `ii-pdf`), over any number of pages, for a Trading, ISA or SIPP
account and a Junior ISA. The page with no rows is read by the same heading checks ("An empty list of
transactions", below), and neither goes to a model.

- **It is read whole or not at all.** The heading must be exactly the page's own (title, name and
  address in capitals ending on a postcode, account, when it was viewed, date range, currency), then the
  eleven column headings. Every row must have each cell under its heading, or "n/a" where there is
  nothing. An unknown line, a filter, cells run together or another currency's sign gives nothing, and
  the document goes to a model as before.
- **Every running balance must follow** from the one beside it by the row's debit or credit, to the
  penny, oldest first or newest first; so must an opening or closing line. One that does not gives
  nothing: no half-read page.
- **Every page must be there.** Balances follow on one page of three as well as on all of them, so a page
  number has to be that page's own, and its total the pages the file has ("Page 1 of 3" on a file of one gives nothing). A
  page with no row on it (blank, or with only its number) is taken as having none only when `pdfimages` finds no picture on it.
- **A row's date is the "Date" column**, the day the trade was made, never the day it settled. The
  rest of the trade is kept with the row: `reference`, and in `attributes` the `settlementDate`,
  `symbol`, `sedol`, `quantity` and `price` (in pounds, whether printed in pounds or pence;
  `priceCurrency` when it is not the account's). The cells as printed are its `raw`.
- **Its balance is the cash not invested** (`cash`, with `cashLedger`), never the account's value, which
  is not on the page: no value is recorded from it.
- **A wrapped description** is set by the table from the top of its row or level with its middle, so its
  lines can come before the row's own. Which it is holds for the whole document; when a line could be
  either row's, nothing is read.
- **The account** is the number in the page's text, so it is never in doubt ("Account numbers", below).
  It covers the date range printed, to the day before it was viewed when the range reaches that day,
  which was not over (or to a row's own day, when one is dated then).
- The app has no kind of account for a Junior ISA: the draft names it and asks which account it is.
- A changed layout is a change to `ii-pdf.ts`, with an invented page in `tests/ii-pdf.test.ts`. Bump
  `II_PDF_ENGINE_VERSION` when it changes what it reads.

## Documents and screenshots (read by a model)

PDF statements, P60s, interest certificates, pension statements and screenshots of any banking,
ISA, LISA, SIPP or pension app go to the model Settings → Models gives reading documents
(`src/shared/task-table.ts`, task `read-document`; DECISIONS 2026-10-04):

| Engine | When | How |
|---|---|---|
| `inference` | The default since 2026-10-05: the local model service on this machine (`vision-extract`, Qwen3.6-35B-A3B) | `ingest/inference-read.ts`: the same system prompt, user prompt and JSON Schema as Claude gets, sent to the service's OpenAI-compatible API at `batch` priority. The service takes images only: a PDF is rendered page by page at 150 dpi (`pdftoppm`; at most 40 pages), a screenshot goes as `prepareImage`'s tiles, a spreadsheet as its text. Minutes per document, not seconds. Nothing leaves the machine. Each reading is a session with its transcript, the images left out |
| `claude-cli` | Default when the `claude` CLI is installed and logged in | `claude -p` with `--json-schema`, `--tools Read`, `--restricted` (file tools confined to the scratch directory), `--safe-mode`, `--no-session-persistence`, `--output-format stream-json`, run in a scratch directory containing only the document. Each reading (the first, and the check) is a Claude session with its transcript (ARCHITECTURE.md, "Claude sessions") |
| `claude-api` | When `ANTHROPIC_API_KEY` is set (or chosen) | Messages API with structured outputs (`output_config.format`), streaming, and `fallbacks: "default"` so a refusal is retried on the recommended fallback model |
| `ocr` | Always available offline | tesseract / pdftotext; proposes the headline balance and candidate values, and parses statement-style lines using running balances to infer signs. Low confidence, so review carefully |

The local model reads every document, thinking off, and its reading is checked (below): it reads
the document again, thinking (within the service's 16k-token budget), whenever a figure cannot be
confirmed from the document itself. It follows four rules of its own besides Claude's prompt
(`LOCAL_RULES`: the statement period, foreign amounts, a fund's manager is not the provider, the
document's own date), and its reader's version says so (`extract-15+local-1`). On `extract-15` it
read 99.3% of fields right on 40 documents (5.4 hours, about 8 minutes a document), and every
wrong figure was marked as a disagreement between its two readings (DECISIONS 2026-10-05).

**NS&I's documents are read by Claude** (Sonnet, checked by Opus): the local model read its
Premium Bonds screens poorly. A document dropped onto an NS&I account goes to Claude straight away;
otherwise the local model's reading says whose it is (NS&I by name, or Premium Bonds), and Claude
reads it again; the review page says so. Settings → Models can turn that off. Before 2026-10-05,
Sonnet read and Opus checked every document; both remain a choice in Settings → Models & import.
You can re-read any draft with a different engine or model from the review screen.

### The local model: waiting, Claude, and balance lines

- **It waits rather than fails** while the service cannot take a reading (it is starting, a
  backend crashed, its GPU is lent to another program, its queue is full): the request is retried
  after the wait the service gives, for up to 12 hours (`INFERENCE_WAIT_MINUTES`). The import
  says so (`extraction.waiting`: since when, why, and until when), and a restart picks the
  reading up again.
- **It never sends a document to Claude by itself.** A reading the local model could not take or
  finish fails, and the review page offers "Read with Claude instead" (it stops a reading under
  way); that sends the document to Anthropic, so it is a click each time. A task's
  "When the local model cannot, use Claude" switch (Settings → Models, off by default) makes it
  automatic; the import then says Claude read it, and why.
- **A reading it could not finish is not kept:** output cut off by its token limit, or not in the
  schema (the service checks every output against the schema sent: `provenance.schema_valid`).
- **Balance lines read as rows are left out**, for every engine (`normalise.ts`, `BALANCE_LINE`):
  "Balance brought forward", "Opening balance", "C/F". The prompt says a balance is not a payment
  (rule 5), and the CSV reader drops such lines too, but a reader sometimes lists one, and the
  statement then no longer reconciles: the local model did so in 4 of its 7 statements that did not
  (the service's BENCH, "M2"). Each one left out is a notice on the review page, not a problem: it
  calls for no second reading.
- **Provenance:** the import keeps the service's record of the reading kept
  (`extraction.inference`: request id, alias, model sha256, system fingerprint, seed, thinking,
  whether the output matched the schema, time queued), and of each reading in
  `extraction.verification` (`firstInference`, `secondInference`). The session record keeps the
  whole provenance object. A local reading has no cost.

### Spreadsheets that are not a list of payments

A spreadsheet no layout knows, that is not a holdings export, and that is not a list of payments
goes to the reader like a PDF (`looksLikeLedger`, `src/server/ingest/xlsx.ts`). It is not a list of
payments when no column could hold an amount, or when it has several sheets with tables and its
columns could not be worked out with confidence. A timesheet with a sheet a month is both.

- **What is sent** is the workbook as text (`workbookText`): every sheet with two rows or more,
  row by row, each non-empty cell as `CELL=value`, with how the sheet shows it in brackets
  (`P10=115 [£115.00]`). Dates are `YYYY-MM-DD`; times and lengths of time are `HH:MM`, and do not
  count as a dated day. Nothing else of the file is sent. The CLI reads it as `workbook.txt` in its
  scratch directory; the API gets it as a text document.
- **Claude only.** With no Claude engine (Settings → Models set to offline OCR, or none
  installed) the first table is mapped like a CSV, and the review page says why.
- **Either way round**: the review page can *Map its columns instead*, or *Read it with Claude
  instead* for one mapped like a CSV (`POST /api/imports/:id/reprocess` with `readAs`).
- The import records `engineVersion` as `xlsx-2+extract-14` and the sheets it read in `detail`.

**Timesheets** (`extract-11`). A timesheet is `documentType: "timesheet"`. It gives one `earned_pay`
figure for each period with work or holiday recorded: the period's total pay as the timesheet
totals it, holiday pay included, with the period's days worked, holiday days, rate and role
(`work`), and the employer or entity it names as `payer`. It has no tax year: pay is taxed when it
is paid ([FORMULAS.md §17](FORMULAS.md), "Earned pay").

- **The sheets check the reading** (`src/server/ingest/timesheet.ts`). Each period's amount must be
  a cell, to the penny, on a sheet dated in that period. A sheet with money on two dated days or
  more must have had its period read. What passes needs no second reading; what fails is read
  again by the checking model, and what still fails is listed on the review page.
- **The payroll that pays it** (`paidBy`): the employer as its payslips name it, when the timesheet
  names another (a legal entity, an agency). The draft takes the one an earlier upload of the
  timesheet was linked to, else the one with a payslip whose gross is exactly a run of its
  consecutive months. The review page's *Work and pay earned* card can change it, and so can the
  Pay tab later (`POST /api/earned/link`, all of that timesheet's figures).
- **The same timesheet uploaded again** (it grows a month at a time): a period it gives as already
  stored is a duplicate; one with another amount replaces the stored figure for that period, which
  stays in `figures.jsonl` and no longer counts. The draft says what it replaces, and is held back
  from "Commit all ready".

### Reading everything (`extract-19`)

The reader keeps every value a document prints when **Read everything a document prints** is on
(Settings → Models & import; `settings.extraction.readEverything`). With it off, readings are
`extract-14`, which keeps printed values only for an annual summary's headline totals (and adds
`appProvider` for brandless app screenshots). The gov.uk pages and payslip layouts read on this machine (above) are read in full
either way. Six rules are added to the prompt (`prompt.ts`), each with its part of the schema:

- **20. Payslips in full**, as the local readers keep them (`payslips.jsonl`): every payment and
  deduction line, signed as printed; the totals and net pay; employer costs; the tax code and its
  basis; the NI letter; the pay date, period and its number; the payroll number; and the
  year-to-date column. Its tax figures are given as before: pay, tax, NI, your pension and student
  loan, never the employer's NI or pension, which are kept with the payslip only. A figure for the
  employer's pension that the reader gives anyway is dropped when the payslip's employer costs hold
  it, moved there when they leave it out, and kept when they disagree.
- **21. HMRC's pages as records** (`hmrc.jsonl`), for a screenshot or scan of HMRC's services or
  app. Each fact is one flat record with the fields of its kind; the normaliser keeps those and
  checks it as the gov.uk readers' records are checked.
- **22. Every other labelled value** (`extraction.raw.printed`): plan and policy details,
  charges, transfer and projected values, estimated interest, a P60's NI table, a P45's details.
  Each is `{section?, label, value}` as printed, kept with the import and shown on the review page
  ("Everything else it prints"), though nothing reads it yet.
- **23. An account's terms** (`terms` on each account, kept in `terms.jsonl`): every rate it prints,
  with what it applies to, how it is stated, whether it is variable, when it ends (a promotional
  rate, a boost, a fixed term) and the amount at it; and a card's minimum payment and due date. The
  limit and the AER stay in `creditLimit` and `interestRate`, which every reading gives. A rate is
  taken as the reader gives it, not as an amount (34.940% is not £34.94), and a monthly rate stays
  a month's (`per: "month"`); one that cannot be kept is left out with a warning.
  - A page that gives an account of yours only these, with no balance, is recorded too, after a second
    reading. An offer of another product from the same provider reads the same, so it is held back from
    "Commit all ready" unless it gives the account's own number or you uploaded it to that account.
  - Different terms one page gives an account are each kept; the same page again adds none.
- **24. Schedules** (`extract-15`; `extraction.raw.schedules`): each schedule of payments between
  you and an organisation, or made for you, that is not an account's own movements. These are
  student finance payments pages and entitlement letters, accommodation offers, council tax bills,
  and loans' or plans' payment dates. Each part is its own schedule (a Maintenance Loan and a Tuition
  Fee Loan are two). A schedule records:
  - who pays whom (to you, from you, or to someone else for you);
  - every payment with its date, amount and status as printed (paid, due, expected, awaiting
    confirmation, cancelled);
  - what else it says about itself (course, room).

  Its payments are never transactions (rule 5 stays), a document that gives one is never "nothing to
  record", and a payment is never left only in the remarks or `printed`. A schedule is recorded as an
  agreement ("Schedules", below).
- **25. How much of a list is in view** (`extract-17`; `listShows` on each account): on a
  screenshot of an account's movements, whether the list's newest end is in view (nothing more
  recent above it), whether its oldest end is (the list ends, nothing cut off), and the period it
  is limited to (a selected month tab). The draft proposes the days it covers from it ("Coverage
  beyond the rows", below). A reading that gets it wrong loses only this.
- **Never a personal identifier.** The prompt says to leave out names, addresses, dates of birth,
  NI numbers and full account numbers. The normaliser also takes any NI number out of all three,
  drops a payroll number that is one, and keeps only the NI letter.
- A payslip that adds up confirms its own figures, so it needs no second reading ("Checking every
  figure", below). One that does not add up is read again.
- With it on, documents an older reader read are listed as worth reading again (by version
  number).

### Annual summaries

A bank's or card's year in review gives totals (spent by category, spent, repaid) with no payment listed
and no balance. Its payments are on the account's own statements, so there is nothing in it to record
(`src/server/ingest/annual-summary.ts`; reader rule 18, `extract-13` and, reading everything,
`extract-18`).

- The reader calls it `annual_summary`, says what it sums up in `nothingToRecord`, and keeps its headline
  totals in `printed` and in the account's `statedMoneyOut` and `statedMoneyIn`, with the period. It never makes
  transactions, a balance or tax figures of them.
- **It is always "Nothing new"**, to dismiss in one click, even when it prints the account's rates or limit: its
  statements give those, with the payment due. One that prints no total sums up nothing, so its rates
  are kept. When the reader leaves out what it is, the
  draft says so from its provider, period and totals. One with something to record (a balance, a
  payment, interest) is read like any other document.
- **Its totals are compared with what is recorded** for its account on the same days, in a note: "its
  £2,054.75 out matches the 212 payments out recorded", or what they come to. That never holds it: a
  refund, or a payment posted either side of the year, makes the two differ.
- **It is read once only when its text shows that it is one** (`totalsOnly`, `ingest/pdf-grounding.ts`), as a
  statement called a summary by mistake would be put aside with its payments. Every page has text, and it calls
  itself a review or summary of a year or of spending. Every amount on it has its label beside it, and that label
  is made only of the words of a headline total ("Total spent in 2025") or of a category of spending
  ("Eating out"), with one at least of the first and two of the second; or it is one largest payment. What
  it may have is listed, not what it may not: any other label (a shop's name, "Cash ISA", "Left to repay"), an
  amount with none, a signed one, or one under a day, "Today" or "Yesterday" has it read again, as does a
  scan. A new word for a category is a line in `CATEGORY_WORDS`.

### Figures and the document's own text

A PDF a bank makes has its words as text, so what a model reads from it is printed there. Each amount
and day read is looked up in it (`src/server/ingest/pdf-grounding.ts`): every row's amount, balance after
it and date; each account's opening and closing balance, its cash, its contribution figures and the balance's date; each tax
figure.

- **As it is printed**: with or without a currency sign, commas or spaces for thousands, "1.234,56", a
  minus before or after or of any kind, parentheses, CR or DR, pence left off a whole number or in a
  box of their own; days in any order, by name or number, with the year or without, or under their
  month's heading. A day printed with no year is not of one the document rules out: "03 Sep" on a statement
  for September 2026 is not 3 September 2025. The sign is not compared: a statement seldom prints it.
- **What is not there is in doubt, and never changed.** A row says so (`uncertain`), an account's
  section lists it (`notInText`, with a check on the review page), a tax figure is marked
  (`notInText`). The document is then read again by the checking model, and what neither reading
  finds there holds the import for you.
- **Only where it can be.** Nothing is doubted when a page is a picture or nearly blank (under 40
  characters), when the pages have under 80 characters each on average, when no amount is written on
  them, or when the PDF has form fields (what was typed into them may not be in its text). Nor is a
  nought (often a dash, or nothing), a timesheet's pay (which may be added up), or a payslip read in full (its
  own arithmetic checks it).
- **Where each is printed** is kept as `sourcePage` on rows, sections and tax figures, for a document read by rule
  too, so the page can be shown beside it. Of several places with one amount, it is the one whose line
  has the day, the balance or the words, and two rows of one amount take a place each. A tax figure's is on a
  page that names who paid it, when several forms print the same amount.
- **It saves a second reading** for rows with no balance or total to check them, when the text prints
  every row in full on a line of its own (day, words, and the amount) and:
  - **the sign is set against that amount**: "-" or "+" touching it or its currency sign ("-£12.34",
    "£-12.34"), or CR or DR on its own after it. A dash with a space after it ("PAYROLL - £1,250.00"), a "+" on the
    end of a name ("DISNEY+ £7.99") and an initial ("£650.00 C SMITH") are not. An amount with none does not say
    which way money went, whatever the others print. On a debt (a card's bill prints a refund as "-£20.00") or an
    account not known yet, "-" and "+" do not either: only CR and DR do. Nor does any sign on a page with
    a column for money out and one for money in, where a reversal is signed against its column;
  - **its day is certain**: the one day on its line, of the year printed with it, or of the only year it can be
    of by the days the document prints with theirs (within 45 days of them);
  - **every amount printed is one of those rows'**, or the balance after it. Another, with a day beside it or
    not (a day printed once for its rows, a description over two lines, a total), could be a row the
    reader left out; so could a line that begins with a day and says more, a signed number with no pence ("-3"),
    or a number in a column of its own at the end of a line.

  The import's record says so (`verification.textLayer`, with how many figures were looked up). A
  balance on its own, and tax and contribution figures, are read twice as before: that a figure is
  printed does not say it is the right one.

An import already waiting is looked up when the app starts, unless you have changed its draft.

### A PDF's pages

The review page can show a PDF's pages as pictures beside what was read
(`src/server/ingest/pdf-pages.ts`, with Poppler's `pdfinfo`, `pdftoppm` and `pdftotext`). All three are
reads, by the import's id, open to any token that can read; none writes to `data/`.

| Route | Gives |
|---|---|
| `GET /api/imports/:id/pages` | `{ pageCount, pages: [{ width, height }] }`, each page's size in points, upright as it is shown |
| `GET /api/imports/:id/pages/:page` | the page (from 1) as a PNG at 150 dots an inch, at most 4,000 pixels long |
| `GET /api/imports/:id/pages/:page/lines` | `{ page, lines: [{ x, y, w, h, text }] }`: each line of words and its place, as fractions (0 to 1) of the page's width and height from its top left. `?q=` keeps the lines with it in, spaces, commas and currency signs aside: an amount finds its row |

A page that is not a whole number is refused (400); one the PDF does not have, a document that is not a
PDF, or one whose file is gone (committed or discarded while its pages were drawn, too) is a 404; a PDF locked with a password or damaged is a 422. Pictures are
drawn two at a time and kept in the work area (`pages/<import>/`) while the import waits; they go
when it is committed, dismissed or discarded, and when the app starts. A committed import's pages are drawn
from its archived document each time, and not kept. As with every answer under `/api`, no browser
keeps them.

### Checking every figure

`src/server/ingest/verify.ts`, after each Claude reading:

1. **The document's own arithmetic** confirms what it can, through the review checks
   ([FORMULAS.md §13](FORMULAS.md)):
   - rows and balances, when opening + rows = closing, running balances follow, or printed
     totals match;
   - holdings, when they (with cash) add up to the value;
   - a payslip read in full (below, "Reading everything"), when its lines add up to its totals,
     its totals to its net pay, and the tax figures read are what its lines say.
2. **A reading every check confirms is kept.** Typically a bank or card statement with balances.
3. **Otherwise the checking model reads the document again** (Settings → Models, `check-reading`: the
   the local model thinking by default; Opus for a document Claude read). That is when a check failed (balances that don't
   add up, wrong card signs, dates outside the period, rows the reader was unsure of, dropped
   rows, an account number, amount or date the PDF's own text does not print), or when some figures have nothing to be checked against:
   - a feed screenshot with no balances (or a PDF's rows with none, unless its text prints each in full, signed, and nothing more, above);
   - a balance on its own;
   - contribution and allowance figures;
   - tax figures;
   - a timesheet's earned pay that its sheets do not confirm (above);
   - a reading that finds nothing to record (a second reader has to find nothing too, or the two
     disagree and you are asked), but for an annual summary whose text shows totals and nothing else.
4. **The two readings are compared figure by figure:**
   - each account's balances and dates, and its number when both give one;
   - every row's date, amount, pending flag and running balance;
   - each holding's value and units;
   - each tax figure, paired by its period first (two months of equal pay are two figures).

   Wording may differ; figures may not.
5. **The second reading is kept** unless the arithmetic finds more wrong with it. When both
   readings by the local model still fail a check and checking may fall back to Claude (off by
   default), Claude reads it a third time and stands in for the second reading when it finds no
   more wrong than the better local one (`verification.byClaude`). Rows
   the readings disagree on are marked on the review page, the disagreements are listed, and the
   import is held back from "Commit all ready".

The import record keeps how it was checked (`extraction.verification`) and the reading that was
not kept (`extraction.alternative`).

Measured on the evaluation set (`extract-5`, 28 documents; `extract-6` adds three investment-app
LISA screens: an overview, an activity list and a fund's own page; the `extract-9` runs add five
savings-app screens uploaded together, and score "nothing new" on every document):

| Configuration | Field accuracy | Cost | Time |
|---|---|---|---|
| `extract-9`: Sonnet, checked by Opus, 36 documents with five savings-app screens uploaded together | 100% | $2.90 | 4.1 min |
| `extract-8` on the same 36 (before): balance dated at the latest row, a new account for the scrolled tab, "prizes paid out to another account", nothing recognised as adding nothing new | 99.8% | $2.72 | 4.4 min |
| `extract-6`: Sonnet, checked by Opus (the default), 31 documents | 100% | $2.52 | 4.1 min |
| Sonnet, checked by Opus (the default) | 100% | $2.05 | 3.3 min |
| Sonnet alone | 100% | $1.04 | 2.0 min |
| Opus alone | 100% | $1.86 | 2.6 min |

With checking, 8 of the 24 documents Claude read were confirmed by their own figures and 16 were
read twice. The set is heavy on screenshots and pension documents, which have nothing to check
against. Months of bank and card statements are mostly confirmed, at Sonnet's cost.

What the prompt asks for (`src/server/ingest/prompt.ts`, versioned as `PROMPT_VERSION` and recorded
on every import):

- **Signs** from your point of view. Debit/credit columns and DR/CR markers are converted, and each
  sign is checked against the running balance.
- **UK dates**, day first. A missing year is resolved from the statement period.
- **Every row, in order**, with balance lines moved into the opening/closing balances.
- **Account type** clues for LISA, S&S ISA, cash ISA, SIPP, workplace pension, GIA and Premium
  Bonds.
- **Investment detail** where shown: total paid in, growth, LISA bonus, allowance used this tax
  year, uninvested cash, and each holding with ISIN, units, price, value, amount invested and
  growth.
- **Investment apps' partial screens** (`extract-6`):
  - An activity list's Balance column is the cash (`runningBalanceOf: "cash"`): it goes in
    `cashBalance`, and the account's value is left out unless the screen prints a total.
  - One fund's own page is `holding_detail_screenshot`: the holding only, never an account worth
    that fund. A nickname the app gives the fund is not the account's name.
  - The account's name is taken from the screen (a heading, a selector), or from rows only one
    kind of account has (a Lifetime ISA bonus), never from the look of the app. The provider can
    come from a row alone (a platform's own charge).
- **Last 4 digits only.** A full account or card number is never output. A number ending in
  letters has no last four digits.
- **Statement dates.** A statement's balance is dated at the end of its period, never at its
  "statement date" (the day it was produced); the draft corrects a balance dated after the period
  when no rows run past it (`extract-7`). A period read with no rows and no opening balance is
  dropped from the draft, with a note: the page only gives a balance, and the period would count
  its days as covered (FORMULAS.md §3). A page whose own text shows an empty list is different ("An
  empty list of transactions").
- **Tax figures** from P60s, payslips, P11Ds, interest certificates, pension and dividend
  statements. A payslip gives the figures for its own pay period, never its year-to-date column
  (`extract-6`); a P60 gives the year's. A payslip's or P60's tax code goes on its gross pay
  (`taxCode`, `extract-11`). Two payslips of equal pay are two figures: a figure is a
  duplicate only for the same payer (or job), amount, tax year and period, from the same kind of
  document. A P60 and HMRC's page that agree are two sources, both kept. For the tax band and Self
  Assessment, an employer's P60 replaces its payslips rather than adding to them.
- **Timesheets** (`extract-11`): earned pay for each period with work in it, holiday balances
  left out, and no tax year (above).
- **Overlapping tiles.** Long scrolling screenshots are cut into overlapping tiles, and rows in the
  overlaps are reported once. A reader can still give one twice, so on a screenshot read in parts a run
  of rows with the same run straight after it (day, amount, words, and time when shown;
  `overlappingRows`, `ingest/dedup.ts`) is looked at. With the same balance after each, and balances
  around them that show each payment moving it once, it is one row read
  twice, left out the second time with a note naming it. With different balances, it is two payments. With
  no balances, or ones that do not show that (some lists print the day's closing balance on each of its rows, so two
  coffees in a day have the same one), it is marked for you to check, and nothing is left out.
- **Only this account's movements** (`extract-9`). Apps have lists with dates and amounts that are
  not the account's movements: a history of prizes, interest, dividends or bonuses, bond or
  certificate numbers, scheduled payments, payees. Such a list usually repeats what the account's
  own transactions show, or concerns money that went elsewhere, and it seldom says which. None of
  its rows are transactions or holdings, and no missing day is filled in.
- **A confirmation of one payment is that payment** (`extract-10`). A "payment sent" screen or a
  deposit letter gives the one payment it confirms, dated as shown ("Today" from the capture
  date), described by its payee and reference. A payment set up for a later day is scheduled, and
  gives nothing.
- **Notes say only what the document shows**: never where money went or what became of it unless
  the document says so in words. (`extract-8` taught the opposite by example, "Premium Bond prizes
  paid to your bank", and readers repeated it of a prize history that said no such thing.)
- **Holdings are investments with a price**: funds, shares, ETFs, trusts, bonds and gilts. Ranges
  of Premium Bond numbers and savings certificate issues are the make-up of a balance, not
  holdings. A balance shown above such a tab (a bond record, certificates, details) is an overview:
  the balance, and nothing from the list.
- **Nothing to record** (`nothingToRecord`): when the reader understood the document but it shows
  nothing to record, it says what it shows, in a sentence (see "Nothing new" below).
- **What it was unsure of** (`extract-4`):
  - each row it could not read with certainty carries a short note (`uncertain`), shown on the
    review page;
  - rows dated "Today" or "Yesterday" with no capture date are dated from the upload day and
    flagged.
- **The statement's own totals** of money in and money out, when printed (`statedMoneyIn`,
  `statedMoneyOut`). The review checks compare the rows with them.

Screenshot dates come from the first available of:

1. a date visible in the image;
2. EXIF/XMP metadata;
3. the file name: Android, macOS, iOS and GNOME patterns, day-first digits (`05072026`), and dates
   with the month's name (`5th_June_2024`, `17th Apr 2026`, `2025Sept18th`);
4. the file's modified time (`npm run import` keeps it when copying into the inbox);
5. the upload date (flagged for you to fix).

The time it was taken is kept too when the source gives one (metadata, a name like `Screenshot
2026-09-24 at 19.42.10`, the file's modified time), with the image's size in pixels and the device
its metadata names. They say which screenshots were taken together (below).

### When a balance applies

The balance on a document is dated by the first of:

1. a date printed beside it ("as at", "valued on");
2. the end of the statement's period (a balance dated after the period, with no rows past it, is
   moved back to the period's end);
3. **on an app screen, when it was taken** (the screenshot dates above, without the upload day). An
   app shows its figures as they are when you look: a holding seen on 29 September is not the
   holding on 2 September, the day of the last prize it lists. An app screen is a screenshot the
   reader recognised as one (`…_screenshot`), or an image it could not classify; a photo or
   screenshot of a statement is a statement;
4. on a statement, the day of its latest row, then the date printed on it;
5. the upload day, flagged: nothing says when it applies. On an app screen with rows, a note gives
   the earliest day it can be (its latest row).

A settled row dated after the balance it is shown with cannot be right: on a screenshot, it is later
than the moment the screen was captured. The capture date stands (the phone's clock is the better
witness), the row is marked for you to check (the *balance date* review check), and the document is
read again.

### Coverage beyond the rows

A document that prints no period covers from its first row to its last (docs/FORMULAS.md §3). Many
show more than that, and the draft proposes the days they cover (`coverageBeyondRows`; the section's
`coversFrom` and `coversTo`, with why in `coversWhy`). The review page shows the reason above the two
dates ("Proposed: …"), and keeps it when you change them.

- **An export whose file name gives its range** ("Statement for 14 March 2026 to 13 May
  2026.csv"): that range. It runs to the day before the file was made (the file's date, else the
  upload day) when it reaches that day, which was not over.
- **A screenshot whose list shows its newest end** (rule 25), when the image's metadata or its
  file name says when it was taken (not the file's saved day, which a copy moves, nor the upload
  day): to the day before it was taken, since nothing moved after its latest row until then. A list
  limited to an earlier period (last month's tab) covers to that period's end.
- **A list limited to a period whose oldest end is in view** (a month's tab, scrolled to its end):
  from that period's first day.
- Never narrower than its rows, and nothing at all when a row falls outside what it would cover (the
  name or the tab is not the range), or the document prints its period. A statement split between
  two linked accounts covers each part's own rows. The reason says only what was widened.
- An investment account's list shows the two dates on the review page only when the draft proposed
  them.

### An empty list of transactions

A transactions page with nothing on it says nothing happened on its days, but a model's "no rows"
does not: it can be a list the model missed, or a page that never had one. So the page's own text
decides, read on this machine (`readEmptyList`, `src/server/ingest/empty-list.ts`), and the draft
proposes its days (`emptyListSection`, `draft.ts`). One layout is known: interactive investor's
"Transactions" page saved as a PDF (not a picture of it).

- **Every line has its place**: the title, the name and address in capitals ending on a postcode,
  then the account's number and name (Trading, ISA or SIPP), when it was viewed, the date range, the
  currency and the column headings, which end the one page. A row, "Loading…", a filter or another
  page makes it not an empty list. Address lines are free text, so they are limited (two to six
  lines before the postcode, in capitals, with none of the words a page's controls or list would
  have): other words in capitals there would be taken for an address. So it is never "ready to
  commit": its days are committed only from its review page, beside the PDF (`ImportService.commit`).
- **It is read on this machine** (`ii-pdf`, above), with no model, when the page is known to have no picture
  on it (`pdfimages`): its rows could be drawn as one, which its text does not show. With a picture, or no
  way to tell, a model reads it. One a model read is checked as before:
- **Every reading kept agrees** (`readsNothing`): no rows, holdings, amounts, tax figures, HMRC
  records, payslips or schedules, at most one account, no other provider, and nothing it says is
  printed that the page's text does not print. The same check is made as it is read, drafted again, and committed.
- **The account** is the one with the number, kind and currency the page's text gives (not the number
  the model read), at the provider whose layout it is. One recorded with no provider must be named for it
  ("ii Example", not "Example ISA II"). Never a new account, a choice between two, or another than the one the page was
  uploaded to. The page lists one currency, so it says nothing of an account in another.
- **The days** run from the start of the range to its end, or to the day before it was viewed when
  it reaches that day, which was not over. They are proposed as `coversFrom` and `coversTo`, which
  you can narrow, never widen; with either empty, no days are recorded. Committing records them and nothing else:
  the import list and the review page give the days when an import has nothing else to save, and a
  committed import's page gives them too (`coveredSpans`; not a statement's that could run on from
  the one before it).
- **Payments recorded on those days** say the list is wrong (saved before it had loaded): the days
  are not proposed, and a note says why.
- **What is committed is made again from the page** (`emptyListDraft`, `draft.ts`): the draft can
  only narrow or clear the dates, or leave it out, and nothing else on it is recorded, kept when you
  save it, or counted for "nothing new". Another
  account, wider dates, or payments recorded on its days since are refused, saying why (with either date
  empty, only another account is, as no days are recorded). The payments
  are looked at again as its record is saved, before its PDF is archived, with no other write in
  between (`Store.saveImport`). An import that fails the check makes no other one "nothing new".
- The page confirms its own reading, so it is not read a second time for that (a warning, or a reader
  that was not confident, still asks for one). Anything short of all this
  covers no days, as before.

An import already waiting is drafted this way when the app starts, with no model, unless you have
changed its draft. One filed as "nothing new" can be opened again. Once its days are covered, the
same page adds nothing new.

### Account numbers

A model can misread one digit of an account's number on a document whose balances all add up. A
different number counts heavily against an account, and its recorded rows then count for nothing, so
the import would set up a second account. So each PDF's last four digits are looked for in its own
text, read on this machine (`withPrintedNumbers`, `src/server/ingest/account-number.ts`), before
anything uses them:

- **Found** at the end of a number, with a space or two or a dash (of any kind) between its digits,
  or with the rest of it hidden ("••••8321"): used as before. Dates, tax years, sort codes and
  amounts do not count, nor a number a letter, or a dash and more digits, follows. Other numbers on
  the page can still match by chance: the check can miss a misread number.
- **Not found**: it may be misread, or right but in a picture or written in by hand, so it is not
  corrected. It is left out of matching, linked accounts and tax figures, and no account learns it
  (`numberNotPrinted` keeps it for you to see).
- **The rest is matched without it**, and that account is chosen only when it is also the one the PDF
  was uploaded to, the one with the number read, or one whose own number is printed *and* that has
  the document's rows (`rowsRecorded`): a number alone can be a nominated account's. Otherwise you
  choose, and no new account is proposed. An account not chosen this way says nothing of the
  accounts beside it, but the provider its section names still can.
- **A number in doubt holds the whole import** (`numbersInDoubt` on the draft) when there is an
  account section or tax figure to record. This includes numbers from a discarded reading, which
  `extraction.verification` keeps across restarts. "Ready to commit", quick commits,
  "nothing new" and reading again all look only at this. It is never ready or "nothing new", makes
  no other import "nothing new", and is committed only from its review page. Unticking what is in
  doubt does not change that.
- **Which part a number is of is not worked out from its place**, as readings can find different
  accounts, and one can be split. When another reading gave a number in doubt that the one kept did
  not, every account with no number (and every tax figure of its kind with none) is in doubt. One
  with a printed number is not, but the import is still held.
- **The "Account number" check** warns on each account in doubt, and the document is read a second
  time (when checking is on). Two readings that give one account different numbers, or put one tax
  figure on different accounts, disagree. A tax figure's number does not ask for a second reading by
  itself.
- **Read again after it was committed**: what was read is compared as usual when the import went to
  one account. When it went to more than one, nothing is offered, as the number may be what said
  which rows were whose.
- A document with nothing to record is not held: no account's rows rest on its number. Nor is an
  empty list, whose account its page's text gives ("An empty list of transactions").
- **With no text to check** (a picture, a scan, or no `pdftotext`), numbers are used as before,
  except one a reading set aside gave that was found to be in doubt.

An import already waiting is checked when the app starts, with no model. If you have changed its
draft, what is in doubt is marked as drafting it now would mark it, and taken off a new account it
would set up: your account and changes stay (`markNotPrinted`). A tax figure's account goes, as it
was matched by the number and you are not shown it. A review page opened before this sends a draft
you have not seen marked, so its commit is refused once: the marked draft is kept with your changes,
the page shows it, and committing that is your answer. Nothing committed changes.

## From extraction to draft

`src/server/ingest/draft.ts` does the following:

- **Account matching** scores on last 4 digits (a mismatch takes 100 points off, and recorded rows
  then count for nothing), provider, type and name words. Digits a PDF's own text does not print are not used ("Account numbers", below).
  - A document that states its currency never goes to an account in another, whatever else matches, and
    is refused if you choose one: nothing is recorded. One that states none (a plain CSV, a QIF, an OFX
    file with no `<CURDEF>`, a page read offline with no £, $ or € on its amounts) is in the currency of the account it
    goes to, and GBP for a new one unless you say otherwise.
  - An account you pinned the upload to always wins, but for that.
  - Being your only open account of the detected type adds a little: apps rarely show their own
    name on screen. It is never enough on its own, and a closed account never has it.
  - A product the document names that shares no word with the account's name, aliases or kind
    ("Easy Access Issue 4" against a "2 Year Fixed Rate") counts against the account: provider
    and kind alone are then not enough, and a new account is proposed.
  - Premium Bonds are the exception. A person can hold only one, so a Premium Bonds screen is your
    Premium Bonds unless it shows another number, provider or name. Only NS&I issues them, so a new
    Premium Bonds account gets NS&I as its provider.
  - A screen that shows only what kind of account it is (a scrolled list of a LISA's rows, or a
    generic heading like "Credit card" or "Current account" that adds nothing beyond the account
    kind) is one of your accounts of that kind, never a new one (`onlyKind`). The section waits for
    you to choose, and offers your only account of that kind in one click.
  - **App interface recognition (`appProvider`, `extract-14` / `extract-19`).** When a screenshot
    prints no provider in text, the reader may report a known UK provider recognised unmistakably
    from the app's own interface chrome in `appProvider`, kept separate from printed
    `institutionName`. It is disambiguation-only: it boosts an existing open account of that kind at
    that provider, never overrides printed text or an account number, never breaks a tie between two
    open accounts of that kind there, and never creates a new account.
  - A screen naming only the provider (a scrolled app screen) matches your only open account
    there.
  - **A provider taken from the accounts beside it.** One bank's list of its accounts ("Banking
    & savings") seldom prints the bank's name. An account on it that shows no provider of its own
    (none named, none in its name as in "MONZO FLEX", and not a kind only one provider issues),
    says something of itself (a name, number or kind) and has no confident match of its own is
    matched, and if new proposed, as if the screen had named the provider of the other accounts on
    it: those you already have there, and those that show one.
    - Only accounts with something to record count; one the document only mentions does not.
    - Only when they all say the same provider. A screen with accounts at two providers says
      nothing, nor does one with an account of yours whose provider is not recorded.
    - It is never matched to an account another section on the screen already is.
    - A screen that shows only the kind of account offers only your accounts of that kind there.
    - What the screen showed is kept as it showed it, and a note says where the provider came from.
  - A fund's own page matches the account whose latest holdings include that fund.
  - A whole holdings list (an export or a statement) that is all one account holds matches that
    account more strongly than one holding those funds among others: your ISA and your SIPP can
    hold the same fund.
  - **What your accounts have recorded already** (`recordedEvidence`). A bank's export seldom names
    the account, only the bank; its rows do. A row on the same day, for the same amount and with
    the same balance after, as a row an account has is as good as the account's number. Most of
    its rows (at least 2, and at least half) on the same days for the same amounts count for a bit
    less. Opening on the balance an account had last, within a cycle (40 days) before its first
    day, counts too (not £0).
    - Rows go to the one account with most of them; two accounts with as many is no evidence.
    - An opening balance counts only when one account had it, as any balance of that account's
      latest day before (which of a day's balances ends it is not known from the order kept).
    - A different number on the document still rules an account out: none of this counts for it.
  - Two accounts that match equally well (both hold the one fund a page shows) are a question, not
    a match: the section names both and waits for you to choose.
  - A screen with no confident match of its own can take its account from a **screenshot taken
    with it** (below).
  - With nothing on the screen to say which account it is, no new account is proposed: the
    section waits for you to choose. Uploading from an account's page or its capture-list row
    pins the account.
  - **Uploaded to an account that fits but for its number.** Where another number would have set up a new
    account, and the provider, kind, currency and name all fit the one you uploaded to, it is that account
    with a new card or number, or a second one, and nothing says which. The section waits for you to
    choose, with that account offered in one click. Once it has the new number for good, change it on its
    page. A document with tax figures still proposes a new account.
  - **Uploaded to the wrong account** (`provenElsewhere`). The account a document goes to stays, but
    when a payment with the same balance after it, or the balance it opens on, is recorded in another
    account, and this one has less of it, the review page names that account and why, offers it in
    one click, and "Commit all ready" leaves the import for you.
    - Balances of whole pounds do not count: accounts share those, as when each is emptied to £0.
    - Equal payments alone do not count: two accounts can be paid the same on the same days. So a
      file with no balances gets no warning.
    - Never an account the document rules out (`fitsAccount`), nor when it prints the number of the
      account it goes to, or one of the two carries on from the other.
    - It is worked out as the import is shown, and never stored: what is recorded changes while it waits.
  - Closed accounts still take their old statements, with a small penalty so an open account wins
    a tie; the review page lists them separately.
  - Below the threshold a new account is proposed.
  - When a commit creates an account, the drafts still waiting that you have not edited are
    matched again, so a letter uploaded with a new account's first statement goes to that account
    rather than an older one, or a second new one.
  - An existing account set up without its number learns the last digits its first statement
    shows, so later statements match it by themselves. An account that has its number keeps it.
- **Screenshots taken together, upload sessions, and batch-pooled rows.** Scrolled app screens
  rarely name their account; the one at the top of the account, or a statement uploaded beside them,
  usually does.
  - **Phone batch:** two screenshots were taken together when they were uploaded within 2 minutes of
    each other, taken within 10 minutes (their capture times), and have the same width in pixels
    (and the same device, when both name one). A screenshot *shows* an account when it is of one
    account, matched by what is on it (or by you), not by this rule; nearest before and after must
    agree.
  - **Upload session:** a brandless generic screenshot (`onlyKind`) with no phone-batch match checks
    statements and exports uploaded within 3 minutes of it (pending or committed). When every such
    document of the same account kind and currency agrees on one single open account and its dates
    overlap or sit within 40 days of the screenshot's, the screenshot takes that account.
  - **Batch-pooled recorded rows:** when screenshots taken together on one phone still have no match
    individually, their settled rows are pooled and matched against recorded transactions
    (`matchBatchRows`), matching a single open account when at least 2 rows (or a running balance)
    agree.
  - When a screenshot or statement of the session is read, discarded or given its account by you,
    waiting unedited screenshots are drafted again from their readings (nothing is read twice).
  - Committing an import that adds transactions, balances, holdings or terms also refreshes unedited
    waiting drafts targeting those accounts so overlapping rows immediately show their updated
    duplicate status, and the review page flags rows that also appear on another waiting import in
    the same account or batch (`overlaps`).
  - Committing a Gift Aid donation refreshes unedited waiting drafts that have one for the same day
    or for no known day, so a copy of the receipt is unticked and the gift counts once ([FORMULAS.md](FORMULAS.md) §11).
- **Accounts with nothing to import** (the account an interest certificate names, say) are left
  out of the draft.
- **Foreign amounts** take the sign of the sterling amount; documents often print them unsigned.
- **Merchant addresses** are tidied into one line, `place` (`src/shared/places.ts`), by fixed rules.
  Card exports print them in capitals, with lines wrapped mid-name, towns like `"NEWBURY, ENGLAND"`,
  a phone number on a line of its own, and postcodes without their space.
  - The rules join the lines, put back wrapped names, set the case (keeping "PO Box", "7th" and
    "20B"), space full UK postcodes, and leave out the UK itself.
  - The merchant fields stay exactly as printed.
  - The app works every `place` out again when it starts, so better rules reach history without
    re-importing. No model is involved.
  - A local model could tidy harder cases, but it would be a new engine under the privacy rules.
    It is not built.
- **Categorisation** follows `src/shared/categorise.ts`:
  1. your rules; then cash and cheques paid in to a current or savings account, which nothing else
     categorises, as nothing on them says whose money it was: that is yours to say
     ([FORMULAS.md §10](FORMULAS.md), "Cash and cheques paid in");
  2. transfers to your own accounts (by alias, or by provider name outside investment accounts),
     and money to or from you by name after "to" or "from" (your profile's name, or your surname
     and initials, "FROM TAYLOR SR"). The row's date counts: a closed account is named only while
     it was open (and up to `CLOSED_POSTING_DAYS` = 7 after, `aliveOn`), and of two accounts a
     number or an alias names (a fixed rate and the easy access it became, under one number), the
     one open that day (`openOnTheDay`). A bank's name alone never chooses between your open
     accounts there: "To Sam Taylor - Chase" may name the bank only as a reference. When a payment
     names another party and carries a reference ("… TO ACME LTD REFERENCE … Bank Ref"), the
     sending account's own bank name inside that reference is ignored unless the party is you:
     trailing reference boilerplate is not another of your accounts at that bank. Never cash from a machine: "Cash withdrawal, Santander, Faro" names the bank that runs the
     machine, not your account there. A row is cash by its words or by the bank's type for it (an
     app lists a withdrawal under the machine's bank, typed "Cash withdrawal"), and a row only its
     type calls cash is categorised as cash;
  3. wrapper flows (contribution, employer contribution, tax relief, LISA bonus, fees, trades,
     withdrawals), read from the provider's type for the row first ("Contribution", "Switch In"),
     then from its description: a fund's name ("Fixed Interest Fund") can hold the words of another
     flow. A row that says you paid it in ("Contribution", "Subscription", "Direct debit", "Lump sum",
     "Payment to ISA", in its type or its description) is money you paid in, whatever else it names
     ("Contribution to Fixed Interest on 5 May", "Transfer of ISA subscription from Example Bank"),
     unless that is what interest was paid on ("Interest on your contributions") or what is in an ISA
     moved ("ISA transfer in - previous years' subscriptions"). A bank's general type ("Deposit",
     "Withdrawal", "Bank transfer") says only which way the money went, so plain words in the
     description win over it:
     - interest or a dividend the account paid ("Interest paid on deposit", "Monthly interest",
       "Fund distribution") uses no allowance;
     - an ISA moved from another provider ("ISA transfer in", "Transfer of ISA from Example Bank") is
       a transfer, which uses none either, and not a payment from your current account at that bank;
     - one moved away ("ISA transfer out") is a transfer, not a withdrawal, so it gives a flexible ISA
       nothing back, unless it went to your current or nominated account;
     - the provider's charge for moving one ("ISA transfer out fee") is a fee.

     A row with a settlement date is a trade, whatever the fund is called
     (interactive investor: "12 VANGUARD FTSE GLOB Del 105.20 S Date 03/02/25"), and "Div 250 …" is
     a dividend; both take the investment's name as the payee. "Reg Contribution (E)" is an
     employer's regular payment into a pension;
  4. a payment one of your agreements schedules (`agreements.json`: to its counterparty, near a
     due date, for about what was due) takes the agreement's category ([FORMULAS.md §10](FORMULAS.md),
     "Agreements"). A university is paid rent as well as fees, so its name alone says nothing;
  5. money into a credit card that the card's statement calls a payment ("Payment", "Direct
     debit") is paying it off;
  6. money in from an investment platform the list knows (Trading 212, eToro, MoonPay…) is taken
     out of your investments, outside the platform's own accounts;
  7. the built-in UK merchant list (`src/shared/merchants.ts`, about 220 patterns). A brand it knows
     wins; a general word it matches ("COUNCIL", "TICKET") does not overrule Claude's category for
     the row;
  8. money in that carries one of your payroll numbers at your jobs (`employments.json`; 5
     characters or more, not inside a longer number) is salary. So is money in under the name the
     bank gives a job's pay, learnt from payments paired with its payslips, when it is about that
     pay (half the least to twice the most) and from a year before the first such payment to three
     months after the last ([FORMULAS.md §10](FORMULAS.md), "Pay by name"). A job at a company you
     hold shares in is left out: it pays you dividends and transfers under its name too;
  9. the bank's own category, including American Express's "Group-Subgroup" categories;
  10. Claude's suggestion;
  11. money back onto a card from a payee it paid in the 120 days before is that purchase's refund,
      in its category.
  - Each step reads the row's description, then what other documents that showed the same payment
    said of it (`seenIn`) and its reference: an app screenshot's "Bank Giro Credit" is categorised
    by the statement that printed "BANK GIRO CREDIT REF SLC DISBURSEMENTS".
  - **Payees** come from the ways banks word a payment ([FORMULAS.md §10](FORMULAS.md), "Payees"):
    Santander's "…VIA FASTER PAYMENT TO *name* REFERENCE…", "FASTER PAYMENTS RECEIPT REF.… FROM
    *name*", "BANK GIRO CREDIT REF *payer*, …" and "DIRECT DEBIT PAYMENT TO *payee* REF…", Apple
    Pay's "(VIA APPLE PAY)", and Chase's "*merchant* Purchase | EUR 24.50 | FX rate …".
  - When an agreement is added, the payments already recorded that it schedules take its category,
    except one you, a rule of yours or a transfer link categorised.
  - When a job learns a payroll number (a document gave it, or you added it), money in already
    recorded with that number and no category becomes salary (`salaryByPayroll`). A category set by
    anyone stays.
  - When the app starts, rows in investment and pension accounts that nothing categorised get the
    category the built-in wording now gives them, and its payee unless you set one
    (`categoriseInvestmentRows`). Nothing else changes: a category set by anyone stays, and so does
    a row you left uncategorised.
  - **Preview re-applying to history** (Settings → Rules) works everything out again for rows you
    did not categorise. It shows first what would change, grouped by from and to category and what
    gives it, then by payee with every payment, and the payments that would only gain a tag
    (`POST /enrich/preview`), and changes nothing until you apply it. A payee from elsewhere (the reader's) is kept when all it would get instead is a
    name cut from the description; one cut by an earlier version of the tidying, or left in the
    bank's words, is replaced (`nextPayee`).
    - Before applying, any payment, or all of a payee's, can be left as it is this time, or given a
      category of yours. "Always" makes a rule for the payee, in that category.
    - Applying (`POST /enrich`, `reapply`) writes your categories first, as yours, then your rules,
      then works out the rest, but for the payments you left as they are. Re-applying never changes
      a category of yours again, and two or more of yours for a payee suggest a rule (To
      categorise). One you left is offered again next time.
  - **A rule you make** applies at once to the payments it matches, and nothing else (`applyRule`):
    whatever else re-applying would change waits for its preview.
  - **To categorise** (Spending → To categorise, `GET /api/categorise/queue`) lists what's left
    for you ([FORMULAS.md §10](FORMULAS.md), "People", "Cash and cheques paid in", "Rules from your
    decisions", "Guesses to check"):
    - payments with people, by person however their payments write the name, each with what it
      looks like and why. Each is yours to confirm: a gift, your share of something paid back, your
      own money, or any category. Confirming saves the person (`people.json`) with every name their
      payments carry and, if you say, how money with them usually goes;
    - cash and cheques paid in, first among them, each yours to confirm the same way (no one is
      saved);
    - rules your decisions point to, each with the payments it would categorise, or, when you
      decided every payment from a payee still paid, for the next ones;
    - the uncategorised rest by payee, with "always" making a rule for the payee;
    - the categories the app guessed, from the bank's category or the reader's suggestion, by payee
      and category, to confirm or change, with "always" making a rule.
    Your choices go in one write (`POST /api/categorise/decisions`): the categories as yours, the
    person, and the rule, applied to what it matches.
- **Duplicates** (`dedup.ts`) are checked in this order. A row's date is the day it was posted,
  or the day it was made (`transactionDate`) where its source gives both, on either side: a card
  statement posts a payment on the day it was processed, months later for an adjustment, and an
  app lists it on the day the card was used.
  1. same bank id. A bank can give a refund the id of its payment, so a row takes the
     recorded one with its own amount first. One whose amount has changed still matches, but never one
     that went the other way: that is another movement. Equal refunds under one id are matched all
     together, so that each gets its own details: as many as can be share a day (either day of each
     side), then as few as can be differ in the day they were made, time, balance after or reference,
     then the posted day decides. So with one refund made on the 8th and posted on the 10th, and an equal
     one made on the 10th and posted on the 12th, an app's row for the 10th is the second;
  2. same date + amount + simplified description, matched as a multiset (two identical coffees
     stay two): on the posted day first, then on either day of each side. Money in (a refund) is matched all
     together, as in step 1, so a refund made on the day an equal one was posted does not take its record and
     leave the other to be offered again. A row that gives both days as recorded is matched before the rest, then one
     whose reference only it and one recorded row give. Differing references do not keep two apart, as sources print
     different things there. Money in is never matched here when both show a balance after them and the balances differ
     (either sign); a payment out is, when both post it on one day;
  2b. same amount + simplified description with the same date printed in both ("S Date
     16/06/26"), up to 10 days apart, matched as a multiset: ii's export posts a trade on the day it
     was made and its statement on the day it settled. Not money in that both post on one day with different balances
     after it;
  3. same date + amount + balance after it (both known), matched as a multiset. The running
     balance places a row whatever each source calls it: Chase's statement says "To Credit Card"
     where its export says "To Revolving Line Account";
  3b. same date + amount + time to the minute (both known), matched as a multiset. The date and time
     may be the record's own or when it was made (`transactionDate`, `transactionTime`), so an app
     that lists a payment by when the card was used finds it once it has been filled in (below). A
     midnight on every row of an export is not a time;
  3c. same date + amount with pence (from £20) + like words, where that day and amount is on only
     one row each side, the document's and the record's: an export and an app's screen of one
     payment, each worded and timed its own way ("To Example Lettings" at 01:06, "Example Lettings
     - REF" at 01:07). Balances after both that differ, or different bank ids, still say two
     payments; two rows of that day and amount on either side leave it to step 4;
  3d. same date + amount, at any amount, where one description is the other's words with more
     after them, whole words ("EXAMPLE GROCER TOWN" and "EXAMPLE GROCER TOWN GOODS": a card
     statement adds the merchant's town or trade), and that day and amount is on only one row each
     side. It is step 2 with words added: two identical payments on one day would be two rows on at
     least one side, and are left to step 4, as are different balances or bank ids;
  3e. a trade read from a platform's API as an order, and the same trade in its export (side, fund, units, and
     the moment it was filled), whatever ids they have (`split-trades.ts`):
     - the moment is within 2 minutes when both give a time. An export's UTC time is put in the UK's first. One with
       no zone that is not known to be UTC's may be, so in summer an hour before the UK's is the same. Another time that day is another order: the same units are often
       bought twice. With no time on one side, the day will do, give or take one;
     - each fill and each row is used once. An order of one fill takes a row of its units first; then an
       order's fills count together: 4 units and 6 are the export's one row of 10, and the other way about,
       in up to 12 parts;
     - a duplicate when the money agrees too, and a possible one when it does not. The import's notes say what
       was matched. One like a recorded trade in all but its time is new, and the notes say so;
     - no step below makes an order and an export's trade one that are not matched here;
  4. same amount within ±3 days (of when it cleared, or when it was made), flagged as a *possible* duplicate for you to decide, when the
     descriptions are similar. Described differently, only from £20 (`DIFFERENT_WORDS_FROM`), and
     then on the same day or for an amount with pence. Sources date a payment differently (made, or
     cleared two days later) and describe it differently, so a difference in one is not enough to
     call it new; but everyday prices repeat (two £3.50 coffees at different cafés are two
     coffees), and so do round sums on different days. Never when both rows show a balance after
     them and the balances differ (either sign: sources disagree on a card's). A row that names no
     one counts as similar to any description, whatever the amount: Chase's statement prints some
     card payments as "Outgoing transaction", which its app names ("ALDI"), dated the day before;
  5. from a document that is not a list of transactions (a letter, a confirmation, an annual
     summary), a row that two or three recorded rows add up to exactly, within ±3 days and the same
     way, from £100: a *possible* duplicate. A deposit made in two payments is confirmed by letter as
     one.
- **Adding detail to a recorded payment** (`src/shared/detail.ts`). A row matched to a recorded
  payment often knows more about it: an app shows when a card was used where the export shows when
  it cleared, names the other party, or gives a time, a bank id or a foreign amount. The review
  page shows what it would fill in under the row, and what it says differently.
  - **What it fills in**: only source fields the record lacks. Never the date, amount or
    description, which the payment was recorded by, and never a value the record already has.
    - A document dating the payment earlier than the record gives the day it was made
      (`transactionDate`), with its own time for that day (`transactionTime`); a printed purchase
      date beside the posting date does too. A later date says nothing about when it was made.
    - A time goes with the day it is of: the record's `time` only from a document that posts it the
      same day.
    - The balance after it, only from a document that dates it the same day: a running balance is
      the ledger's.
    - The bank id, type, reference, other party, bank category, card, foreign amount, rate and fee;
      the merchant and other details key by key.
    - That it settled: a payment recorded while it was pending is pending no more once a document shows
      it settled. That mark is taken away; its date, amount and description stay as they were recorded.
    - Nothing from a pending row, or from a row a letter restates as several payments (step 5).
  - **What it is called there** is kept with the payment (`seenIn`, what that document said) and
    counts in working out its payee and category, on the review page and on commit: a statement's
    "Outgoing transaction" that an app calls "ALDI" is groceries. The description it was recorded
    by stays. When that description names no one, the other document's name is the payee
    (`fallbackPayeeOf`): the name the lists show and group by ("Example Cafe B", its card reader's
    " - Zettle / Paypal POS" taken off), with the recorded description beneath it. Searching
    transactions finds a payment by any name a document gave it.
  - **The day it was made** shows under the date in the transaction lists when it differs from the
    day it posted ("made 17 Jul" under 18 Jul). The posting day stays the payment's date, as its
    statement and balances have it.
  - **Ticked by itself** when the match is certain; when the record names no one (its
    description says nothing but "Outgoing transaction"), as what the document adds is all gain;
    and when the match is on like words ("Example Sport" and "Example Sport Purchase") and nothing it
    says conflicts (only the day it posted, or the wording, differs). Only what the record lacks is
    filled in, and a row you tick in as a payment of its own adds nothing to the other. Left
    unticked: a match on the same money described differently, or one whose details disagree with
    the record's. A possible duplicate is still yours to confirm.
  - **What it says differently** (its own words for the payment, another time) is shown, and kept
    with what it filled in; the record keeps its own. A shorter wording within the record's
    ("Cash withdrawal" in "Cash withdrawal | EUR 40.00 | …") is not a difference.
  - **Ticked by itself** only when the match is certain (the same bank id; the same date and
    amount with the same description, balance after it or time). For a possible duplicate, ticking
    it says it is the same payment. Ticking the row in as a payment of its own unticks it.
  - **The category** is worked out again when what is filled in is something the categoriser reads
    (the type, the other party, the merchant, the bank's category), as a re-run would, except on a
    row you categorised or one linked as a transfer. The review page says when it changes, and the
    payment is then linked as a transfer if it now is one.
  - **On commit** it is worked out again against the record as it is then, keeping only what you
    saw and what is still empty: another import may have filled some in since. Each record keeps
    where its details came from (`seenIn`: the import, the document, the row, the fields it filled
    in and what it said differently), and the import lists the payments it filled in
    (`result.transactionsDetailed`). The transaction's panel shows both.
- **Recorded twice** (`storedTwice` in `dedup.ts`). A document can show that the account already
  has a payment twice: one of its rows matches a recorded row, and another recorded row has the
  same date and amount, with nothing on the document matching it, recorded by another import (one
  document listing both is two payments: a spend, its refund and the spend again). When both copies
  show the same balance after them it is certain, and the copy comes ticked; when the document just
  shows that date and amount fewer times than they are recorded, and no balances say otherwise, it
  is offered unticked for you to judge, and only for a day the document shows (inside its period,
  or between its first and last rows): a statement row made months before it was posted matches a
  record on a day the statement does not list, and says nothing of that day.
  - **A few days apart** (`nearby`). A statement (not a picture of one) that accounts for its
    whole period (its settled rows take the opening balance to the closing one and come to its
    printed money in and money out) also finds a copy dated up to 7 days (`NEARBY_COPY_DAYS`) from
    the row it matched: the same amount, the same name (one the other's words with more after
    them), another import's, dated inside the period at least 3 days before it ends, and the
    statement shows that amount fewer times around that day than it is recorded. Only the
    unmatched copy is offered, ticked: a screenshot whose date heading scrolled out of view dates
    its rows by the heading above. Any other gap, or a statement that does not add up, is yours to
    spot.
  - The copy offered has nothing of yours on it (a category, payee, note, tag or split you set, a
    correction, a receipt, details another document filled in, a transfer link): the one the document did not match, unless only the
    other is clean. When both have something of yours, nothing is offered.
  - The review page lists it under the account ("recorded twice"), while the section goes to that
    account and you have not ticked the matching row in as a payment of its own. Committing takes a
    ticked copy away, after checking it again: both copies still there, alike, nothing of yours added since,
    and no row of the import that you ticked in as a different payment. The import records what
    it took away (`result.transactionsRemoved`), and the git history of `data/` keeps the row.
  - An import that takes a copy away is never "nothing new".
- **Your own accounts in a description.** A row names one of your accounts by:
  - **its number:** a long number ending in its last digits (a sort code and account number, a
    card number in a direct debit's reference, "EAV1234567"), which names that one account;
  - otherwise its aliases, or its bank's name. Not by the bank's name alone when the row is
    interest (its type, or the word in it): "Interest earned on Example Saver" names the bank
    paying it, not another of your accounts there; nor by the sending account's own bank name
    inside a third-party payment's reference (unless the other party is you), so bank reference
    boilerplate is not mistaken for another account at that bank.

  Money to or from you by name ("TO SAM TAYLOR", "FROM S TAYLOR"), from the name in your
  profile, is money moving between your accounts: a transfer, not spending or income, even when it
  does not say which account. Only after "to" or "from", so a payer naming you as the payee is not
  taken for your own money.
- **Transfers.** The other leg of a transfer is the opposite amount within ±4 days in another of
  your accounts that the descriptions say is the same money (`transferEvidence` in
  `src/server/enrich.ts`).
  - A row naming the other's account counts most; your name or a transfer category counts too.
  - A row naming only other accounts of yours rules a pair out: "AJ BELL" is not a payment to the
    Chase saver, and "TESCO BANK" is not an Amex refund.
  - So does a row you put in a category that isn't a transfer: you said where the money went (a
    gift you sent is not money moving between your accounts).
  - So does a row the app knows by its own wording as someone else's money, when it says nothing
    of your accounts or you: a built-in category that isn't a transfer (a Premium Bonds prize, pay,
    a refund, a shop). "TO SAM TAYLOR" the day before does not make a reinvested prize the money
    you moved. Cash withdrawals are the exception: cash can go into a cash account of yours.
  - Among the rest, the best evidence wins, then the closest date. The busiest day links the same
    whichever statement arrives first.
  - A link into a company's books that are locked is refused before anything is written, so a transfer is
    recorded with both its sides or not at all: take the link away to commit the row by itself.
  - On commit both legs get a `transferGroup`, and money arriving in an ISA or pension becomes a
    `contribution`. A commit also links its new rows to other legs already stored (the other
    account's statement committed earlier), without recategorising anything else. Links already
    made are not changed: an agent proposes fixing a wrong one ([AGENTS.md §5](AGENTS.md)).
  - Only between two accounts on one side: yours with yours, or one company's with its own
    ("Company accounts", below).
- **Company accounts** (`Account.companyId`, [DATA_FORMAT.md](DATA_FORMAT.md)). A company's own
  account (its bank account, its card) is matched to a document like any other: by its number,
  provider, type and name, and the rows it has recorded. Its rows are its company's, so:
  - No category of yours applies to them: not your rules, the app's merchant list or patterns, the
    bank's category, Claude's or the local model's suggestion, an agreement of yours, your payroll
    numbers or your name. Each keeps the payee its source names (or one cut from its description)
    and a tidy address, and no category at all (`companyRowPatch`). A category is one of yours, so
    on a company's row it is in the wrong place whoever set it: re-applying takes away one it
    carries (from before its account was a company's, or a hand edit), commit keeps none given on
    the review page, and setting one by hand (a row, several at once, the To categorise page,
    re-applying's "decided", an agent's proposal) is refused. What a row means to the company is its
    coding in the company's books (`books`; FORMULAS.md §22), set on the company's Books tab, by a
    proposal, or by the company's **book rules**: rules in rules.json with `set.books` and
    `match.company`, the only rules that reach its rows (your rules still never do). Re-applying runs
    them after transfers are linked, never over a coding you set, and takes a coding off a row it no
    longer applies to (one now a leg of a transfer between its accounts, which posts by itself). It
    also links, by itself, a company row to a loan of yours that is the same money to the penny within
    4 days (`companyLink`), and a company row linked to your loans, or one you coded, is never paired as
    a transfer, at drafting, commit, re-applying or by hand (refused, with what to do). A row a rule or a
    proposal coded that becomes a transfer leg (its other leg arriving in a later import, or found by
    re-working another account's rows) loses that coding in the same write. Book rules and the app's own
    links run only for a company whose books are kept here.
  - The one exception: each leg of a transfer between two of the company's accounts has the transfer
    category for its leg (`credit-card-payment`, `transfers`…, by `transfer`), whatever it had
    before, so linking, unlinking and re-applying work as for yours.
  - The rows a layout's filter leaves out (Tide's rows that are not "Cleared") are said in the
    import's notes, with the value that left them out, and counted among the rows skipped.
  - A transfer is linked only between two of the same company's accounts (its bank account paying
    its card), by the same evidence as yours, reading only that company's accounts' names, numbers
    and providers (not your name). Never between your account and a company's, nor two companies':
    money between you and the company is not money moving between accounts of one owner. A row of
    yours is never the other leg of a company's row, at drafting, commit, re-applying, or a link by
    hand (refused), and a company's account's names are not evidence for your rows, nor yours for
    its. What a row of yours with the company was is a mark on it (`company`: paid for it, a loan,
    pay, a dividend; DATA_FORMAT.md), which you set after the import, and a marked row is never a
    transfer either: drafting, commit, re-applying and a link by hand all leave it unlinked. A
    director's loan account takes no document: its movements are your marked rows (FORMULAS.md §9).
  - An account given to a company (or back to you) has its rows worked out again as its new side's,
    and any link across the line is taken away on both legs (`separateSides`), in the same request:
    if that fails, the account is put back as it was and the request says so. Start-up does the
    same for a link a hand edit left. It cannot change side while a goal, an agreement, a rule
    (limited to it, or sending money to it) or money set aside names it: the refusal lists them.
  - None of this is personal: its rows are in no figure, check or queue of yours (the To categorise
    page, people, novelty against your accounts, coverage, data health, the agents' digest, Ask,
    re-applying's preview, which shows and counts your rows only). Its own page shows its rows,
    balance and coverage. On the review page, "Import into" lists each company's accounts under the
    company, and an account it cannot find is said, never shown as another. An import of a company's accounts alone
    starts no insights job; naming the document (`label-imports`) is about the document, and runs
    as for any import.
  - Not company specific: a Tide or Capital on Tap export goes into whichever account you upload it
    to.
- **Linking transfers before commit** (`src/server/ingest/links.ts`). A row's link button on the
  review page links it as the other leg of a transfer, by hand, to:
  - a row of another import waiting for review, or another account's row in the same document;
  - a recorded transaction.

  It offers the opposite amount in another of your accounts within 14 days, the nearest first. It
  leaves out rows already recorded, rows linked elsewhere and transactions in a transfer already.
  - Linking two pending rows puts a `pendingLink` on both. When one is committed, the other's link
    becomes a `transferMatch` to the transaction it recorded. When that one is committed too, both
    get their `transferGroup`, as for any matched transfer, in either order. Two rows of one
    document are linked when it is committed.
  - A row held for a pending link is not paired with anything else at commit.
  - A link to a recorded transaction is a `transferMatch` with `transferMatchBy: "user"`. Unlinking
    (yours or the draft's own match) leaves `transferMatchBy: "user"` with no match.
  - Linking sets both rows' transfer category (unless you chose one). Unlinking puts the category
    back to what the rules say.
  - Drafting again or reading again keeps your links on rows that are still the same payment: the
    same date, amount and words, wherever the new reading has them (`followRows`), or the only row
    of that date and amount in both when it is worded another way. A row's key is only its place in
    the reading, so it is not what a link follows. The other import's row then points at the new
    key, or loses the link, with a note, when the new reading has no such payment. While it is read
    again (or if that fails) its links wait on the import (`previousDraft`).
  - A draft saved from the review page keeps the server's links, because the other import's page may
    have changed them meanwhile.
  - The two legs come to exactly £0.00, to the penny, in one currency, and are in two accounts on one
    side: yours, or one company's (`notATransfer`). An amount changed after linking breaks the link
    when either side is committed. Moving a row into the account the other is in, or across the line
    between yours and a company's, breaks it as soon as it is saved or committed. Both rows get a
    note, and their category goes back to what the rules say.
  - The first side is recorded with a transfer's category before the other is. When the other never
    comes (its import is discarded or dismissed, or the row is unlinked, moved, changed or left out),
    the recorded one goes back to what the rules say too (`restoreLegs`). That is a change to your
    data, so it is made only when you commit, dismiss or discard the import. Until then the import
    keeps which payments those are (`legsToRestore`), and linking one again takes it off the list. One
    whose category you set by then, or in a company's locked period, is left as it is.
  - `findUnbalancedTransferGroups` (`src/server/analytics/transfer-health.ts`) lists recorded transfers
    that do not come to nothing, or that link two sides, with whose each is, and changes nothing.
  - An import dismissed or discarded, or committed without the linked row, takes the link away from
    the row still waiting, with a note on its draft. A link stays only if both rows are ticked in;
    the review page warns when either is not.
- **Investment app screens.** On an investment, ISA, LISA or pension account:
  - An activity list whose running balance is the cash (the reader says so, or the closing
    balance is a running balance and there are trades, holdings or an investment provider) records
    its rows and the closing cash, never the cash as the account's value.
  - One fund's own page records that holding only; its value, gain and amount invested are the
    fund's.
  - Holdings that do not reach the value shown, or come with no value, are marked as part of the
    list. On commit they merge into that day's holdings ([DATA_FORMAT.md](DATA_FORMAT.md)), so an
    overview, a list scrolled over two screens and each fund's page make one set.
- **New accounts** can be given the day they opened and, for an account already closed, the day it
  closed: it is created closed and counts for nothing after that day. Both dates can be changed on
  the account's page (Edit); a closing date closes the account, and clearing it opens it again. A
  new account made on the review page gets its id from its bank's and its own name.
- **A new account's name** is its provider's brand ("Santander UK" is "Santander") and the name the
  document gives it, written as a page would write it: one printed in capitals ("EDGE SAVER") is
  "Edge Saver", keeping abbreviations ("Cash ISA", "E-ISA"), numbers ("30-Day Notice") and words
  with no vowel ("HSBC"). Its id is the provider's, its kind and its last digits
  (`santander-savings-1234`). A provider you added that the catalogue does not know is kept as
  that provider, not made again.
- **Liabilities.** A credit-card balance printed as a positive "amount owed" is stored as
  negative, with a note.
- **Review checks** (`shared/review.ts`, [FORMULAS.md §13](FORMULAS.md)) run on each account:
  balances (in either row order; the cash on an activity list), printed totals, holdings, the
  statement period, future dates, card signs, a debt shown in credit, unsure, repeated and pending rows. A warning holds the import back from "Commit all ready".
- **Pending rows** are shown in the draft but not included by default, and reconciliation leaves
  them out. Statement balances are of settled transactions, and the settled row arrives with the
  next statement. Include one only if you know it will never appear settled.
- **Cancelled rows** (struck through, "Cancelled", "Declined"; the reader says so in `uncertain`)
  are shown but not included: no money moved. An app lists a card check or a cancelled fare that
  way. The review notes them ("cancelled: left out"); they don't count as rows the reader was
  unsure of, so they don't hold an import back from "Commit all ready".
- **Income a fund keeps** (`isReinvested`: an "Accumulation Distribution", or "Equalisation Acc
  Units", in its description or type) is shown but not included. A platform lists it among an
  investment account's transactions, but on accumulation units it buys more of the fund: the fund's
  value holds it already and the cash never sees it, so recording it would count it twice. The
  review notes them ("reinvested inside a fund: left out"); left out, an unsure sign on one doesn't
  hold the import back. Income paid out as cash (a distribution on income units, interest) is
  recorded as before.
- **Figures** are matched to an account by last 4 digits only when exactly one account has them.
  A pension provider's own document (a pension statement or an export) uploaded to one of your
  pension accounts, and naming no other account, gives its contribution and relief figures that
  account when they give no digits. Several documents can state one job's figure for a year; all are kept and exactly one counts
  ([FORMULAS.md §11](FORMULAS.md), "One source per employer and year").
- **A forecast with no balance** (a State Pension forecast: income per year, nothing held) is
  recorded as a `pension_income_forecast` figure on its account, and the review page counts it as
  "a pension forecast". With a balance, the balance carries the income. HMRC's State Pension page,
  read on this machine, gives a `state-pension-forecast` record instead ("HMRC's pages", above).
- **Jobs** (`server/employments.ts`). A document's pay figures and HMRC's records are grouped by
  the job they are about: one PAYE reference, or one employer once names are reduced. Each group is
  matched to a job of yours:
  1. by PAYE reference (a payroll number or name decides between two jobs with one reference);
  2. else by payroll number;
  3. else by a name only one job has;
  4. else by HMRC's record of a payment with the payslip's tax and taxable pay to the penny (a
     payslip that prints a group's name, not the employer's, is still its job's).

  Otherwise a new job is proposed. The review page shows each job and how it matched, and you can
  choose another or a new one. A new job holds the import back from "Commit all ready". Only a job
  that something ticked is about is set up or changed. Committing teaches it any name, PAYE
  reference or payroll number the document gave that it lacked.
  - Documents about one employer often wait together (a P60 beside HMRC's page). After a commit
    that sets up or teaches a job, or adds HMRC's records, the drafts still waiting that you have
    not edited are matched again.
  - A draft you edited still proposes the job as new. When it is committed, a job set up since with
    the id it proposes, which this employer is (and no other PAYE reference says otherwise), is
    that job: it is not set up twice.
- **Tax figures that are alike.** Every figure ticked on the draft is recorded, however like another on the same
  document: two payslips of equal pay, a year's equal quarterly dividends, one amount of interest on each of two
  accounts. Two the same in every way are recorded too, but hold the import back, as one line can be read twice. A
  figure is a copy of one recorded from another document of the same kind when its kind, amount, currency, year,
  period and payer are the same, unless the two are of different accounts.
- **One new account, not two** (`reuseNewAccounts` in `commit.ts`). Two statements of a new account
  wait together, and each proposes it. When the second is committed, an account set up since it was
  uploaded with the same provider, kind, currency and last digits is that account: its rows are
  checked against that one's and go there, and the draft's notes say so. One that only has the same
  name may not be, so the commit waits for you to choose it or give the new one another name. An
  account you had before the upload is never swapped in: you were shown it.
- **HMRC's records** are ticked unless the same record is stored already.
- **National Insurance numbers stay out.** A figure's `payerReference` that is one is left out (a
  pension statement prints it as your "Reference"), and one in the reader's notes becomes
  "[NI number]" (`shared/privacy.ts`). The document itself keeps it.
- **Committing is safe to retry.** Everything is validated before the first write, and that its file
  is still there to be kept. Transaction ids include the import id, so committing the same import
  again adds nothing twice. What an attempt that stopped part way recorded is the import's own when it
  is committed again: it is not taken for another import's, it counts in what the import added, and
  its links hold. When the draft no longer has it (a date or an amount changed since, a row left out,
  another account chosen), the commit is refused and says what was recorded: put it back on the draft,
  or delete what was recorded, so it is not recorded twice.
- **Rows recorded meanwhile.** A draft's rows are checked against what was stored when it was
  drafted. At commit they are checked again against the account's rows, which catches two cases:
  another import recorded them since (scrolled screens of one list share a row or two), or you
  chose the account by hand.
  - An exact match (same bank id, or same date, amount and description) is left out, and the
    draft's notes say so.
  - A row that only looks like one (same amount, similar description, a few days apart) is marked,
    and the commit waits for you.
  - Only rows that were new and included are checked, so your own choices stand.
- **Waiting drafts follow the app.** When the app starts, each draft you haven't edited is rebuilt
  from its reading. Nothing is read again. A newer version's matching, categories and checks then
  apply to imports already waiting.
- **Funds on statements become instruments.** A holding with no matching instrument is recorded as
  one, with its name and identifiers exactly as printed, at the commit (and, for holdings already
  stored, when the app starts), whether or not agents are on. An agent job researches it when
  agents are on ([AGENTS.md](AGENTS.md)).
  - A name cut short on screen ("HSBC FTSE 100 Index Accum…") matches the full name it begins, when
    only one instrument fits (`shared/funds.ts`).
  - When a later statement prints the full name, the instrument takes it and keeps the short one
    as an alias. Holdings keep the names their documents printed.

### Moves inside an account

Some banks keep Spaces (or pots) inside an account whose money its statements count in the
balance. Starling's do: a statement lists no move between the main balance and a Space, while its
app lists each one, typed "Saving" and named after the Space. Recorded, such a move would be money
in or out that the statements on either side never saw, and a gap between them
(`src/shared/spaces.ts`).

- A row is a **move inside the account** when the bank types it so (Starling: "Saving"), or when
  it names one of the account's Spaces (`spaces` on the account) and no type says otherwise ("Max ·
  Payments" is a payment to someone called Max).
  - A row cut off above its type still counts when another row of the same screen shows that
    Space's name with its type.
- The draft leaves it unticked, badged with the Space, and never offers it as a transfer leg.
  Ticked, it is recorded all the same.
- Committed unticked, its Space's name is added to the account's `spaces`, so a later row that
  shows only the name is known. The account form lists them under "Spaces in its balance".
- A move recorded before this is taken away by a proposal (`remove_internal_move`,
  [AGENTS.md](AGENTS.md) §5) when the balances either side add up only without it.
- A bank whose pots are outside the account's balance (Monzo's pots, say) is not one of these:
  money into a pot does leave the balance its statements show.

## Schedules

A schedule a document gives (rule 24) is drafted as the agreement it is (`src/server/ingest/schedules.ts`;
`draft.agreements`; [FORMULAS.md §10](FORMULAS.md), "Agreements"):

- **New, or filling in one recorded already.** One recorded already is the same way round, with
  the same counterparty, and the same name or a payment in common. Failing that, it is one with the
  same name, the same payer and account (where both give one) and a payment in common, whatever its
  counterparty is called: documents of the same schedule word it differently ("University of
  Example" on one page, "Your university or college" on the next). The record keeps the counterparty
  it has. The schedule is laid over it:
  payments it lacks are added, and a payment's status is the one the latest document gives. It is
  ticked only when it adds a payment or a newer status; with nothing to add it is "already here".
- **Its category** comes from what it is, and can be changed on the review page:
  - student finance paid to you is borrowing, a transfer from the student loan;
  - other money paid to you is other income;
  - a payment made for you to a university or college is its fees;
  - rent, council tax, insurance and loans by their words.
- **The payments it explains**: the recorded payments that are its paid ones, shown beside them
  ("Received 14 Sep 2026 · Current account"). Money paid to you is known by its exact amount
  within 7 days of its date, as the bank seldom names who sent it.
- **Student finance** (Student Finance England, Wales, Northern Ireland, SAAS, the Student Loans
  Company) lends and pays through your student loan. Each paid instalment is also a row on the
  student loan (on a new student loan account when you have none), as money it lent you or paid for
  you:
  - one paid to you is the other leg of the bank credit of exactly that amount within 7 days, and
    commit links the two as a transfer, so the instalment is borrowing, not income;
  - one paid to your university is its fees (education spending), on the loan account;
  - a later instalment the bank shows before a newer page does is still filed as borrowing, by the
    agreement.

  The loan's interest is on no such document, so its balance away from a statement is an estimate
  ([FORMULAS.md §9](FORMULAS.md)).
- **Held back once.** An import with a new schedule is not ready to commit by itself ("a new
  schedule to check"): recording it files payments already recorded under it.

## Linked accounts

A product change under one account number (a fixed rate that matures into easy access) is two
accounts, the newer carrying on from the older (`Account.continues {accountId, from}`). You set
it on the newer account's page ("Carries on from"), or apply an agent's `link_accounts`
proposal.

- **A statement that runs across the day** is split there (`splitAtLinks` in `draft.ts`):
  - the rows before go to the older account, ending on its last day (the day before the link)
    with the balance its running balances reach;
  - the rest go to the newer, starting from that balance (the review says so);
  - what the statement gives as at its end is the newer account's alone: its closing balance, its
    rates and limit, what was paid in, its holdings. The older account had closed by then, so it
    never takes the newer one's interest rate as its own;
  - each part is checked for duplicates against its own account, and says why it went there.

  A statement wholly on one side goes to that side's account.
- **Unlinked**, a row another of your accounts under the same number and provider has recorded is
  left out as a possible duplicate, and the review page says to link the two.
- **Rows outside the account's open dates** (before it opened, after it closed) are a check that
  holds the import back: another account's rows, or a misread date.
- **Changing a section's account** on the review page drafts the section again from its reading, as
  if the document had been matched to the account chosen (`POST /api/imports/:id/sections/redraft`,
  which saves nothing), whether or not it has rows:
  - which rows are recorded there already decides which are ticked, and what they add to those. A row
    the account says the same of keeps your tick, as when only a new account's type changes;
  - a balance owed on a card, loan or mortgage is negative, and yours again if you move it back;
  - moves to its Spaces, copies recorded twice and the categories its rules give are worked out for it.

  A balance you typed (`balanceSetBy`, even when it is the figure the document gives), your word that
  it is in credit, dates, rows you changed, a category you set and your links stay (`movedTo` in
  `draft.ts`). The page takes only what the answer changed, drops the answer to any
  choice but the last, and cannot save until it is in.

## Changes at the same time

An import can be read, changed, linked and committed from several places at once: two tabs, another
import's page, the inbox, a restart half way. What keeps them apart (`ImportService`):

- **One thing at a time on each import** (`ingest/locks.ts`). Saving, linking, committing and
  discarding take the import's lock, and those of the imports linked to it, so both sides of a link
  always agree. A model reading holds no lock: it takes one only to save, so stopping or discarding
  never waits for it. Commits also go one after another, as each is checked against what the last
  recorded.
- **`revision`** goes up with every change saved. The review page sends the one it was shown with
  every save, commit and dismissal, and one from an older copy is refused (409, `code: "stale"`, with
  the import as it is now in `latest`). It also sends `importId`: a change meant for another import
  is refused (400). Requests without them (the terminal, a token) are taken as before. A commit
  asked for twice at once is done once; the second gets a 409.
- **`runId`** says which reading is the import's. Asking for it to be read again makes a new one, so a
  reading that was stopped, replaced or discarded saves nothing, whenever it ends. Asked for again
  while it waits its turn, it is read once, the way last asked for. So does mapping its columns again.
- **A draft sent has the sections and rows the import has**, by their keys, each once. One with others
  is refused (400). A link sent with a draft is not taken: links change only by linking and unlinking,
  except a match found for a section you moved to another account, which commit checks again.
- **No token changes your data through an import.** A token with import upkeep may change a draft, link
  its rows and have it read again, all of which stay in the work area. Everything that writes to
  `data/` is in committing, dismissing and discarding, which are yours alone.
- **`draftRunId`** says which reading the draft's rows are from, when you kept your changes over a later
  one. A row's key is only its place in its reading, so links are then matched by the payment, and a
  section moved to another account is checked against it as it stands: nothing is taken from the
  reading you did not use. `pastRunIds` keeps the ids of the readings it had, and a draft said to be from any
  other is refused (400): its rows could not be checked against the import's.
- **`readOptions`** keeps the engine, model, effort and thinking you asked for. An import still waiting
  its turn when the app stops is read that way when it starts again (the account it is pinned to is
  its `hintAccountId`). One it was in the middle of reading is marked failed, for you to read again:
  the file may be what stopped the app, and reading it by itself could stop it at every start.
- **A change that cannot be written down is not made.** Asking for a new reading leaves the import as
  it was, an upload is not queued, and a reading that cannot be saved as begun fails and says so.
- **One file at a time**, by its hash: uploading it, and taking an import and its file away
  (discarding, committing, dismissing), wait for each other, so a file uploaded again as its last
  import goes keeps its copy.
- **The page is one import's.** Going from one import to another starts it afresh, and it asks before
  you leave with changes not saved. A new reading, or a change made elsewhere, that comes in over
  changes not saved waits for you to say which to keep, and nothing is saved until you do. Links
  made elsewhere come in by themselves.
- **A committed import stays as it was committed.** A copy left in the work area by a stop between
  the two is taken away when the app starts, and the store refuses to replace a record of what was
  recorded with one that says "nothing new".
- **"Commit all ready"** answers with each import's outcome: `committed`, `dismissed` (remaining
  imports that add nothing new once everything covering them is recorded, never one still covered
  only by another waiting import), `skipped` (yours to look at, with why) and `failed` (with the
  error). Dismissing everything with nothing new answers with `dismissed`, `skipped` and `failed`.
  Each import is asked about as it is reached, and one that fails stops no other.

These fields are the work area's: a committed import has none of them.

## Nothing new

A document the reader understood can add nothing: a prize history that repeats the account's
transactions, a second tab showing the same balance, the same screen uploaded twice. The import
page and the review page say so plainly ("Nothing new", with the reason), and it is put away in one
click, not left looking failed or stuck (`src/server/ingest/novelty.ts`).

- **Nothing to record.** The reader understood it and says what it shows (`nothingToRecord`, in
  its words), with no balance, rows, holdings, figures or schedules. A reading that found nothing and could not
  say what the document is stays a document to look at ("Nothing read", below).
- **Not when it mentions recorded payments** (but for an annual summary, which mentions them as its
  totals and its largest purchase). A reading with nothing to record whose printed values
  or remarks give a date and an amount that a recorded payment is (exact amount, within 7 days)
  had no place for something real: an older reader kept a schedule only in its remarks. It is not
  "nothing new", and is held back with "it mentions … already recorded … read it again"
  (`mentionedPayments`).
- **Already here.** Everything it would record is already stored (rows already imported, the same
  balance and figures on the same day for that account, the same terms that day, the same
  holdings, the same tax figures, the same HMRC records),
  or is in another import waiting beside it. The reason says which: "its balance (£1,250.00 on 29
  Sep 2026) is also on IMG_0102.PNG, and its 5 transactions are already imported".
  - Of imports waiting together, the one with the most to add is kept and the others are checked
    against it; of two identical ones, the earlier upload is kept.
  - Everything real counts: pending rows, user-unticked movements, another day, one more figure
    (cash, rate, paid in), a section still waiting for its account. Intrinsically non-cash /
    auto-excluded rows (reinvested accumulation distributions, cancelled rows, partial fills,
    internal Space moves) count as already accounted for, so a trades tab holding only them (or
    already-imported trades beside them) is classified as nothing new. A trades-only tab on a market
    account that tracks cash flows is flagged `tradesOnly` so it does not claim cash-ledger coverage.
  - A row already imported that would fill in details its record lacks is something to add (a `type`
    word already stated in the recorded description, such as "Purchase" on "Purchase 100 …", adds
    nothing). Another import waiting beside it covers it only if it fills in the same.
    Once filled in, the same screen uploaded again adds nothing.
  - **Days it would cover** that the account's records do not (docs/FORMULAS.md §3) are something
    to add: a list of payments recorded already still says nothing else happened on its days. Its
    days are counted as coverage would count them once committed, run on from the statement
    before it when the balances chain (`wouldCover`). Another import waiting beside it covers them
    only if it covers all of them. An empty list whose days are all covered already adds
    none.
- **Never for a reading that needs a look**: readers that disagreed, warnings, low confidence,
  offline OCR.
- It is worked out afresh whenever the import list is shown, so it follows what is committed,
  discarded or edited.

**Dismissing** (`POST /api/imports/:id/dismiss`, or all at once) files the document with your
other documents and writes its import record, with the reason (`result.nothingNew`) and the
reading. Nothing else is written: no rows, balances or holdings, no new account, not even an
account's last digits. Its days count as covered by nothing of its own (`recordedImports`,
`analytics/coverage.ts`). The account it was about lists the document; the same file uploaded again is
recognised; and a later, better reader can go back to it. *Discard* still deletes a file instead.
It must still add nothing when you click: otherwise it is refused and the page says to review it.
No analyst job follows a dismissal.

**Opening it again** (the filed import's page, "Open it again"; `POST /api/imports/:id/reopen`)
puts the document back in review as an import of its own (`reopens`: the filed one), drafted from
its stored reading as the app drafts now, with no Claude, so a newer app finds what an older one had
no place for. The filing stays in History as it was. When the stored reading is not enough, "Read
it again" on the review page reads the document afresh.

### Nothing read

A reading can find nothing at all and not say what the document is (`nothing extracted`). Its draft then
has a section to fill in (`nothingRead`), so it is not a dead end with only another model to try: the
account the document names or was uploaded to, else one to choose, with an empty balance dated by the
document. Enter the balance it shows and commit, and it is recorded as yours. It sets no account up by
itself, is never "ready to commit" or "nothing new" while it is empty, and changing the account keeps
what you entered. A reading that found nothing is still read again by the checking model first.

## Reading a stored document again

The reader improves (`PROMPT_VERSION`: `extract-4` … `extract-14`), and a document read by an earlier
version may hold something it missed or misread. A CSV whose columns were worked out automatically
may have been read with the wrong ones, and a layout may fit it now. A committed document can be
read again from its page (Import → History → the document → *Read it again*). The Import page lists
the documents worth reading again: those an earlier reader read, and CSVs whose columns were worked
out.

- **A PDF or screenshot, or a spreadsheet a model read, is read with the current reader and its
  check** (the models Settings → Models gives reading and checking documents). That is off until
  you turn it on (Settings → Models & import → *Read stored documents again*). A reading takes
  what an upload does (on Claude, it costs what an upload does). Nothing reads by itself.
- **A CSV or spreadsheet is parsed again on this machine**, at once, whatever that setting says:
  nothing is sent anywhere. It takes a layout that fits it now (one you saved, or a built-in bank's),
  else the columns you chose for this import, else columns worked out afresh. A holdings export has
  no rows to compare. OFX, QIF and Santander text files are parsed the same way every time, and are
  not read again.
- **The new reading is compared with what the import recorded**, account by account
  (`src/server/ingest/reread.ts`). Each row is:
  - for a CSV, **the row this import recorded from the same line** of the file first, the same row
    whatever changed (read differently, or the same);
  - **the same**: same date, amount and description, or same date, amount and balance after it,
    whichever import recorded it (a copy taken away as recorded twice is the other import's row);
  - **read differently**: a row of this import with the same amount and description a few days
    apart (its date), the same date and description (its amount), or the same date and amount with
    a similar description;
  - **read now, not recorded**. When another import may have recorded it in other words (the
    duplicate rules above), it says so, and adding it asks you to add it anyway. It is added with its own
    columns (`raw`) and what its reader made of them (`attributes`), so a trade keeps its units and codes;
  - **recorded, not read now**.

  The balance is compared too.
- **So are the values it prints** (`printed`, since `extract-14`): those the import does not keep
  yet, in what it was read with or what an earlier re-reading added, are listed. Two are the same
  value when their label and value are, whatever the case, spacing, trailing colon or heading. A
  document read before "read everything" keeps none, so a re-reading adds every one: a notice with
  no rows or balance still gains what it says.
- **Nothing changes until you apply a difference**, one at a time. The actions don't delete: a row
  missing from the new reading is yours to look at. Each is recorded as the new reading's:
  - a row read differently is corrected, and its `corrections` keep what was recorded, noting the
    reader or the layout ("Read again with the Chase UK layout"). A type the new reading has and the
    row lacks is filled in. What was worked out from the old words is worked out again: the payee,
    unless you set it; the category, unless you or a transfer link set it; and a transfer link, when
    the row is not yours to categorise;
  - a row read now is added, with the import's provenance and, from a CSV, its type and its own columns (`raw`): a trade's units
    and price, or a split's, are only there;
  - a balance takes the new reading, and its note keeps the old figure;
  - the printed values are kept with the import, together, in its `readAgain` with the reader that
    found them ([DATA_FORMAT.md](DATA_FORMAT.md)). Its `extraction` stays what it was read with. The
    import's page shows them under what it prints, saying which reading added them.
- The comparison waits in the work area (`rereads/`), never in `data/`, until you put it away.

## Measuring extraction

`npm run eval` runs a fixed set of synthetic documents through this pipeline and scores the
result field by field ([eval/README.md](../eval/README.md)). Run it before and after changing the
prompt, a parser or the matching, and keep the results file it writes.
