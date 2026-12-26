/**
 * Rejection listening for a BATCH of gen-3 build writes.
 *
 * A gen-3 unit answers a write only to refuse it (0x64 [echoed fn] [code]), so
 * the build used to wait a full window after EVERY write. The 0x64 names the
 * function, not the cell or block, so a batch cannot say WHICH write was
 * refused. The callers therefore pair one listener over the whole batch with a
 * state read-back, and send whatever did not land again one write at a time,
 * where a refusal is attributable (applyBuild.ts).
 */
import type { DispatchCtx } from '@mcp-midi-control/core/protocol-generic/types.js';
import type { ModernFractalCodec } from 'fractal-midi/gen3/axe-fx-iii';

export interface Rejection { resultCode: number; description?: string }

/** 0x64 code 0 / 2 on a build write: ambiguous (placed / no-op acks), the read-back judges. */
export const isAmbiguousCode = (r: Rejection): boolean => r.resultCode === 0 || r.resultCode === 2;

export interface RejectionBatch {
  /** Every unambiguous refusal heard so far. */
  hard: () => Rejection[];
  close: () => void;
}

/** Listen for 0x64 answers to any of `fns` until `close()`. Open it BEFORE the first send. */
export function openRejectionBatch(ctx: DispatchCtx, codec: ModernFractalCodec, fns: readonly number[]): RejectionBatch {
  const answers: Rejection[] = [];
  const unsubscribe = ctx.conn.onMessage((b) => {
    if (!fns.some((fn) => codec.isMultipurposeResponse(b, fn))) return;
    const { resultCode } = codec.parseMultipurposeResponse(b);
    answers.push({ resultCode, description: codec.describeMultipurposeResultCode(resultCode) });
  });
  return {
    hard: () => answers.filter((r) => !isAmbiguousCode(r)),
    close: () => { unsubscribe(); },
  };
}
