/**
 * Format an Rs amount for order UI. Kept in lib (not the component)
 * so the card, the form and the banner render totals identically.
 */
export function formatOrderTotal(amountRs: number): string {
  return `Rs ${amountRs.toLocaleString('en-PK')}`
}
