import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase/adminClient', () => ({ supabaseAdmin: {} }));

import { RENT_HISTORY_TRUSTED_MS, RENT_RESERVATION_STALE_MS, rentVerdict, type RentRecord } from './rent-once';

const NOW = Date.parse('2026-12-08T12:00:00Z');
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const never = vi.fn(async () => 'missing' as const);

describe('rentVerdict', () => {
  it('never pays for an account it already opened', async () => {
    const rec: RentRecord = { status: 'paid', signature: 'sig', reserved_at: at(RENT_RESERVATION_STALE_MS * 10) };
    expect(await rentVerdict(rec, NOW, never)).toBe('used');
  });

  it('takes a released reservation', async () => {
    const rec: RentRecord = { status: 'released', signature: null, reserved_at: at(1000) };
    expect(await rentVerdict(rec, NOW, never)).toBe('take');
  });

  it('reports a fresh reservation as busy, not used', async () => {
    const rec: RentRecord = { status: 'reserved', signature: null, reserved_at: at(1000) };
    expect(await rentVerdict(rec, NOW, never)).toBe('busy');
  });

  it('settles a fresh reservation whose transaction already landed as paid', async () => {
    const landed = vi.fn(async () => 'landed' as const);
    const rec: RentRecord = { status: 'reserved', signature: 'sig', reserved_at: at(1000) };
    expect(await rentVerdict(rec, NOW, landed)).toBe('paid');
  });

  it('settles a stale reservation whose transaction landed as paid', async () => {
    const landed = vi.fn(async () => 'landed' as const);
    const rec: RentRecord = { status: 'reserved', signature: 'sig', reserved_at: at(RENT_RESERVATION_STALE_MS + 1) };
    expect(await rentVerdict(rec, NOW, landed)).toBe('paid');
    expect(landed).toHaveBeenCalledWith('sig');
  });

  it('takes a stale reservation whose transaction never landed', async () => {
    const rec: RentRecord = { status: 'reserved', signature: 'sig', reserved_at: at(RENT_RESERVATION_STALE_MS + 1) };
    expect(await rentVerdict(rec, NOW, never)).toBe('take');
  });

  it('asks again later when the landing cannot be read right now', async () => {
    const unknown = vi.fn(async () => 'unknown' as const);
    const rec: RentRecord = { status: 'reserved', signature: 'sig', reserved_at: at(RENT_RESERVATION_STALE_MS + 1) };
    expect(await rentVerdict(rec, NOW, unknown)).toBe('retry');
  });

  it('takes a fresh reservation whose transaction already failed', async () => {
    const rec: RentRecord = { status: 'reserved', signature: 'sig', reserved_at: at(1000) };
    expect(await rentVerdict(rec, NOW, never)).toBe('take');
  });

  it('takes a stale reservation the chain has no record of while its history is still held', async () => {
    const absent = vi.fn(async () => 'absent' as const);
    const rec: RentRecord = { status: 'reserved', signature: 'sig', reserved_at: at(RENT_RESERVATION_STALE_MS + 1) };
    expect(await rentVerdict(rec, NOW, absent)).toBe('take');
  });

  it('refuses an old reservation the chain has no record of, since that history may be pruned', async () => {
    const absent = vi.fn(async () => 'absent' as const);
    const rec: RentRecord = { status: 'reserved', signature: 'sig', reserved_at: at(RENT_HISTORY_TRUSTED_MS + 1) };
    expect(await rentVerdict(rec, NOW, absent)).toBe('unknown');
  });

  it('takes a stale reservation that never got as far as a signature', async () => {
    const landed = vi.fn(async () => 'landed' as const);
    const rec: RentRecord = { status: 'reserved', signature: null, reserved_at: at(RENT_RESERVATION_STALE_MS + 1) };
    expect(await rentVerdict(rec, NOW, landed)).toBe('take');
    expect(landed).not.toHaveBeenCalled();
  });
});
