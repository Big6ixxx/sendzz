'use server';

import { isSignedInAccountBlocked } from '@/lib/auth/session';

export async function myAccountBlocked(accessToken?: string): Promise<boolean> {
  return isSignedInAccountBlocked(accessToken);
}
