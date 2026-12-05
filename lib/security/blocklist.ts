import { supabaseAdmin } from '@/lib/supabase/adminClient';

/**
 * Blocked emails and domains (migration 068), checked in getVerifiedIdentity. A domain also
 * blocks its subdomains. Cached per server instance for a minute to keep egress down.
 */

interface Entry { kind: 'email' | 'domain'; value: string }

export const BLOCKED_RECIPIENT_MESSAGE =
  "This recipient's email or domain is temporarily suspended, so it can't receive transfers.";

const REFRESH_MS = 60_000;
let cached: { at: number; entries: Entry[] } | null = null;
let loading: Promise<Entry[]> | null = null;
// Bumped by forgetBlocklist, so a read that started before an admin's change is not cached.
let generation = 0;

const PAGE = 1000;

/** Every active block, paged by id until an empty page, so a row cap never drops any. */
async function load(): Promise<Entry[]> {
  const entries: Entry[] = [];
  let after: string | null = null;
  for (;;) {
    let q = supabaseAdmin.from('blocklist').select('id, kind, value').is('unblocked_at', null);
    if (after) q = q.gt('id', after);
    const { data, error } = await q.order('id').limit(PAGE);
    if (error) throw new Error(error.message);
    if (!data?.length) return entries;
    entries.push(...data.map((r) => ({ kind: r.kind, value: r.value })));
    after = data[data.length - 1]!.id;
  }
}

async function activeEntries(): Promise<Entry[]> {
  if (cached && Date.now() - cached.at < REFRESH_MS) return cached.entries;
  if (loading) return loading;
  const started = generation;
  const read = load()
    .then((entries) => {
      if (started === generation) cached = { at: Date.now(), entries };
      return entries;
    })
    .catch((err) => {
      // Fail open rather than lock everyone out, keeping the last copy and retrying in a minute
      // rather than on every request.
      console.error('[Blocklist] could not read the blocklist; using the last copy:', (err as Error).message);
      const entries = cached?.entries ?? [];
      if (started === generation) cached = { at: Date.now(), entries };
      return entries;
    })
    .finally(() => {
      if (loading === read) loading = null;
    });
  loading = read;
  return read;
}

export function forgetBlocklist(): void {
  generation++;
  cached = null;
  loading = null;
}

function domainOf(email: string): string {
  return email.slice(email.lastIndexOf('@') + 1);
}

/** Gmail ignores dots and treats googlemail.com as gmail.com. */
function canonical(email: string): string {
  const domain = domainOf(email);
  let local = email.slice(0, email.lastIndexOf('@'));
  if (domain === 'gmail.com' || domain === 'googlemail.com') local = local.replace(/\./g, '');
  return `${local}@${domain === 'googlemail.com' ? 'gmail.com' : domain}`;
}

/**
 * `email` must be lowercased. An email entry also covers "+tag" aliases of itself, unless the
 * admin typed a tag, in which case only that exact address is blocked.
 */
export function entryCovers(entry: Entry, email: string): boolean {
  if (entry.kind === 'email') {
    const blocked = canonical(entry.value);
    const candidate = canonical(email);
    if (blocked.split('@')[0]!.includes('+')) return blocked === candidate;
    return blocked === candidate.replace(/\+[^@]*@/, '@');
  }
  const domain = domainOf(email);
  return domain === entry.value || domain.endsWith(`.${entry.value}`);
}

export async function isEmailBlocked(email: string): Promise<boolean> {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return false;
  return (await activeEntries()).some((e) => entryCovers(e, normalized));
}

const DOMAIN = /^(?=.{3,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const EMAIL = /^[^\s@]+@[^\s@]+$/;

/** "someone@site.com" is an email entry; "site.com" or "@site.com" a domain. */
export function parseBlockValue(input: string): Entry | null {
  const v = input.trim().toLowerCase();
  if (EMAIL.test(v)) return DOMAIN.test(domainOf(v)) ? { kind: 'email', value: v } : null;
  const domain = v.replace(/^@/, '');
  return DOMAIN.test(domain) ? { kind: 'domain', value: domain } : null;
}
