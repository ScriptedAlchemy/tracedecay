import { createHash } from 'node:crypto';
import type { DeliveryReceipt } from './contracts.ts';

/** Prefixed like the native automation digests. */
export const sha256 = (value: string | Uint8Array) => 'sha256:' + createHash('sha256').update(value).digest('hex');

export const framed = (value: string) => Buffer.byteLength(value) + ':' + value;

/**
 * Payload-free identity of a delivery effect. The framing matches the native
 * automation receipt so either runtime derives the same manifest digest for
 * the same run, task, target and content.
 */
export function deliveryReceipt(input: {
  readonly runId: string;
  readonly taskKey: string;
  readonly disposition: DeliveryReceipt['disposition'];
  readonly targetDigest: string;
  readonly contentDigest: string;
}): DeliveryReceipt {
  const identity = input.disposition === 'file-delivered'
    ? `file:${input.targetDigest}:${input.contentDigest}`
    : `indeterminate:file:${input.targetDigest}:${input.contentDigest}`;
  return {
    disposition: input.disposition,
    targetDigest: input.targetDigest,
    contentDigest: input.contentDigest,
    manifestDigest: sha256(framed(input.runId) + framed(input.taskKey) + framed(identity)),
  };
}
