import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
const db = vi.hoisted(() => ({
  result: { data: [] as unknown[], error: null as unknown },
  reads: 0,
  gate: null as Promise<void> | null,
}));
vi.mock('@/lib/supabase/adminClient', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mimics Supabase's chainable builder
  const q: any = {
    select: () => q,
    is: () => q,
    gt: () => {
      q.paged = true;
      return q;
    },
    order: () => q,
    // One page of results, then an empty page.
    limit: async () => {
      if (q.paged) {
        q.paged = false;
        return { data: [], error: null };
      }
      db.reads++;
      const result = db.result;
      if (db.gate) await db.gate;
      return result;
    },
  };
  return { supabaseAdmin: { from: () => q } };
});

const { entryCovers, forgetBlocklist, isEmailBlocked, parseBlockValue } = await import('./blocklist');

describe('blocklist', () => {
  it('reads what an admin typed as an email or a domain', () => {
    expect(parseBlockValue(' Euploading.com ')).toEqual({ kind: 'domain', value: 'euploading.com' });
    expect(parseBlockValue('@euploading.com')).toEqual({ kind: 'domain', value: 'euploading.com' });
    expect(parseBlockValue('Artx@EUploading.com')).toEqual({ kind: 'email', value: 'artx@euploading.com' });
    for (const bad of ['', 'euploading', 'a@b', 'not a domain.com', '@']) expect(parseBlockValue(bad), bad).toBeNull();
  });

  it('blocks a domain and its subdomains, but not lookalikes', () => {
    const d = { kind: 'domain' as const, value: 'euploading.com' };
    expect(entryCovers(d, 'x@euploading.com')).toBe(true);
    expect(entryCovers(d, 'x@mail.euploading.com')).toBe(true);
    expect(entryCovers(d, 'x@noteuploading.com')).toBe(false);
    expect(entryCovers({ kind: 'email', value: 'a@b.com' }, 'c@b.com')).toBe(false);
  });

  it('blocks aliases of a blocked mailbox', () => {
    const e = { kind: 'email' as const, value: 'bad@gmail.com' };
    for (const alias of ['bad+1@gmail.com', 'b.a.d@gmail.com', 'bad@googlemail.com']) expect(entryCovers(e, alias), alias).toBe(true);
    expect(entryCovers({ kind: 'email', value: 'bad@site.com' }, 'bad+x@site.com')).toBe(true);
    expect(entryCovers({ kind: 'email', value: 'b.ad@site.com' }, 'bad@site.com')).toBe(false);
    // A tagged entry blocks that address only, not the base mailbox or other tags.
    const tagged = { kind: 'email' as const, value: 'sales+partner@corp.com' };
    expect(entryCovers(tagged, 'sales+partner@corp.com')).toBe(true);
    expect(entryCovers(tagged, 'sales@corp.com')).toBe(false);
    expect(entryCovers(tagged, 'sales+other@corp.com')).toBe(false);
  });

  it('checks case-insensitively and reads the list once a minute, not per request', async () => {
    forgetBlocklist();
    db.reads = 0;
    db.result = { data: [{ id: '1', kind: 'domain', value: 'euploading.com' }], error: null };
    expect(await isEmailBlocked('ARTX@EUPLOADING.COM')).toBe(true);
    expect(await isEmailBlocked('  Artx@EuPloading.Com ')).toBe(true);
    expect(await isEmailBlocked('x@Mail.EUPLOADING.com')).toBe(true);
    expect(await isEmailBlocked('someone@gmail.com')).toBe(false);
    expect(db.reads).toBe(1);
  });

  it('lets everyone through when the list cannot be read, rather than lock the app', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    forgetBlocklist();
    db.result = { data: [], error: { message: 'relation "blocklist" does not exist' } };
    expect(await isEmailBlocked('x@euploading.com')).toBe(false);
  });
});

describe('blocked recipient message', () => {
  it('reaches the sender as written, through the app error filter', async () => {
    const { BLOCKED_RECIPIENT_MESSAGE } = await import('./blocklist');
    const { parseAppError } = await import('@/lib/errors/appErrors');
    expect(parseAppError(new Error(BLOCKED_RECIPIENT_MESSAGE))).toBe(BLOCKED_RECIPIENT_MESSAGE);
    expect(BLOCKED_RECIPIENT_MESSAGE).not.toMatch(/—/);
  });
});

describe('blocklist cache', () => {
  it('does not let a read that started before a change overwrite it', async () => {
    forgetBlocklist();
    let release!: () => void;
    db.gate = new Promise<void>((r) => (release = r));
    db.result = { data: [], error: null };
    const stale = isEmailBlocked('x@spam.com');

    forgetBlocklist();
    db.gate = null;
    db.result = { data: [{ id: '1', kind: 'domain', value: 'spam.com' }], error: null };
    release();
    await stale;

    expect(await isEmailBlocked('x@spam.com')).toBe(true);
  });
});
