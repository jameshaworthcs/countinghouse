import { expect, it } from 'vitest';
import { parseSantanderTxt } from '../src/server/ingest/santander';

it('uses newest first when a payment and refund fit either order on the same day', () => {
  const [account] = parseSantanderTxt(`From: 03/04/2026 to 03/04/2026
Date: 03/04/2026
Description: Refund
Amount: 10
Balance: 100
Date: 03/04/2026
Description: Purchase
Amount: -10
Balance: 90`).accounts;
  expect(account).toMatchObject({
    openingBalance: 100,
    closingBalance: 100,
    transactions: [{ amount: -10 }, { amount: 10 }],
  });
});
