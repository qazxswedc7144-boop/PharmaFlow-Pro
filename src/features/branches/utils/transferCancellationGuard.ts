export type CancellationLock = { current: string | null };

export interface ExecuteTransferCancellationOptions {
  transferId: string;
  lock: CancellationLock;
  setUpdatingTransferId: (id: string | null) => void;
  updateStatus: (id: string, status: 'CANCELLED') => Promise<boolean>;
  onSuccess: () => void;
}

export async function executeTransferCancellation({
  transferId,
  lock,
  setUpdatingTransferId,
  updateStatus,
  onSuccess,
}: ExecuteTransferCancellationOptions): Promise<boolean> {
  if (!transferId || lock.current !== null) return false;
  lock.current = transferId;
  setUpdatingTransferId(transferId);
  try {
    const succeeded = await updateStatus(transferId, 'CANCELLED');
    if (succeeded) onSuccess();
    return succeeded;
  } finally {
    lock.current = null;
    setUpdatingTransferId(null);
  }
}
