// Built-in CSV layouts for UK banks and platforms. These are data, in the same shape as the profiles
// you save yourself (data/csv-profiles.json), and are matched by header signature. To support a new
// bank, add an entry here (and a fixture + test in tests/parsers.test.ts), or just map its columns once
// in the Import screen and save the mapping.

import type { CsvProfile } from '../../shared/schema';

const P = (p: Omit<CsvProfile, 'builtin' | 'dateOrder' | 'amountSign'> & Partial<Pick<CsvProfile, 'dateOrder' | 'amountSign'>>): CsvProfile => ({
  dateOrder: 'DMY',
  amountSign: 'normal',
  builtin: true,
  ...p,
});

const T212_COLUMNS = { type: 'Action', description: ['Action', 'Name', 'Notes'], amount: 'Total', currency: 'Currency (Total)', id: 'ID' };
const T212_MONEY_OUT = { column: 'Action', values: ['Market buy', 'Limit buy', 'Stop buy', 'Stop limit buy', 'Withdrawal', 'Currency conversion fee', 'Card debit'] };
const T212_NO_CASH = ['Stock split open', 'Stock split close'];

export const BUILTIN_CSV_PROFILES: CsvProfile[] = [
  P({
    id: 'monzo',
    name: 'Monzo',
    institutionId: 'monzo',
    accountType: 'current',
    headerSignature: ['transaction id', 'date', 'time', 'type', 'name', 'amount', 'currency', 'local amount'],
    columns: {
      id: 'Transaction ID',
      date: 'Date',
      time: 'Time',
      type: 'Type',
      description: ['Description'],
      payee: 'Name',
      category: 'Category',
      amount: 'Amount',
      currency: 'Currency',
      localAmount: 'Local amount',
      localCurrency: 'Local currency',
      merchantAddress: 'Address',
    },
  }),
  P({
    id: 'starling',
    name: 'Starling',
    institutionId: 'starling',
    accountType: 'current',
    headerSignature: ['date', 'counter party', 'reference', 'type', 'amount (gbp)', 'balance (gbp)'],
    columns: {
      date: 'Date',
      description: ['Counter Party', 'Reference'],
      counterparty: 'Counter Party',
      reference: 'Reference',
      type: 'Type',
      amount: 'Amount (GBP)',
      balance: 'Balance (GBP)',
      category: 'Spending Category',
    },
  }),
  P({
    id: 'revolut',
    name: 'Revolut',
    institutionId: 'revolut',
    accountType: 'current',
    dateOrder: 'YMD',
    headerSignature: ['type', 'product', 'started date', 'completed date', 'description', 'amount', 'fee', 'currency', 'state', 'balance'],
    columns: {
      date: 'Completed Date',
      time: 'Completed Date',
      transactionDate: 'Started Date',
      type: 'Type',
      description: ['Description'],
      amount: 'Amount',
      fee: 'Fee',
      currency: 'Currency',
      balance: 'Balance',
    },
    filter: { column: 'State', values: ['COMPLETED'] },
    splitBy: ['Product', 'Currency'],
  }),
  P({
    id: 'barclays',
    name: 'Barclays',
    institutionId: 'barclays',
    accountType: 'current',
    headerSignature: ['number', 'date', 'account', 'amount', 'subcategory', 'memo'],
    columns: {
      date: 'Date',
      description: ['Memo'],
      type: 'Subcategory',
      amount: 'Amount',
      accountNumber: 'Account',
    },
  }),
  P({
    id: 'chase',
    name: 'Chase UK',
    institutionId: 'chase',
    // No account type: Chase exports its current account, saver and card alike, so which one a file
    // is comes from the account you upload it to, or your choice.
    headerSignature: ['date', 'time', 'transaction type', 'transaction description', 'amount', 'currency', 'balance'],
    columns: {
      date: 'Date',
      time: 'Time',
      type: 'Transaction Type',
      description: ['Transaction Description'],
      amount: 'Amount',
      currency: 'Currency',
      balance: 'Balance',
    },
  }),
  P({
    id: 'lloyds-group',
    name: 'Lloyds / Halifax / Bank of Scotland / TSB',
    accountType: 'current',
    headerSignature: ['transaction date', 'transaction type', 'sort code', 'account number', 'transaction description', 'debit amount', 'credit amount', 'balance'],
    columns: {
      date: 'Transaction Date',
      type: 'Transaction Type',
      description: ['Transaction Description'],
      debit: 'Debit Amount',
      credit: 'Credit Amount',
      balance: 'Balance',
      accountNumber: 'Account Number',
    },
  }),
  P({
    id: 'natwest-group',
    name: 'NatWest / RBS / Ulster',
    accountType: 'current',
    headerSignature: ['date', 'type', 'description', 'value', 'balance', 'account name', 'account number'],
    columns: {
      date: 'Date',
      type: 'Type',
      description: ['Description'],
      amount: 'Value',
      balance: 'Balance',
      accountNumber: 'Account Number',
    },
  }),
  // Tide's business account export: money in and out in two columns of positive amounts, a date and
  // time in one column, its own id for each row. Only cleared rows are money that moved: any other
  // status (pending, declined) is left out, and counted among the rows skipped.
  P({
    id: 'tide',
    name: 'Tide',
    institutionId: 'tide',
    accountType: 'current',
    dateOrder: 'YMD',
    headerSignature: ['date', 'transaction id', 'transaction description', 'reference', 'paid in', 'paid out', 'transaction type', 'status'],
    columns: {
      id: 'Transaction ID',
      date: 'Date',
      time: 'Date',
      description: ['Transaction description', 'Reference'],
      reference: 'Reference',
      type: 'Transaction type',
      category: 'Category name',
      credit: 'Paid in',
      debit: 'Paid out',
    },
    filter: { column: 'Status', values: ['Cleared'] },
  }),
  P({
    id: 'nationwide-current',
    name: 'Nationwide (current account)',
    institutionId: 'nationwide',
    accountType: 'current',
    headerSignature: ['date', 'transaction type', 'description', 'paid out', 'paid in', 'balance'],
    columns: {
      date: 'Date',
      type: 'Transaction type',
      description: ['Description'],
      debit: 'Paid out',
      credit: 'Paid in',
      balance: 'Balance',
    },
  }),
  P({
    id: 'nationwide-credit-card',
    name: 'Nationwide (credit card)',
    institutionId: 'nationwide',
    accountType: 'credit_card',
    headerSignature: ['date', 'transactions', 'location', 'paid out', 'paid in'],
    columns: {
      date: 'Date',
      description: ['Transactions'],
      merchantCity: 'Location',
      debit: 'Paid out',
      credit: 'Paid in',
    },
  }),
  P({
    id: 'amex',
    name: 'American Express',
    institutionId: 'amex',
    accountType: 'credit_card',
    amountSign: 'inverted',
    headerSignature: ['date', 'description', 'amount', 'appears on your statement as', 'reference'],
    columns: {
      date: 'Date',
      description: ['Description'],
      amount: 'Amount',
      id: 'Reference',
      reference: 'Appears On Your Statement As',
      category: 'Category',
      merchantAddress: 'Address',
      merchantCity: 'Town/City',
      merchantPostcode: 'Postcode',
      merchantCountry: 'Country',
    },
  }),
  P({
    id: 'aqua',
    name: 'Aqua',
    institutionId: 'aqua',
    accountType: 'credit_card',
    amountSign: 'inverted',
    headerSignature: ['date', 'description', 'note', 'amount(gbp)'],
    columns: {
      date: 'Date',
      description: ['Description'],
      // What the statement shows ("TESCO STORES 3297  LONDON  GBR"), blank on payments.
      reference: 'Note',
      amount: 'Amount(GBP)',
    },
  }),
  P({
    id: 'tesco-bank-card',
    name: 'Tesco Bank (credit card)',
    institutionId: 'tesco-bank',
    accountType: 'credit_card',
    headerSignature: ['transaction date', 'posting date', 'billing amount', 'merchant', 'debit/credit flag'],
    columns: {
      date: 'Posting Date',
      transactionDate: 'Transaction Date',
      // The name is cut at 25 characters and runs on into the city ("DIRECT DEBIT PAYMENT - TH",
      // "ANK YOU"): the city stays with the merchant's place, as the statement prints it apart.
      description: ['Merchant'],
      amount: 'Billing Amount',
      merchantCity: 'Merchant City',
      merchantPostcode: 'Merchant Postal Code',
      reference: 'Reference Number',
    },
    // The flag says which way the money went: payments to the card are "-£9.99" and "Credit",
    // purchases "Debit". The sign in the file is the bank's, turned over where there is no flag.
    amountSign: 'inverted',
    negativeWhen: { column: 'Debit/Credit Flag', values: ['Debit'] },
    positiveWhen: { column: 'Debit/Credit Flag', values: ['Credit'] },
  }),
  // Virgin Money's credit card export: Tesco Bank's columns, but for "Merchant State" where Tesco has
  // "Merchant County", and the same flag for which way the money went.
  P({
    id: 'virgin-money-card',
    name: 'Virgin Money (credit card)',
    institutionId: 'virgin-money',
    accountType: 'credit_card',
    headerSignature: ['transaction date', 'posting date', 'billing amount', 'merchant', 'merchant state', 'debit/credit flag'],
    columns: {
      date: 'Posting Date',
      transactionDate: 'Transaction Date',
      description: ['Merchant'],
      amount: 'Billing Amount',
      merchantCity: 'Merchant City',
      merchantPostcode: 'Merchant Postal Code',
      reference: 'Reference Number',
    },
    amountSign: 'inverted',
    negativeWhen: { column: 'Debit/Credit Flag', values: ['Debit'] },
    positiveWhen: { column: 'Debit/Credit Flag', values: ['Credit'] },
  }),
  // The banks' "midata" export (Santander's semicolon-separated file, among others): a year of a
  // current account in columns every bank shares, with one signed amount column headed
  // "Debit/Credit". It names no bank, and masks who some payments were with ("****").
  P({
    id: 'midata',
    name: 'Midata',
    accountType: 'current',
    headerSignature: ['date', 'type', 'merchant/description', 'debit/credit', 'balance'],
    columns: { date: 'Date', type: 'Type', description: ['Merchant/Description'], amount: 'Debit/Credit', balance: 'Balance' },
  }),
  // Wise's balance statement: one file can hold several currencies, each an account of its own
  // (./csv.ts splits any file that names more than one). "Amount" is what left or reached the
  // balance, its fee included; the exchange columns are of a conversion.
  P({
    id: 'wise',
    name: 'Wise',
    institutionId: 'wise',
    accountType: 'current',
    headerSignature: ['transferwise id', 'date', 'amount', 'currency', 'description', 'payment reference', 'running balance'],
    columns: {
      id: 'TransferWise ID',
      date: 'Date',
      description: ['Description'],
      reference: 'Payment Reference',
      amount: 'Amount',
      currency: 'Currency',
      balance: 'Running Balance',
      payee: 'Merchant',
      time: 'Date Time',
    },
  }),
  // Capital on Tap's card export: purchases positive, repayments negative. The day it cleared is the
  // date, as for the other cards (Tesco Bank's posting date); the day it was authorised is kept beside
  // it. "Card Ending" is the card's last 4 digits; the cardholder's name stays only in the row as read.
  P({
    id: 'capital-on-tap',
    name: 'Capital on Tap',
    institutionId: 'capital-on-tap',
    accountType: 'credit_card',
    amountSign: 'inverted',
    headerSignature: ['clearance date', 'authorisation date', 'description', 'amount', 'original amount', 'original currency', 'merchant name', 'card ending', 'transaction type'],
    columns: {
      date: 'Clearance Date',
      transactionDate: 'Authorisation Date',
      description: ['Description'],
      payee: 'Merchant Name',
      amount: 'Amount',
      localAmount: 'Original Amount',
      localCurrency: 'Original Currency',
      type: 'Transaction Type',
      category: 'Category',
      accountNumber: 'Card Ending',
    },
  }),
  P({
    id: 'paypal-credit',
    name: 'PayPal Credit',
    institutionId: 'paypal-credit',
    accountType: 'credit_card',
    // Purchases positive ("£3.49"), payments to the card negative ("-£3.49").
    amountSign: 'inverted',
    headerSignature: ['date', 'id', 'amount', 'description'],
    columns: { date: 'date', description: ['description'], amount: 'amount', id: 'id' },
  }),
  // Trading 212 (Invest and Stocks ISA export alike, so no account type: the account is the one you
  // upload it to, or the only Trading 212 one). "Total" is the cash moved, fees and tax included.
  // A stock split's close and open rows each carry the holding's value but move no cash.
  P({
    id: 'trading-212',
    name: 'Trading 212',
    institutionId: 'trading-212',
    dateOrder: 'YMD',
    headerSignature: ['action', 'time', 'isin', 'ticker', 'name', 'total'],
    columns: { ...T212_COLUMNS, date: 'Time', time: 'Time' },
    negativeWhen: T212_MONEY_OUT,
    skipDescriptions: T212_NO_CASH,
  }),
  // Its current layout: times in UTC ("Time (UTC)"), notes, withholding tax, stamp duty and
  // conversion fee columns; withdrawals already negative.
  P({
    id: 'trading-212-utc',
    name: 'Trading 212',
    institutionId: 'trading-212',
    dateOrder: 'YMD',
    timeZone: 'UTC',
    headerSignature: ['action', 'time (utc)', 'isin', 'ticker', 'name', 'total'],
    columns: { ...T212_COLUMNS, date: 'Time (UTC)', time: 'Time (UTC)' },
    negativeWhen: T212_MONEY_OUT,
    skipDescriptions: T212_NO_CASH,
  }),
  P({
    id: 'hsbc',
    name: 'HSBC (no header row)',
    institutionId: 'hsbc',
    accountType: 'current',
    headerSignature: ['date', 'description', 'amount'],
    headerless: ['Date', 'Description', 'Amount'],
    columns: { date: 'Date', description: ['Description'], amount: 'Amount' },
  }),
  P({
    id: 'date-description-amount',
    name: 'Date / Description / Amount (first direct and others)',
    headerSignature: ['date', 'description', 'amount'],
    // Any bank's, here or abroad: day first or month first is told from the whole file (./csv.ts).
    dateOrder: 'auto',
    // A balance after each row, and a currency, when the file has them.
    columns: { date: 'Date', description: ['Description'], amount: 'Amount', balance: 'Balance', currency: 'Currency' },
  }),
];
