import { EIP1193Provider } from '@privy-io/react-auth';
import {
  BaseError,
  ContractFunctionRevertedError,
  ExecutionRevertedError,
  createPublicClient,
  encodeFunctionData,
  parseAbi,
  zeroAddress,
  type Address,
} from 'viem';
import { VIEM_CHAINS } from './multichain';
import { rpcTransport } from './rpc';
import { USDC_ADDRESSES, type SupportedChain } from '../circle/gateway';
import { sendSponsoredCalls, type OnBroadcast } from './circle-actions';

/**
 * USDT sent to a user's wallet by mistake (we only hold USDC) sits there unseen. This swaps it to
 * USDC in the same wallet, signed by the user, through Uniswap v3.
 *
 * Only chains with a USDT/USDC pool deep enough to matter, checked on chain (Dec 2026). Not Arc
 * (no Uniswap) nor Optimism's USDT0 (its USDC pool is empty).
 */
const UNISWAP = {
  factory: '0x1F98431c8aD98523631AE4a59f267346ea31F984',
  router: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45', // SwapRouter02
  quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e', // QuoterV2
} as const;
const USDT_SWAP: Partial<Record<SupportedChain, { usdt: Address; factory: Address; router: Address; quoter: Address }>> = {
  polygon: { usdt: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F', ...UNISWAP },
  arbitrum: { usdt: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', ...UNISWAP },
  optimism: { usdt: '0x94b008aA00579c1307B0EF2c499aD98a8ce58e58', ...UNISWAP },
  base: {
    usdt: '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2',
    factory: '0x33128a8fC17869897dcE68Ed026d694621f6FDfD',
    router: '0x2626664c2603336E57B271c5C0b26F421741e481',
    quoter: '0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a',
  },
  avalanche: {
    usdt: '0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7',
    factory: '0x740b1c1de25031C31FF4fC9A62f554A55cdC1baD',
    router: '0xbb00FF08d01D300023C629E8fFfFcb65A5a578cE',
    quoter: '0xbe0F5544EC67e9B3b2D979aaA43f18Fd87E6257F',
  },
};
export const USDT_SWAP_CHAINS = Object.keys(USDT_SWAP) as SupportedChain[];

/**
 * USDT the app can see but not swap: Optimism's USDT0, which has no USDC pool. Shown so the user
 * knows it arrived and asks support, instead of it sitting unseen.
 */
const USDT_DETECT_ONLY: Partial<Record<SupportedChain, Address>> = {
  optimism: '0x01bFF41798a0BcF287b996046Ca68b395DbC1071',
};
export const USDT_DETECT_ONLY_CHAINS = Object.keys(USDT_DETECT_ONLY) as SupportedChain[];

/** Pool fee tiers to try; the best quote wins. */
const FEE_TIERS = [100, 500, 3000] as const;
/** Ignore dust: below this the swap is not worth showing. */
export const MIN_USDT_TO_CONVERT = 10_000n; // 0.01 USDT
/** Price may move this much between the quote and the swap before the swap refuses. */
const SLIPPAGE_BPS = 50n; // 0.5%
/**
 * A quote worse than this against 1:1 means the pool is too thin for the amount. Refused rather
 * than offered: a large amount into a shallow pool would lose most of its value.
 */
const MAX_LOSS_BPS = 100n; // 1%

const ERC20 = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
]);
const FACTORY_ABI = parseAbi(['function getPool(address,address,uint24) view returns (address)']);
const QUOTER_ABI = parseAbi([
  'function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256 amountOut,uint160,uint32,uint256)',
]);
const ROUTER_ABI = parseAbi([
  'function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256 amountOut)',
]);

function setup(chain: SupportedChain) {
  const cfg = USDT_SWAP[chain];
  const usdc = USDC_ADDRESSES[chain] as Address | undefined;
  if (!cfg || !usdc || !VIEM_CHAINS[chain]) throw new Error(`USDT conversion is not available on ${chain}`);
  const client = createPublicClient({ chain: VIEM_CHAINS[chain], transport: rpcTransport(chain) });
  return { ...cfg, usdc, client };
}

/** USDT0 on a chain where it cannot be swapped (6 decimals). */
export async function unconvertibleUsdtBalance(chain: SupportedChain, wallet: string): Promise<bigint> {
  const token = USDT_DETECT_ONLY[chain];
  if (!token || !VIEM_CHAINS[chain]) return 0n;
  const client = createPublicClient({ chain: VIEM_CHAINS[chain], transport: rpcTransport(chain) });
  return client.readContract({ address: token, abi: ERC20, functionName: 'balanceOf', args: [wallet as Address] });
}

/** USDT (6 decimals) held by the wallet on `chain`. */
export async function usdtBalance(chain: SupportedChain, wallet: string): Promise<bigint> {
  const { client, usdt } = setup(chain);
  return client.readContract({ address: usdt, abi: ERC20, functionName: 'balanceOf', args: [wallet as Address] });
}

export type UsdtQuote = {
  amountIn: bigint;
  amountOut: bigint;
  fee: number;
  /** False when even the best pool would lose more than 1%: too much for this network's pools. */
  fair: boolean;
};

/** The best USDC return for `amountIn` USDT across the pool fee tiers, right now. */
export async function quoteUsdtToUsdc(chain: SupportedChain, amountIn: bigint): Promise<UsdtQuote> {
  const { client, usdt, usdc, quoter, factory } = setup(chain);
  // Only tiers that have a pool are quoted. Asking the quoter about a missing one reverts in a
  // way some nodes report as a plain call error, which would fail the whole quote.
  const pools = await Promise.all(
    FEE_TIERS.map((fee) =>
      client.readContract({ address: factory, abi: FACTORY_ABI, functionName: 'getPool', args: [usdt, usdc, fee] }),
    ),
  );
  const outs = await Promise.all(
    FEE_TIERS.map((fee, i) =>
      pools[i] === zeroAddress ? Promise.resolve(0n) : client
        .simulateContract({
          address: quoter,
          abi: QUOTER_ABI,
          functionName: 'quoteExactInputSingle',
          args: [{ tokenIn: usdt, tokenOut: usdc, amountIn, fee, sqrtPriceLimitX96: 0n }],
        })
        .then((r) => r.result[0])
        .catch((e: unknown) => {
          // A revert means the pool cannot quote this amount (empty). Anything else (RPC down,
          // rate limited) must not quietly fall back to a worse tier and be judged unfair, so
          // the quote fails instead and the user taps again.
          if (e instanceof BaseError && e.walk((x) => x instanceof ContractFunctionRevertedError || x instanceof ExecutionRevertedError)) return 0n;
          throw e;
        }),
    ),
  );
  const best = outs.reduce((b, out, i) => (out > outs[b] ? i : b), 0);
  const amountOut = outs[best];
  if (amountOut === 0n) throw new Error('No conversion route available right now. Try again later.');
  return { amountIn, amountOut, fee: FEE_TIERS[best], fair: amountOut * 10_000n >= amountIn * (10_000n - MAX_LOSS_BPS) };
}

/**
 * Swaps the given quote's USDT to USDC inside the user's own wallet: approve and swap in one
 * UserOperation, so either both happen or neither. Reverts, changing nothing, if the pool would
 * return less than the quote minus 0.5%. Returns the transaction hash.
 */
export async function convertUsdtToUsdc(
  provider: EIP1193Provider,
  chain: SupportedChain,
  wallet: string,
  quote: UsdtQuote,
  /** Called once the swap is submitted; from then on it may still land even if the wait fails. */
  onBroadcast?: OnBroadcast,
): Promise<string> {
  if (!quote.fair) throw new Error('This amount is too large to convert at a fair rate here.');
  const { usdt, usdc, router } = setup(chain);
  const amountOutMinimum = (quote.amountOut * (10_000n - SLIPPAGE_BPS)) / 10_000n;
  return sendSponsoredCalls(provider, chain, [
    {
      to: usdt,
      data: encodeFunctionData({ abi: ERC20, functionName: 'approve', args: [router, quote.amountIn] }),
      value: 0n,
    },
    {
      to: router,
      data: encodeFunctionData({
        abi: ROUTER_ABI,
        functionName: 'exactInputSingle',
        args: [{
          tokenIn: usdt,
          tokenOut: usdc,
          fee: quote.fee,
          recipient: wallet as Address,
          amountIn: quote.amountIn,
          amountOutMinimum,
          sqrtPriceLimitX96: 0n,
        }],
      }),
      value: 0n,
    },
  ], onBroadcast, wallet); // the USDC goes to `wallet`, so it must be the account that spends the USDT
}
