import { utils } from '@actual-app/api';
import type { TrueLayerTransaction } from './clients/truelayer.js';
import type { ActualTransaction } from './clients/actual.js';

export type { ActualTransaction };

/**
 * The ID used as Actual's `imported_id`.
 *
 * TrueLayer's `transaction_id` can change when a bank amends a transaction
 * (FX settlement, adjustments, fraud checks), and Actual skips its fuzzy
 * matching when both sides have an imported_id, so a changed ID becomes a
 * duplicate. `normalised_provider_transaction_id` is documented as not subject
 * to change, so prefer it and fall back when the provider doesn't supply it.
 */
export function importedIdFor(t: TrueLayerTransaction): string {
  const stable = t.normalised_provider_transaction_id?.trim();
  return stable ? stable : t.transaction_id;
}

export interface ExistingImport {
  id: string;
  imported_id?: string | null;
  /** 'YYYY-MM-DD' */
  date?: string;
  /** Integer pence, signed as stored in Actual. */
  amount?: number;
}

export interface ImportedIdMigration {
  /** Actual transaction id to update. */
  id: string;
  /** New imported_id (the stable ID). */
  imported_id: string;
}

export interface ImportedIdMigrationOptions {
  /** Card amounts are negated in Actual, see `mapTransaction`. */
  isCard?: boolean;
  /**
   * Inclusive date range the incoming transactions were fetched for. Enables
   * matching of re-issued transactions; without it only exact IDs are matched.
   */
  window?: { from: string; to: string };
}

/** TrueLayer's own `transaction_id` format (a 32-character hex string). */
const TRUELAYER_ID = /^[0-9a-f]{32}$/i;

/** How far a transaction's date may move when the bank re-issues it. */
const REISSUE_MAX_DAYS = 3;

function daysBetween(a: string, b: string): number {
  return Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;
}

/**
 * Plan in-place updates so transactions already in Actual under a TrueLayer
 * `transaction_id` are moved to the stable ID before importing. Without this
 * they would be imported a second time.
 *
 * Only incoming transactions that have a stable ID which no existing row uses
 * are considered. Each existing row is migrated at most once, and is found by:
 *
 * 1. The incoming `transaction_id`.
 * 2. Failing that, the same amount on a nearby date. Some banks first return a
 *    transaction without a stable ID, then replace it with one that has a
 *    stable ID *and* a new `transaction_id`, so no ID links the two. The old
 *    row must be under a TrueLayer ID and inside the fetched window, yet absent
 *    from the incoming transactions: the bank has stopped returning it.
 */
export function planImportedIdMigrations(
  txns: TrueLayerTransaction[],
  existing: ExistingImport[],
  { isCard = false, window }: ImportedIdMigrationOptions = {}
): ImportedIdMigration[] {
  const rowByImportedId = new Map<string, string>();
  for (const row of existing) {
    if (row.imported_id) rowByImportedId.set(row.imported_id, row.id);
  }

  const migrated = new Set<string>();
  const plan: ImportedIdMigration[] = [];
  const unmatched = new Map<string, TrueLayerTransaction>();
  for (const t of txns) {
    const stable = importedIdFor(t);
    if (stable === t.transaction_id) continue; // no stable ID, nothing to move
    if (rowByImportedId.has(stable)) continue; // already on the stable ID
    const rowId = rowByImportedId.get(t.transaction_id);
    if (!rowId || migrated.has(rowId)) {
      unmatched.set(stable, t);
      continue;
    }
    plan.push({ id: rowId, imported_id: stable });
    migrated.add(rowId);
    rowByImportedId.delete(t.transaction_id);
    rowByImportedId.set(stable, rowId);
  }
  if (!window || unmatched.size === 0) return plan;

  const incomingIds = new Set(txns.flatMap((t) => [t.transaction_id, importedIdFor(t)]));
  const replaced = existing.filter(
    (row) =>
      !migrated.has(row.id) &&
      row.imported_id &&
      TRUELAYER_ID.test(row.imported_id) &&
      !incomingIds.has(row.imported_id) &&
      row.date !== undefined &&
      row.date >= window.from &&
      row.date <= window.to
  );

  // Closest dates first, so repeat purchases of the same amount pair up correctly.
  const candidates = [...unmatched].flatMap(([stable, t]) => {
    const { amount, date } = mapTransaction(t, isCard);
    return replaced
      .filter((row) => row.amount === amount)
      .map((row) => ({ row, stable, days: daysBetween(row.date!, date) }))
      .filter((c) => c.days <= REISSUE_MAX_DAYS);
  });
  candidates.sort((a, b) => a.days - b.days);
  for (const { row, stable } of candidates) {
    if (migrated.has(row.id) || !unmatched.has(stable)) continue;
    plan.push({ id: row.id, imported_id: stable });
    migrated.add(row.id);
    unmatched.delete(stable);
  }
  return plan;
}

export function mapTransaction(t: TrueLayerTransaction, isCard = false): ActualTransaction {
  // Extract date portion from ISO 8601 timestamp
  const date = t.timestamp.split('T')[0];

  // TrueLayer returns card purchases as positive amounts (charges to the card),
  // but Actual expects negative amounts for a credit card account (increasing liability).
  const rawAmount = isCard ? -t.amount : t.amount;
  const amount = utils.amountToInteger(rawAmount);

  // Prefer merchant_name, fall back to description
  const payee_name = t.merchant_name ?? t.description;

  // Status is 'booked' | 'pending' when present; anything else counts as cleared.
  const cleared = t.status === undefined ? true : t.status === 'booked';

  return {
    date,
    amount,
    payee_name,
    notes: t.description,
    imported_id: importedIdFor(t),
    cleared,
  };
}
