import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Every export of lib/supabase/admin.ts is a server action: a POST endpoint anyone can call
 * from a script once they know its id. So each one must prove the caller is an admin before it
 * reads or writes anything. Only checkIsAdmin, which answers that question, is exempt.
 */
describe('admin server actions', () => {
  const source = readFileSync(new URL('./admin.ts', import.meta.url), 'utf8');
  const actions = [...source.matchAll(/^export async function (\w+)\(/gm)].map((m) => m[1]!);

  it('includes the blocklist actions', () => {
    expect(actions).toEqual(expect.arrayContaining(['getBlocklist', 'blockEmailOrDomain', 'unblockEntry']));
  });

  it.each(actions.filter((a) => a !== 'checkIsAdmin'))('%s checks for an admin first', (name) => {
    // The first thing the function waits on. A signature holds no `await`, so this is the
    // first statement that does any work.
    const start = source.indexOf(`export async function ${name}(`);
    const firstAwait = source.slice(start).match(/await [^;]+;/)?.[0];
    expect(firstAwait).toMatch(/^await requireAdmin\(accessToken\);$/);
  });
});
