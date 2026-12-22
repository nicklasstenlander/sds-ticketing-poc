// "Få biljetter kvar" visas från och med 75% sålda (önskemål 2026-11-09,
// tidigare under 10% kvar). En enda regel för /evenemang, köpsidan (via
// src/lib/lowStock.ts) och appen (app-events).
export const LOW_STOCK_SOLD_SHARE = 0.75

export function isLowStock(capacity: number, sold: number): boolean {
  if (capacity <= 0) return false
  return sold / capacity >= LOW_STOCK_SOLD_SHARE
}
