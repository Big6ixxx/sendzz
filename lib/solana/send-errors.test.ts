import { describe, expect, it } from 'vitest';
import { broadcastRefused } from './send-errors';

describe('broadcastRefused', () => {
  it('is certain about a simulation failure', () => {
    expect(broadcastRefused(new Error('x'), 'Transaction simulation failed: custom program error')).toBe(true);
    expect(broadcastRefused({ logs: ['Program log: boom'] }, 'boom')).toBe(true);
  });

  it('is certain about a known rejection, but not a duplicate broadcast', () => {
    expect(broadcastRefused(new Error('x'), 'Blockhash not found')).toBe(true);
    expect(broadcastRefused(new Error('x'), 'This transaction has already been processed')).toBe(false);
  });

  it('is certain when the RPC could not accept the bytes', () => {
    expect(broadcastRefused(new Error('x'), 'failed to send transaction: failed to verify transaction signature')).toBe(true);
    expect(broadcastRefused(new Error('x'), 'failed to send transaction: Transaction too large: 1300 > 1232')).toBe(true);
  });

  it('treats a generic RPC error as possibly sent', () => {
    const rpcError = Object.assign(new Error('x'), { name: 'SendTransactionError' });
    expect(broadcastRefused(rpcError, 'failed to send transaction: Internal error')).toBe(false);
    expect(broadcastRefused(new Error('x'), 'failed to send transaction: -32603 upstream request timeout')).toBe(false);
  });

  it('treats a transport failure as possibly sent', () => {
    expect(broadcastRefused(new TypeError('fetch failed'), 'fetch failed')).toBe(false);
    expect(broadcastRefused(new Error('429'), '429 Too Many Requests')).toBe(false);
  });
});
