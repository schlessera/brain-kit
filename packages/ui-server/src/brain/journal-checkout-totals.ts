/**
 * What an active turn changed in its checkouts, kept as running totals, so an
 * observation pays only for what it changed (#4446). A path counts once,
 * however many receipts and observations name it.
 */
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { BRAIN_WORKSPACES_DIR } from "@schlessera/brain-common/internal/worker-areas";

/** One readable receipt: its checkout, and its changed paths relative to that. */
interface ReceiptPaths {
  checkout: string;
  paths: readonly string[];
}

export class JournalCheckoutTotals {
  /** Bytes of the observed files, each at the largest size it had. */
  observedBytes = 0;
  workspacePaths = 0;
  /** Paths the readable receipts list. Two checkouts may list the same one. */
  receiptPaths = 0;
  private readonly named = new Map<string, number>();
  private readonly sizes = new Map<string, number>();
  private readonly receipts = new Map<string, string[]>();
  /** Checkouts whose stored receipt is newer than these totals; undefined is every one. */
  private stale: Set<string> | undefined;

  get changedPaths(): number {
    return this.named.size;
  }

  /** A change seen in a covered checkout. `bytes` is absent unless a file is there now. */
  observe(path: string, bytes?: number): void {
    // Never taken back: a path stays changed however often it is seen.
    this.name(path, 1);
    if (bytes === undefined) return;
    const largest = this.sizes.get(path) ?? 0;
    if (bytes > largest) this.observedBytes += bytes - largest;
    this.sizes.set(path, Math.max(largest, bytes));
  }

  /** The stored receipt of `checkout`, or of every checkout, may have changed. */
  invalidate(checkout?: string): void {
    if (checkout === undefined) this.stale = undefined;
    else this.stale?.add(checkout);
  }

  /** Reads the receipts that changed since the last call, and no others. */
  refresh(read: (checkout: string | null) => readonly ReceiptPaths[]): void {
    const stale = this.stale ?? new Set(this.receipts.keys());
    const changed =
      this.stale === undefined ? read(null) : [...stale].flatMap((checkout) => read(checkout));
    for (const checkout of stale) this.replace(checkout, []);
    for (const receipt of changed)
      this.replace(
        receipt.checkout,
        receipt.paths.map((path) => `${receipt.checkout.replace(/\/$/, "")}/${path}`),
      );
    this.stale = new Set();
  }

  private replace(checkout: string, paths: string[]): void {
    const earlier = this.receipts.get(checkout) ?? [];
    for (const path of paths) this.name(path, 1);
    for (const path of earlier) this.name(path, -1);
    this.receiptPaths += paths.length - earlier.length;
    if (paths.length) this.receipts.set(checkout, paths);
    else this.receipts.delete(checkout);
  }

  private name(path: string, by: number): void {
    const before = this.named.get(path) ?? 0,
      after = before + by;
    if (after) this.named.set(path, after);
    else this.named.delete(path);
    if (!before === !after) return;
    if (isWithin(BRAIN_WORKSPACES_DIR, path)) this.workspacePaths += by;
  }
}
