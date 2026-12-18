// Shared idempotency decision. Call only inside the same Durable transaction
// that owns the receipt and admits the submission; scopes and fingerprint
// formats remain the caller's responsibility.
export class RequestConflict extends Error {}
export async function admitWithReceipt<T>(fingerprint: string, previousFingerprint: string, previous: T | undefined,
  create: () => Promise<T>, save: (value: T) => void, conflictMessage: string): Promise<T> {
  if (previous !== undefined) {
    if (previousFingerprint !== fingerprint) throw new RequestConflict(conflictMessage);
    return previous;
  }
  const value=await create();
  save(value);
  return value;
}
