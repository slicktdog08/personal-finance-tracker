/** The id of a debt's card on /debts. Linking to `/debts#<this>` opens its form to change the minimum. */
export function debtMinimumHash(accountId: number) {
  return `debt-${accountId}`;
}

/** Where to send someone who wants to change a debt's minimum payment. */
export const debtMinimumHref = (accountId: number) => `/debts#${debtMinimumHash(accountId)}`;
