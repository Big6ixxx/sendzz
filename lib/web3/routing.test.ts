import { describe, it, expect } from 'vitest';
import {
  planTransferRoute,
  planBatchRoute,
  planWithdrawalRoute,
  planExternalSend,
  planSolanaSend,
} from './routing';

describe('planTransferRoute', () => {
  it('uses a single chain when one covers the full amount', () => {
    const plan = planTransferRoute('50', { base: 90, polygon: 40 });
    expect(plan.feasible).toBe(true);
    expect(plan.multiSource).toBe(false);
    expect(plan.legs).toEqual([{ chain: 'base', amount: '50' }]);
  });

  it('prefers the home chain even if another holds more', () => {
    const plan = planTransferRoute('30', { polygon: 100, base: 50 });
    expect(plan.legs[0].chain).toBe('base');
  });

  it('respects a non-default home chain', () => {
    const plan = planTransferRoute('30', { base: 50, polygon: 100 }, { homeChain: 'polygon' });
    expect(plan.legs[0].chain).toBe('polygon');
  });

  it('multi-sources when no single chain covers the amount', () => {
    const plan = planTransferRoute('90', { base: 60, polygon: 40 });
    expect(plan.feasible).toBe(true);
    expect(plan.multiSource).toBe(true);
    expect(plan.legs).toEqual([
      { chain: 'base', amount: '60' },
      { chain: 'polygon', amount: '30' },
    ]);
  });

  it('legs sum exactly to the requested amount (no float dust)', () => {
    const plan = planTransferRoute('0.3', { base: 0.1, polygon: 0.1, arbitrum: 0.1 });
    const sum = plan.legs.reduce((s, l) => s + parseFloat(l.amount), 0);
    expect(plan.feasible).toBe(true);
    expect(sum).toBeCloseTo(0.3, 9);
  });

  it('is infeasible when total balance is insufficient', () => {
    const plan = planTransferRoute('200', { base: 60, polygon: 40 });
    expect(plan.feasible).toBe(false);
    expect(plan.legs).toEqual([]);
  });

  it('is infeasible for zero / negative amounts', () => {
    expect(planTransferRoute('0', { base: 60 }).feasible).toBe(false);
  });
});

describe('planBatchRoute', () => {
  it('pays the whole batch on one chain when it has capacity', () => {
    const plan = planBatchRoute('10', 5, { base: 100, polygon: 5 });
    expect(plan.feasible).toBe(true);
    expect(plan.groups).toEqual([{ chain: 'base', count: 5 }]);
  });

  it('splits recipients across chains by whole-recipient capacity', () => {
    // base pays 6 (60/10), polygon pays the remaining 4
    const plan = planBatchRoute('10', 10, { base: 65, polygon: 50 });
    expect(plan.feasible).toBe(true);
    expect(plan.groups).toEqual([
      { chain: 'base', count: 6 },
      { chain: 'polygon', count: 4 },
    ]);
  });

  it('flags consolidation when funds are fragmented below one recipient each', () => {
    // total 12 >= 2*10? no. Use amounts where total covers but no chain fits one.
    const plan = planBatchRoute('10', 2, { base: 9, polygon: 9, arbitrum: 4 });
    expect(plan.feasible).toBe(false);
    expect(plan.needsConsolidation).toBe(true);
  });

  it('is infeasible when total is insufficient', () => {
    const plan = planBatchRoute('10', 5, { base: 20 });
    expect(plan.feasible).toBe(false);
    expect(plan.needsConsolidation).toBe(false);
  });
});

describe('planWithdrawalRoute', () => {
  // A corridor no Stellar provider serves (Brails dropped Stellar) must still pay a user whose
  // money is on Stellar: it is bridged to a chain that can settle, never refused or settled there.
  it('bridges a Stellar balance when no provider for the corridor settles on Stellar', () => {
    const plan = planWithdrawalRoute('50', { base: 0, stellar: 80 }, { supportedChains: ['base', 'polygon'] });
    expect(plan.feasible).toBe(false);
    expect(plan.needsConsolidation).toBe(true);
    expect(plan.chain).toBe('base');
  });

  it('bridges a Stellar balance the user picked when the corridor cannot settle on Stellar', () => {
    const plan = planWithdrawalRoute('50', { base: 0, stellar: 80 }, {
      supportedChains: ['base', 'polygon'],
      source: { mode: 'single', chain: 'stellar' },
    });
    expect(plan.needsConsolidation).toBe(true);
    expect(plan.consolidateFrom).toEqual(['stellar']);
    expect(plan.chain).toBe('base');
  });

  // Where a Stellar balance is bridged to: the chain the user already holds the most USDC on, so
  // the money ends up in one place; Arbitrum only when Stellar is all they have.
  describe('Stellar bridge destination', () => {
    const corridor = { supportedChains: ['base', 'polygon', 'arbitrum'] as ('base' | 'polygon' | 'arbitrum')[] };

    it('bridges to arbitrum when the money is only on Stellar', () => {
      const plan = planWithdrawalRoute('1', { base: 0, polygon: 0, arbitrum: 0, stellar: 2.67 }, corridor);
      expect(plan.needsConsolidation).toBe(true);
      expect(plan.chain).toBe('arbitrum');
    });

    it('bridges to the funded chain instead of arbitrum', () => {
      const plan = planWithdrawalRoute('5', { base: 0, polygon: 1, arbitrum: 0, stellar: 10 }, corridor);
      expect(plan.chain).toBe('polygon');
    });

    it('picks the richest funded chain', () => {
      const plan = planWithdrawalRoute('20', { base: 3, polygon: 1, arbitrum: 2, stellar: 10 }, corridor);
      expect(plan.chain).toBe('base');
    });

    it('does the same when the user picks Stellar as the source', () => {
      const onlyStellar = planWithdrawalRoute('1', { stellar: 5 }, { ...corridor, source: { mode: 'single', chain: 'stellar' } });
      expect(onlyStellar.consolidateFrom).toEqual(['stellar']);
      expect(onlyStellar.chain).toBe('arbitrum');

      const withPolygon = planWithdrawalRoute('1', { polygon: 0.5, stellar: 5 }, { ...corridor, source: { mode: 'single', chain: 'stellar' } });
      expect(withPolygon.chain).toBe('polygon');
    });

    it('ignores dust when choosing the funded chain', () => {
      const plan = planWithdrawalRoute('1', { polygon: 0.000001, stellar: 10 }, corridor);
      expect(plan.chain).toBe('arbitrum');
    });

    it('leaves Arc withdrawals on their old target when Stellar is not being moved', () => {
      const fromArc = planWithdrawalRoute('3', { arc: 5, stellar: 0.01 }, {
        ...corridor,
        source: { mode: 'single', chain: 'arc' },
      });
      expect(fromArc.chain).toBe('base');

      // Auto drains Arc first here, so Arc's rule applies, not Stellar's.
      const auto = planWithdrawalRoute('3', { arc: 5, stellar: 1 }, corridor);
      expect(auto.chain).toBe('base');
    });

    it('counts the bridge buffer when deciding whether Stellar is moved', () => {
      // Arc alone is 3, but the bridge gathers 3.03, so it reaches Stellar too.
      const plan = planWithdrawalRoute('3', { arc: 3, stellar: 1 }, corridor);
      expect(plan.chain).toBe('arbitrum');
    });

    it('still uses arbitrum when Solana is drained first but Stellar is needed too', () => {
      const plan = planWithdrawalRoute('25', { solana: 20, stellar: 10 }, corridor);
      expect(plan.needsConsolidation).toBe(true);
      expect(plan.chain).toBe('arbitrum');
    });

    it('never bridges to Solana, even when it holds the most', () => {
      const plan = planWithdrawalRoute('5', { solana: 50, polygon: 1, stellar: 10 }, {
        supportedChains: ['base', 'polygon', 'arbitrum', 'solana'],
        source: { mode: 'single', chain: 'stellar' },
      });
      expect(plan.chain).toBe('polygon');
    });
  });

  it('never settles on Stellar, even when a provider lists it', () => {
    const plan = planWithdrawalRoute('50', { base: 0, stellar: 80 }, { supportedChains: ['base', 'stellar'] });
    expect(plan.feasible).toBe(false);
    expect(plan.needsConsolidation).toBe(true);
    expect(plan.chain).toBe('base');
  });

  it('never bridges onto Stellar, even when it holds the most', () => {
    const plan = planWithdrawalRoute('3', { arc: 5, stellar: 10 }, {
      supportedChains: ['base', 'stellar'],
      source: { mode: 'single', chain: 'arc' },
    });
    expect(plan.consolidateFrom).toEqual(['arc']);
    expect(plan.chain).toBe('base');
  });

  it('picks a single ramp-supported chain that covers the amount', () => {
    const plan = planWithdrawalRoute('50', { base: 90, polygon: 10 });
    expect(plan.feasible).toBe(true);
    expect(plan.chain).toBe('base');
  });

  it('prefers home chain, then cheaper supported rails', () => {
    const plan = planWithdrawalRoute('50', { ethereum: 100, polygon: 80 });
    expect(plan.chain).toBe('polygon'); // base empty → polygon before ethereum
  });

  /**
   * Paying from a chain no provider settles on.
   *
   * Arc is the case this exists for: USDC lives there, but the off-ramp cannot pay out from
   * it. That is a bridge, not a refusal — the route must carry the funds to a settlement
   * chain. It used to come back "not feasible", which the withdrawal screen reported as
   * "arc doesn't hold enough", with the money sitting right there.
   */
  it('bridges to a settlement chain when the chosen source cannot settle', () => {
    const plan = planWithdrawalRoute('50', { arc: 100, base: 0 }, {
      source: { mode: 'single', chain: 'arc' },
    });
    expect(plan.feasible).toBe(false);
    expect(plan.needsConsolidation).toBe(true);
    expect(plan.consolidateFrom).toEqual(['arc']);
    expect(plan.chain).toBe('base');
  });

  it('still refuses when the chosen source genuinely lacks the funds', () => {
    // The negative control: needsConsolidation must not become a way to paper over a shortfall.
    const plan = planWithdrawalRoute('50', { arc: 10 }, {
      source: { mode: 'single', chain: 'arc' },
    });
    expect(plan.feasible).toBe(false);
    expect(plan.needsConsolidation).toBe(false);
  });

  it('pays directly, with no bridge, when the chosen source can settle', () => {
    const plan = planWithdrawalRoute('50', { base: 100, arc: 100 }, {
      source: { mode: 'single', chain: 'base' },
    });
    expect(plan.feasible).toBe(true);
    expect(plan.chain).toBe('base');
    expect(plan.needsConsolidation).toBe(false);
  });

  /**
   * Where a withdrawal settles is chosen by balance, not by habit.
   *
   * Base is the home chain and the tie-break, NOT a fixed destination. Bridging everything to
   * Base when the money is already sitting on another settlement chain would pay CCTP fees and
   * wait on a bridge for no reason.
   */
  describe('settlement chain selection', () => {
    it('settles where the balance already is, not on base', () => {
      const plan = planWithdrawalRoute('6', { arc: 5, base: 0, polygon: 3 });
      expect(plan.needsConsolidation).toBe(true);
      expect(plan.chain).toBe('polygon');
    });

    it('prefers the richest settlement chain when several are funded', () => {
      const plan = planWithdrawalRoute('10', { arc: 5, base: 2, polygon: 7 });
      expect(plan.chain).toBe('polygon');
    });

    it('uses base when base is the richest', () => {
      const plan = planWithdrawalRoute('10', { arc: 5, base: 8, polygon: 1 });
      expect(plan.chain).toBe('base');
    });

    it('falls back to base only to break a tie', () => {
      const plan = planWithdrawalRoute('3', { arc: 5, base: 0, polygon: 0 });
      expect(plan.chain).toBe('base');
    });

    it('does not bridge at all when one settlement chain already covers it', () => {
      const plan = planWithdrawalRoute('3', { arc: 5, base: 0, polygon: 4 });
      expect(plan.feasible).toBe(true);
      expect(plan.needsConsolidation).toBe(false);
      expect(plan.chain).toBe('polygon');
    });

    it('sends a chosen source to the richest settlement chain, not to base', () => {
      const plan = planWithdrawalRoute('3', { arc: 5, base: 0, polygon: 3 }, {
        source: { mode: 'single', chain: 'arc' },
      });
      expect(plan.consolidateFrom).toEqual(['arc']);
      expect(plan.chain).toBe('polygon');
    });
  });

  it('ignores non-ramp chains when choosing a source', () => {
    // arbitrum holds plenty but Paycrest cannot settle there → consolidation
    const plan = planWithdrawalRoute('50', { arbitrum: 100, base: 10 });
    expect(plan.feasible).toBe(false);
    expect(plan.needsConsolidation).toBe(true);
  });

  it('flags consolidation when supported funds are split below the amount', () => {
    const plan = planWithdrawalRoute('50', { base: 30, polygon: 30 });
    expect(plan.feasible).toBe(false);
    expect(plan.needsConsolidation).toBe(true);
  });

  it('is infeasible (no consolidation) when total balance is too low', () => {
    const plan = planWithdrawalRoute('50', { base: 10, polygon: 10, arbitrum: 5 });
    expect(plan.feasible).toBe(false);
    expect(plan.needsConsolidation).toBe(false);
  });
});

describe('planExternalSend', () => {
  it('sends directly when the destination chain holds enough', () => {
    const plan = planExternalSend('50', 'arbitrum', { arbitrum: 80, base: 10 });
    expect(plan.mode).toBe('direct');
    expect(plan.destChain).toBe('arbitrum');
  });

  it('bridges from another chain when the destination is underfunded', () => {
    // funds on Base, sending to an Arbitrum address
    const plan = planExternalSend('50', 'arbitrum', { base: 90, arbitrum: 0 });
    expect(plan.mode).toBe('bridge');
    expect(plan.sourceChain).toBe('base');
    expect(plan.destChain).toBe('arbitrum');
  });

  it('prefers the cheapest source chain when bridging', () => {
    const plan = planExternalSend('50', 'arbitrum', { ethereum: 100, polygon: 80 });
    expect(plan.mode).toBe('bridge');
    expect(plan.sourceChain).toBe('polygon'); // polygon before ethereum
  });

  it('flags consolidation when funds are fragmented across chains', () => {
    const plan = planExternalSend('50', 'arbitrum', { base: 30, polygon: 30 });
    expect(plan.mode).toBe('infeasible');
    expect(plan.needsConsolidation).toBe(true);
  });

  it('is infeasible (no consolidation) when total is too low', () => {
    const plan = planExternalSend('50', 'arbitrum', { base: 20, polygon: 10 });
    expect(plan.mode).toBe('infeasible');
    expect(plan.needsConsolidation).toBe(false);
  });
});

describe('source overrides', () => {
  it('transfer: single source forces the chosen chain when it has enough', () => {
    const plan = planTransferRoute('50', { base: 90, polygon: 80 }, {
      source: { mode: 'single', chain: 'polygon' },
    });
    expect(plan.feasible).toBe(true);
    expect(plan.legs).toEqual([{ chain: 'polygon', amount: '50' }]);
  });

  it('transfer: single source is infeasible if the chosen chain lacks funds', () => {
    const plan = planTransferRoute('50', { base: 90, polygon: 10 }, {
      source: { mode: 'single', chain: 'polygon' },
    });
    expect(plan.feasible).toBe(false);
  });

  it('withdraw: single source forces a supported chain that holds enough', () => {
    const plan = planWithdrawalRoute('50', { base: 90, polygon: 80 }, {
      source: { mode: 'single', chain: 'polygon' },
    });
    expect(plan.feasible).toBe(true);
    expect(plan.chain).toBe('polygon');
  });

  it('withdraw: single source rejects a non-ramp chain even with funds', () => {
    const plan = planWithdrawalRoute('50', { arbitrum: 200 }, {
      source: { mode: 'single', chain: 'arbitrum' },
    });
    expect(plan.feasible).toBe(false);
  });

  it('withdraw: consolidate override returns the chosen source chains', () => {
    const plan = planWithdrawalRoute('50', { base: 30, polygon: 40 }, {
      source: { mode: 'consolidate', from: ['polygon', 'solana'] },
    });
    expect(plan.feasible).toBe(false);
    expect(plan.needsConsolidation).toBe(true);
    expect(plan.consolidateFrom).toEqual(['polygon', 'solana']);
    expect(plan.chain).toBe('polygon'); // settles on the highest-balance supported chain
  });
});

describe('planSolanaSend', () => {
  it('sends directly when Solana holds enough', () => {
    expect(planSolanaSend(10, 10, { base: 100 })).toEqual({ mode: 'direct' });
  });

  it('tops up only the shortfall, plus a margin for the CCTP fee, from the home chain first', () => {
    expect(planSolanaSend(10, 4, { polygon: 100, base: 100 })).toEqual({
      mode: 'top_up',
      sourceChain: 'base',
      amount: '6.03',
    });
  });

  it('keeps a minimum margin on small shortfalls', () => {
    expect(planSolanaSend(1, 0.5, { base: 5 })).toMatchObject({ amount: '0.51' });
  });

  it('falls back to another chain that covers the top-up', () => {
    expect(planSolanaSend(10, 0, { base: 3, polygon: 20 })).toMatchObject({
      mode: 'top_up',
      sourceChain: 'polygon',
    });
  });

  it('is infeasible when no single EVM chain covers the gap', () => {
    expect(planSolanaSend(10, 0, { base: 6, polygon: 6 })).toEqual({ mode: 'infeasible' });
  });
});
