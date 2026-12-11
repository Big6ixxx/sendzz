import { describe, expect, it, vi } from 'vitest';

vi.mock('./report', () => ({ reportClientError: () => undefined }));
vi.spyOn(console, 'error').mockImplementation(() => undefined);

import { friendlyErrorMessage, classifyAppError, isGasPolicyLimit } from './appErrors';

const category = (raw: string) => classifyAppError(new Error(raw)).category;

describe('Solana error categories', () => {
  it('reads an expired blockhash as safe to retry', () => {
    expect(category('Transaction simulation failed: Blockhash not found')).toBe('blockhash_expired');
    expect(
      category('Signature 5x… has expired: block height exceeded.'),
    ).toBe('blockhash_expired');
    expect(category('[blockhash_expired] This transfer took too long')).toBe('blockhash_expired');
  });

  it("reads SPL Token's error 1 as the user's balance", () => {
    expect(
      category('failed to send transaction: Transaction simulation failed: Error processing Instruction 1: custom program error: 0x1'),
    ).toBe('insufficient_funds');
    expect(category('{"InstructionError":[1,{"Custom":1}]}')).toBe('insufficient_funds');
  });

  it('does not mistake another custom error for insufficient funds', () => {
    expect(category('custom program error: 0x10')).not.toBe('insufficient_funds');
  });

  it("reads an empty fee payer as ours, not the user's", () => {
    expect(
      category('Transaction simulation failed: Attempt to debit an account but found no record of a prior credit.'),
    ).toBe('service_unavailable');
    expect(category('Transfer: insufficient lamports 100, need 2039280')).toBe('service_unavailable');
  });

  it('maps the sponsor codes', () => {
    expect(category('[sponsor_refused] This transaction cannot be sponsored.')).toBe('sponsor_refused');
    expect(category('Gas station error: This transaction cannot be sponsored.')).toBe('sponsor_refused');
    expect(category('[ata_rent_limited] limit')).toBe('ata_rent_limited');
    expect(category('[ata_rent_used] opened before')).toBe('ata_rent_used');
    expect(category('[ata_rent_external] no USDC account')).toBe('ata_rent_external');
    expect(category('closed after we set it up ata_claim_used')).toBe('ata_claim_used');
    expect(category('still being set up ata_rent_busy')).toBe('ata_rent_busy');
    expect(category('still being set up ata_claim_busy')).toBe('ata_claim_busy');
    expect(category('Gas sponsor error: Bad Gateway')).toBe('service_unavailable');
    expect(category('Gas station error: Circle did not return a sponsored transaction')).toBe('service_unavailable');
  });

  it('keeps the RPC duplicate refusal away from the CCTP already-processed category', () => {
    const r = classifyAppError(new Error('Transaction simulation failed: This transaction has already been processed'));
    expect(r.isAlreadyProcessed).toBe(false);
    expect(r.category).toBe('broadcast_unconfirmed');
  });

  it('still recognises a CCTP replay', () => {
    expect(classifyAppError(new Error('nonce already used')).isAlreadyProcessed).toBe(true);
  });

  it('never shows the raw simulation text', () => {
    expect(friendlyErrorMessage(new Error('custom program error: 0x1'))).not.toMatch(/0x1/);
  });
});

describe('gas sponsor policy limits', () => {
  const raw =
    'JSON is not a valid request object. Details: Exceeded max daily transaction of the policy. Version: viem@2.47.10';

  it('recognises the sponsor refusing on a policy cap', () => {
    expect(isGasPolicyLimit(raw)).toBe(true);
    expect(isGasPolicyLimit('Exceeded max daily spend of the policy')).toBe(true);
    expect(isGasPolicyLimit('insufficient funds for gas')).toBe(false);
    expect(isGasPolicyLimit('violation of the policy')).toBe(false);
    expect(isGasPolicyLimit('Exceeded max transaction amount of the policy')).toBe(true);
    expect(isGasPolicyLimit('Exceeded max daily transaction count of the policy')).toBe(true);
  });

  it('tells the user nothing was sent, without library or provider detail', () => {
    const shown = friendlyErrorMessage(new Error(raw));
    expect(shown).toMatch(/Nothing was sent/);
    expect(shown).not.toMatch(/viem|json|policy|circle|fee|—/i);
    expect(classifyAppError(new Error(raw)).category).toBe('service_unavailable');
  });

  it('never shows a library error footer verbatim', () => {
    const shown = friendlyErrorMessage(new Error('Something odd. Details: boom. Version: viem@2.47.10'));
    expect(shown).not.toMatch(/viem|Version:/);
  });
});
