"use server";

import { MIN_TRANSACTION_MESSAGE, belowTransactionMinimum } from "@/lib/transaction-minimum";
import { markSessionTransacted, requireUserId } from "@/lib/auth/session";
import { toUserSafeMessage } from "@/lib/errors/sanitize";
import { isOffRampPaused, payoutRailOf, pickBank, Ramp } from "@/lib/ramp";
import { isBridgeable } from "@/lib/circle/gateway";
import { getCorridorFee, getProviderFee, resolveFeeTreasury } from "@/lib/ramp/fees";
import { resolvePayoutFiat } from "@/lib/ramp/payout-figure";
import { kycGuard } from "@/lib/kyc/guard";
import { reverificationUnderWay, verifiedIdentityOf, verifiedRecordOf } from "@/lib/kyc/verified-identity";
import { buildOnRampCustomer, type OnRampKycNeed } from "@/lib/ramp/onramp-kyc";
import { assertAuthorizationLive, consumeAuthorization } from "@/lib/security/transaction-auth";
import { bankAccountProblem } from "@/lib/ramp/bank-account";
import { benefitBalances, resolveWithdrawalFee, spendBenefits } from "@/lib/referrals/benefits";
import { applyBenefits } from "@/lib/referrals/benefit-math";
import type { BenefitBalances } from "@/lib/referrals/benefit-math";
import { supabaseAdmin } from "@/lib/supabase/adminClient";
import type {
  RampCurrency,
  RampInstitution,
  RampNetwork,
  RampOrderResponse,
  RampProviderName,
} from "@/lib/ramp";

/**
 * Withdrawal fee percentage for a corridor — for UI (fee line, balance math). The actual fee
 * amount + treasury address are resolved server-side and embedded in the order (see below).
 *
 * `currency` matters: a corridor with a `WITHDRAWAL_FEE_PERCENT_<CURRENCY>` override is
 * charged at that rate, and a UI that asked without it would quote the standard one and then
 * deduct something else.
 */
export async function getProviderFeePercent(
  provider: RampProviderName,
  currency?: string,
): Promise<number> {
  return getProviderFee(provider, currency).percent;
}

/**
 * This user's referral benefit balances, for pricing a withdrawal in the browser.
 *
 * Balances rather than a priced quote, so the screen can recompute instantly as the amount
 * changes without a round trip per keystroke. The arithmetic is shared — see
 * lib/referrals/benefit-math.ts — so the figure shown is the figure charged.
 *
 * Identity from the session. An endpoint that took a user id would report anyone's balances.
 */
export async function getReferralBenefitBalances(): Promise<BenefitBalances> {
  try {
    const { userId } = await requireUserId();
    return await benefitBalances(userId);
  } catch {
    // Not signed in, or no account row yet. No benefits is the safe answer: the user is
    // quoted the full fee and charged less, never the reverse.
    return { waiverVolumeUsdc: 0, feeCreditUsdc: 0 };
  }
}

/**
 * The provider's per-corridor fee in USDC, added on top of the base amount. 0 for Paycrest.
 *
 * Needed client-side BEFORE the order exists — the balance check, route planner and
 * consolidation amount all have to size on base + platform fee + corridor fee.
 *
 * Without `bankCode` it is the corridor's highest fee, since some corridors (Ghana) charge
 * bank payouts and not mobile money ones; with it, the fee for that bank or operator.
 *
 * Brails' is live, for `country` (brailsPayoutFee), and throws when Brails cannot be asked: an
 * unknown fee is never shown as none. The form leaves out a provider whose fee it could not
 * load, and the order then refuses it unless its fee fits what was confirmed (executeOffRamp).
 */
export async function getCorridorFeeAction(
  provider: RampProviderName,
  currency: string,
  bankCode?: string,
  country?: string,
): Promise<number> {
  return corridorFeeOf(provider, currency, bankCode, country);
}

async function corridorFeeOf(provider: RampProviderName, currency: string, bankCode?: string, country?: string): Promise<number> {
  // A paused provider takes no withdrawals, so its fee (a live quote, for Brails) is not asked.
  // Callers already leave a failed fee out silently; the name goes to our logs, never the message.
  if (isOffRampPaused(provider)) {
    console.warn(`[Ramp] fee asked of paused provider ${provider} (${currency}); refused`);
    throw new Error("Fee unavailable");
  }
  if (provider === "brails") {
    const { brailsPayoutFee } = await import("@/lib/ramp/providers/brails");
    return brailsPayoutFee(currency, country);
  }
  return getCorridorFee(provider, currency, bankCode ? payoutRailOf(bankCode) : undefined);
}

/**
 * Fiat on/off-ramp server actions.
 *
 * These are provider-neutral: they delegate to the Ramp router (Bitnob primary, Paycrest
 * fallback) and never reference a specific provider's SDK. The router decides which
 * provider serves each call and which provider owns each created order.
 */

/** Which chain this deposit should settle on — see `Ramp.pickDepositNetwork`. */
export async function pickDepositNetwork(
  amountUsdc: number,
  currency: RampCurrency,
): Promise<string> {
  return await Ramp.pickDepositNetwork(amountUsdc, currency);
}

/**
 * What this user still needs before a deposit in `currency` can be ordered, asked when the
 * deposit form opens so it can say so up front rather than after "Continue".
 *
 * Paycrest refuses an on-ramp order without the customer's verified details, so an unverified
 * user cannot deposit at all. `name` is the verified name, which the refund account must match.
 * The Kenyan phone is not judged here: it comes from the refund account, checked on submit.
 */
export async function getOnRampRequirement(
  currency: string,
): Promise<
  { ok: true; name: string } | { ok: false; need: OnRampKycNeed; message: string; name?: string }
> {
  const session = await requireUserId().catch(() => null);
  if (!session) return { ok: false, need: "verification", message: "Please sign in again." };
  // Not caught: a failed lookup is "unknown", which the form treats as unblocked (the order
  // checks again), not "unverified", which would lock every verified user out while Didit is down.
  const record = await verifiedRecordOf({ id: session.userId });
  const identity = record.identity;
  if (!identity && record.status === "in_review") {
    // Waiting on an admin. Offering to verify again here would start a new session over the
    // one under review (see /api/kyc/session).
    return {
      ok: false,
      need: "in_review",
      message: "Your identity verification is being reviewed. We'll email you as soon as it's decided, and you can deposit once it's approved.",
    };
  }
  const check = buildOnRampCustomer({ identity, currency, email: session.email, skipPhone: true });
  if (!check.ok && check.need === "reverify" && record.sessionId) {
    // Already sent a new ID that is waiting on an admin: say so, rather than offering a third
    // session on top of the one under review.
    const underWay = await reverificationUnderWay(session.userId, record.sessionId).catch(() => null);
    if (underWay?.inReview) {
      return {
        ok: false,
        need: "in_review",
        message: "Your new ID is being reviewed. We'll email you as soon as it's decided, and you can deposit once it's approved.",
        name: identity?.fullName,
      };
    }
  }
  if (!check.ok) return { ...check, name: identity?.fullName };
  return { ok: true, name: check.customer.personDetails.fullName };
}

/**
 * A deposit's order status, with whether it is held for a compliance review, in one call for
 * the deposit screen's poll. Only for the caller's own deposit: the deposit is looked up under
 * their account before the order is fetched, so another user's order id returns nothing.
 *
 * The hold is read from the order's `statusDetail` when it says so, and otherwise from what the
 * Paycrest webhook recorded (`payment_order.compliance_hold`): `statusDetail` is informational
 * and may be absent.
 */
export async function getDepositStatus(
  orderId: string,
  provider: RampProviderName = "paycrest",
): Promise<RampOrderResponse & { underReview: boolean }> {
  const session = await requireUserId();
  const { data } = await supabaseAdmin
    .from("deposits")
    .select("provider_metadata")
    .eq("provider_order_id", orderId)
    .eq("user_id", session.userId)
    .maybeSingle();
  if (!data) throw new Error("Deposit not found.");
  const order = await Ramp.getOrder(orderId, provider);
  const meta = data.provider_metadata as { under_review?: boolean } | null;
  return { ...order, underReview: order.statusDetail === "under_review" || meta?.under_review === true };
}

/**
 * ON-RAMP — buy USDC with fiat. Returns the bank/virtual account the user funds.
 *
 * A refusal the user can act on (their verification, their refund account) comes back as
 * `{ ok: false, error }` rather than a throw: Next strips a thrown Server Action's message in
 * production, which would turn "use your own M-Pesa number" into a generic failure.
 */
export async function initiateOnRamp({
  amountFiat,
  userAddress,
  refundAccount,
  fiatCurrency = "NGN",
  network = "base",
  accessToken,
}: {
  amountFiat: number;
  userAddress: string;
  accessToken?: string;
  refundAccount: {
    institution: string;
    accountIdentifier: string;
    accountName: string;
  };
  fiatCurrency?: RampCurrency;
  /** Chain the purchased USDC is delivered to (the user's home chain). */
  network?: RampNetwork;
}): Promise<{ ok: true; order: RampOrderResponse } | { ok: false; error: string }> {
  try {
    // Identity from the session — see the note in executeOffRamp. A caller-supplied id here
    // would let a deposit be booked to another account.
    const session = await requireUserId(accessToken);
    const userId = session.userId;
    const userEmail = session.email;

    // No allowance is spent on deposits — money arriving is not rationed. But the customer's
    // verified identity is required: Paycrest refuses an on-ramp order without it, and returns
    // any deposit that did not come from that same person.
    const customer = buildOnRampCustomer({
      identity: await verifiedIdentityOf({ id: userId }),
      currency: fiatCurrency,
      email: userEmail,
      refundAccount,
    });
    if (!customer.ok) return { ok: false, error: customer.message };

    const order = await Ramp.createOnRampOrder({
      amountFiat,
      userId,
      userAddress,
      userEmail,
      refundAccount,
      customer: customer.customer,
      fiatCurrency,
      network,
    });

    // Record in internal ledger
    const { recordDeposit } = await import("@/lib/supabase/transactions");
    await recordDeposit({
      userEmail,
      amountFiat: Number(order.providerAccount?.amountToTransfer || amountFiat),
      currencyFiat: fiatCurrency,
      amountUsdc: Number(order.amount),
      status: "pending",
      paycrestTxId: order.id,
      network,
      provider: order.provider,
    });

    // A fiat on-ramp is something the user chose to do, so it extends THIS device's session.
    await markSessionTransacted(accessToken);

    return { ok: true, order };
  } catch (error: unknown) {
    const err = error as Error;
    console.error(`Error initiating on-ramp for ${fiatCurrency}:`, err.message || error);
    return {
      ok: false,
      error: toUserSafeMessage(err.message) ?? "We couldn't start that deposit. Please try again shortly.",
    };
  }
}

/**
 * Live fiat→USDC buy rate.
 */
export async function getOnRampRate(fiat: string = "NGN"): Promise<number | null> {
  try {
    const rates = await Ramp.getRates(1, fiat);
    const buyRate = rates.data.buy?.rate;
    return buyRate ? Number(buyRate) : null;
  } catch (error) {
    if (error instanceof Error && error.message.includes("404")) return null;
    throw error;
  }
}

/**
 * Current status of an order. `provider` must match the provider that created it
 * (defaults to paycrest for legacy orders recorded before provider tracking).
 */
export async function getOrderStatus(
  orderId: string,
  provider: RampProviderName = "paycrest",
) {
  return Ramp.getOrder(orderId, provider);
}

/**
 * Resume helper — fetch an order by id for a status page.
 */
export async function checkOrderById(
  orderId: string,
  provider: RampProviderName = "paycrest",
) {
  try {
    return await Ramp.getOrder(orderId, provider);
  } catch {
    return null;
  }
}

/**
 * The off-ramp rate for display, or null when it cannot be had. Never throws: a currency no
 * provider quotes right now is an ordinary answer for a price shown on a page, and throwing
 * made every such lookup a logged server-action error.
 */
export async function getDisplayOffRampRate(fiat: string = "NGN"): Promise<number | null> {
  try {
    return await getOffRampRate(fiat);
  } catch {
    return null;
  }
}

/** The sell rate from the provider a withdrawal would be paid by (Brails first). */
export async function getOffRampRate(fiat: string = "NGN"): Promise<number> {
  const priced = await Ramp.offRampRate(fiat);
  if (!priced) throw new Error(`Could not fetch offramp rate for ${fiat}`);
  return priced.rate;
}

/** Who the payout is for, so a quote only comes from a provider that can pay them. */
export interface QuoteTarget {
  bank?: { code?: string; name: string };
  payoutCountry?: string;
  /** Providers to leave out: the one that just refused this withdrawal's order. */
  exclude?: RampProviderName[];
}

/**
 * May `provider` price this withdrawal? Never an excluded one, and with a bank given, only one
 * whose list has that bank: pricing at a provider that then cannot take the order is what used
 * to switch providers between the quote and the payout. A list that could not be fetched does
 * not count against it; if it truly cannot pay, the order says so and the screen re-prices.
 * Asked one provider at a time, so the first that prices is the only one checked.
 */
async function canPrice(provider: RampProviderName, fiat: string, target?: QuoteTarget): Promise<boolean> {
  if (target?.exclude?.includes(provider)) return false;
  if (!target?.bank?.name) return true;
  try {
    return !!(await Ramp.resolveBank(provider, target.bank, fiat, target.payoutCountry));
  } catch {
    return true;
  }
}

/**
 * OFF-RAMP QUOTE — what the beneficiary will actually receive.
 *
 * Asks the provider that will serve the withdrawal for a REAL payout quote and returns its id,
 * so `executeOffRamp` can settle on this same quote rather than re-striking the rate. That is
 * the whole point: the figure reviewed, the figure paid out, and the figure on the receipt are
 * one number, because they are one quote.
 *
 * The indicative `getRates` price is only a fallback, for a provider with no quote endpoint or
 * a quote call that failed. It is priced a spread better than any payout settles at — quoting
 * from it is what promised 58,063 NGN on a payout that paid 57,958 — so it comes back flagged
 * `binding: false` and the UI must present it as an estimate.
 */
export async function getOffRampQuote(
  amountUsdc: number,
  fiat: string = "NGN",
  network: RampNetwork = "base",
  target?: QuoteTarget,
): Promise<{
  rate: number;
  payoutAmount: number;
  /**
   * The provider this price belongs to. Sent back on execution as `quotedBy` so a DIFFERENT
   * provider settling never inherits it — hence a real provider name, not the rate feed's own
   * id, which names a liquidity source rather than a ramp and would never match.
   */
  provider?: RampProviderName;
  /** Display label for where the price came from — free-form, never used to make a decision. */
  priceSource: string;
  binding: boolean;
  quoteId?: string;
  reference?: string;
  expiresAt?: string;
}> {
  // Each provider in withdrawal order, first to price it wins: its binding quote, or else its
  // own indicative rate. One that gives neither is down for this corridor, and the next is asked.
  // The provider returned here is the one the order is then created with (see executeOffRamp).
  const order = await Ramp.offRampProviderOrder(fiat, network).catch(() => [] as RampProviderName[]);
  for (const provider of order) {
    if (!(await canPrice(provider, fiat, target))) continue;
    const quote = await Ramp.quoteOffRampFor(provider, { amountUsdc, fiatCurrency: fiat, network });
    if (quote) {
      return {
        rate: quote.rate,
        payoutAmount: quote.payoutAmount,
        provider: quote.provider,
        priceSource: quote.provider,
        binding: quote.binding,
        quoteId: quote.quoteId,
        reference: quote.reference,
        expiresAt: quote.expiresAt,
      };
    }
    const rate = await Ramp.offRampRateFor(provider, fiat, network);
    if (rate) {
      return { rate, payoutAmount: amountUsdc * rate, provider, priceSource: provider, binding: false };
    }
    console.warn(`[Action] getOffRampQuote: ${provider} gave no ${fiat} price on ${network}, trying the next provider.`);
  }
  // Everyone left out was refused recently, maybe only for a moment's downtime: rather than no
  // price at all, ask them again.
  if (target?.exclude?.length) return getOffRampQuote(amountUsdc, fiat, network, { ...target, exclude: [] });
  throw new Error(`Could not fetch an off-ramp price for ${fiat} on ${network}`);
}

/**
 * OFF-RAMP QUOTE FOR A FIAT TARGET — "I want the recipient to get exactly 5,000".
 *
 * Returns the binding quote that delivers at least `targetFiat`, plus the USDC that funds it.
 * The caller withdraws THAT amount; the recipient gets the amount asked for.
 *
 * Previously the client divided the target by the display rate and withdrew the result, which
 * settled at the provider's real (worse) rate — so every fiat-target withdrawal paid out under
 * the amount requested. The rate used to size the withdrawal is now the same one that settles it.
 */
export async function getOffRampQuoteForFiat(
  targetFiat: number,
  fiat: string = "NGN",
  network: RampNetwork = "base",
  target?: QuoteTarget,
): Promise<{
  rate: number;
  payoutAmount: number;
  amountUsdc: number;
  /** False when the provider could not reach the target — the UI must not claim it did. */
  meetsTarget: boolean;
  provider?: RampProviderName;
  priceSource: string;
  binding: boolean;
  quoteId?: string;
  reference?: string;
  expiresAt?: string;
} | null> {
  // Each early return below is a "Couldn't price that amount" toast, so each says why here.
  const tag = `[Action] getOffRampQuoteForFiat ${targetFiat} ${fiat} on ${network}`;

  const order = await Ramp.offRampProviderOrder(fiat, network).catch((err) => {
    console.warn(`${tag}: provider lookup failed:`, err);
    return [] as RampProviderName[];
  });

  // Each provider in withdrawal order, solving against its OWN rate and quotes: starting from
  // another provider's rate overshot the target by up to 0.1%, since the solver only ever steps
  // up from a guess that already cleared it. A provider that gives no rate or no quote is down
  // for this corridor, and the next is asked. The one that answers is the one that pays.
  const { solveForFiatTarget } = await import("@/lib/ramp/fiat-target");
  let solved: Awaited<ReturnType<typeof solveForFiatTarget>> = null;
  let preferred: RampProviderName | undefined;
  for (const provider of order) {
    if (!(await canPrice(provider, fiat, target))) continue;
    const seedRate = await Ramp.offRampRateFor(provider, fiat, network);
    if (!seedRate) continue;
    solved = await solveForFiatTarget(targetFiat, seedRate, (amountUsdc) =>
      Ramp.quoteOffRampFor(provider, { amountUsdc, fiatCurrency: fiat, network }),
    );
    if (solved) {
      preferred = provider;
      break;
    }
    console.warn(`${tag}: ${provider} returned no usable quote, trying the next provider.`);
  }
  if (!solved) {
    // As in getOffRampQuote: a recently refused provider beats no price at all.
    if (target?.exclude?.length) return getOffRampQuoteForFiat(targetFiat, fiat, network, { ...target, exclude: [] });
    console.warn(`${tag}: no provider could price this corridor`);
    return null;
  }

  if (!solved.meetsTarget) {
    console.warn(
      `${tag}: ${preferred} could not reach the target (best ${solved.quote.payoutAmount}). ` +
        `Reporting the shortfall rather than hiding it.`,
    );
  }

  return {
    rate: solved.quote.rate,
    payoutAmount: solved.quote.payoutAmount,
    amountUsdc: solved.amountUsdc,
    meetsTarget: solved.meetsTarget,
    provider: solved.quote.provider,
    priceSource: solved.quote.provider,
    binding: solved.quote.binding,
    quoteId: solved.quote.quoteId,
    reference: solved.quote.reference,
    expiresAt: solved.quote.expiresAt,
  };
}

/**
 * Create an off-ramp order using the pinned-provider model with canonical bank identity.
 *
 * Tries off-ramp providers in order; for each it RESOLVES that provider's bank_code from
 * the canonical bank name (codes differ per provider), then creates the order. On failure
 * it moves to the next provider and re-resolves — which is why the caller passes a bank
 * NAME, never a raw code. The winning provider is pinned; its receive address is returned
 * for the USDC transfer, and the withdrawal is recorded against that provider.
 */
export async function executeOffRamp(params: {
  amountUsdc: number;
  fiatAmount?: number;
  exchangeRate?: number;
  inputMode: "fiat" | "usdc";
  /** `bankCode` is from whichever provider's list the user picked from; see `pickBank`. */
  bank: { accountNumber: string; accountName: string; bankName: string; bankCode?: string; memo?: string };
  userRefundAddress: string;
  fiatCurrency: RampCurrency;
  /** ISO-3166 payout country, when the user chose one. */
  payoutCountry?: string;
  network: RampNetwork;
  consolidated?: boolean;
  accessToken?: string;
  /**
   * The quote the user reviewed (`getOffRampQuote`). Passed through so the order settles on
   * that exact quote instead of re-striking the rate behind the user's back. Both fields
   * travel together — a quote id without its reference cannot be reused.
   */
  quoteId?: string;
  quoteReference?: string;
  /**
   * Which provider struck that quote. If a different one ends up settling — the first was down,
   * or could not serve the corridor — its price does not apply and must not be recorded.
   */
  quotedBy?: RampProviderName;
  /**
   * The fee percent and corridor fee the user confirmed. A fallback provider that would charge
   * more is skipped rather than used, so the amount taken never exceeds what was shown.
   */
  confirmedFeePercent?: number;
  confirmedCorridorFee?: number;
  /**
   * Single-use proof that the transaction PIN was entered for THIS withdrawal, minted by
   * /api/2fa/pin. Required — see the consumption below.
   */
  authorization?: string;
}): Promise<
  | { order: RampOrderResponse; provider: RampProviderName }
  /** The provider that priced the quote cannot take the order: price it again without it. */
  | { requote: true; unavailable: RampProviderName }
> {
  // ── Identity ────────────────────────────────────────────────────────────
  // Taken from the session, never from `params`. This action moves money and records it
  // against an account, so a caller-supplied userId/userEmail would let someone charge a
  // withdrawal to another account — and, because the KYC guard is keyed on that id, evade
  // their own spending limit by naming a fresh one.
  const session = await requireUserId(params.accessToken);
  const userId = session.userId;
  const userEmail = session.email;

  // ── Account number shape ────────────────────────────────────────────────
  //
  // Before the PIN is spent and before any deposit address exists. A name enquiry can resolve a
  // number the payout then refuses (a phone number typed as a Nigerian account number), and
  // that refusal used to arrive only after the user had paid in. See lib/ramp/bank-account.
  const accountProblem = bankAccountProblem(params.fiatCurrency, params.bank.accountNumber);
  if (accountProblem) throw new Error(accountProblem);

  if (!(params.amountUsdc > 0) || !Number.isFinite(params.amountUsdc)) {
    throw new Error("Enter an amount to withdraw.");
  }
  if (belowTransactionMinimum(params.amountUsdc)) throw new Error(MIN_TRANSACTION_MESSAGE);

  // Constrain to providers that can settle on the chosen network.
  const eligible = await Ramp.offRampProviderOrder(params.fiatCurrency, params.network);
  // The provider that priced the reviewed quote is the one that pays: switching here would pay
  // the user at a rate they never saw. If it cannot take the order, the answer says so and the
  // review screen re-prices without it, showing the new amount before anything is sent. Decided
  // before the PIN below, so a price that is already unusable does not spend it.
  const pinned = params.quotedBy;
  if (pinned && !eligible.includes(pinned)) return { requote: true, unavailable: pinned };

  // ── Funds ───────────────────────────────────────────────────────────────
  //
  // The account must actually hold what this withdrawal will send, read on chain from the
  // addresses WE hold for it, before a provider order or a ledger row exists. Without this, an
  // empty wallet still opened an order and wrote a `processing` row that later failed in public;
  // the browser's own balance check ran only after both existed, and a caller skipping our UI
  // skipped it. Before the PIN, so a refusal here does not spend it.
  //
  // The total is estimated the way the order will be built: the base, the platform fee after any
  // referral waiver or credit (read only, nothing is spent here), and the corridor fee the user
  // confirmed. The cheapest candidate provider's fee is used, so an estimate never refuses a
  // withdrawal some provider could settle. In fiat mode the USDC figure is the quote's, and the
  // provider's order can ask for slightly more when its rate has moved. It is not checked again
  // once the order exists: a refusal there would spend the PIN and strand an unrecorded order at
  // the provider. The browser's exact check before the transfer covers both gaps.
  //
  // Refuses only on a confirmed shortfall or a missing wallet; an unreadable chain is let through
  // (see `refuses`). Two withdrawals opened at once from separate tabs can each see the whole
  // balance; the browser's transfer-time check catches the second, and nothing else here could
  // without a per-user lock.
  const candidates = pinned ? [pinned] : eligible;
  // No provider for this corridor: say that, rather than a funds message that is beside the point.
  if (candidates.length === 0) {
    throw new Error("Withdrawals to this currency aren't available right now. Please try again later.");
  }
  // The PIN authorisation is checked (not spent) first: the funds check reads chains and Privy,
  // and a caller without a live authorisation must not get that work done for free.
  await assertAuthorizationLive({
    token: params.authorization,
    purpose: 'withdrawal',
    payload: {
      destination: params.bank.accountNumber,
      amount: params.amountUsdc,
      chain: params.network,
    },
    accessToken: params.accessToken,
  });
  {
    const percent = Math.min(...candidates.map((p) => getProviderFee(p, params.fiatCurrency).percent));
    // Priced with the user's referral waiver and credit, as the order will be. If those cannot be
    // read, the fee is left out: pricing it at the full rate would refuse a referee whose fee is
    // in fact waived, and this check only refuses on what it knows for certain.
    let platformFee = 0;
    if (percent > 0) {
      try {
        const balances = await benefitBalances(userId, { strict: true });
        platformFee = applyBenefits({ volumeUsdc: params.amountUsdc, feePercent: percent, balances }).feeUsdc;
      } catch (e) {
        console.error(`[Action] executeOffRamp: benefits unreadable for ${userEmail}, funds check leaves the fee out:`, e);
      }
    }
    const { checkWithdrawalFunds, fundsRefusal, refuses } = await import("@/lib/ramp/withdrawal-funds");
    const required = params.amountUsdc + platformFee + (params.confirmedCorridorFee ?? 0);
    const funds = await checkWithdrawalFunds({
      email: userEmail,
      privyUserId: session.privyUserId,
      network: params.network,
      amountUsdc: required,
      consolidated: params.consolidated,
    });
    const detail =
      `needs ${required} USDC on ${params.network}${params.consolidated ? ", consolidated" : ""}` +
      `${"held" in funds ? `, holds ${funds.held}` : ""}`;
    if (refuses(funds)) {
      console.warn(`[Action] executeOffRamp: refused for ${userEmail} before any order: ${funds.reason} (${detail})`);
      throw new Error(fundsRefusal(funds));
    }
    if (!funds.ok) console.error(`[Action] executeOffRamp: balance unreadable for ${userEmail}, letting it through (${detail})`);
  }

  // ── PIN authorisation ───────────────────────────────────────────────────
  //
  // Before the KYC guard and before any provider is contacted, because this is the cheapest
  // check and the one whose failure should cost nothing. A withdrawal is the single most
  // valuable thing an open session can do — it turns a balance into money in somebody's bank
  // account — so it is enforced here rather than merely noted.
  //
  // The payload is rebuilt from the arguments this action is about to act on. A token minted
  // for a different account number or a different amount hashes differently and is refused,
  // which is what stops an authorisation for a small withdrawal to the user's own bank being
  // reused for a large one to somebody else's.
  await consumeAuthorization({
    token: params.authorization,
    purpose: 'withdrawal',
    payload: {
      destination: params.bank.accountNumber,
      amount: params.amountUsdc,
      chain: params.network,
    },
    accessToken: params.accessToken,
  });

  // ── KYC & Limit Guard ───────────────────────────────────────────────────
  const guard = await kycGuard(userId, params.amountUsdc);
  if (!guard.allowed) {
    throw Object.assign(
      new Error(guard.message),
      { reason: guard.reason },
    );
  }
  // Never empty here: an empty list was refused before the funds check.
  const providersToTry = candidates;
  let lastError: unknown = new Error("No off-ramp provider available");

  const skipped: string[] = [];
  // Only the provider the reviewed quote was struck with can reuse that quote.
  const firstChoice = pinned ?? providersToTry[0];

  for (const provider of providersToTry) {
    try {
      // Fee config for this provider. For on-chain collection, resolve the treasury address
      // for the settlement chain BEFORE creating an order — fail-closed on a misconfig so we
      // never create a payout we can't take our fee on (this just moves to the next provider).
      //
      // This is the quietest way a provider drops out: with no treasury configured, the
      // provider is skipped before an order exists, so nothing appears in the ledger and the
      // only trace is this log line. Name it explicitly — an unconfigured treasury looks
      // exactly like "the provider doesn't support this corridor" from the outside.
      const feeCfg = getProviderFee(provider, params.fiatCurrency);
      if (params.confirmedFeePercent != null && feeCfg.percent > params.confirmedFeePercent + 1e-9) {
        skipped.push(`${provider}: charges more than the confirmed fee`);
        console.warn(`[Action] executeOffRamp: SKIPPING ${provider} — it charges more than the user confirmed.`);
        continue;
      }
      let feeAddress: string | undefined;
      if (feeCfg.collection === "onchain" && feeCfg.percent > 0) {
        try {
          feeAddress = resolveFeeTreasury(provider, params.network);
        } catch (feeErr) {
          const detail = feeErr instanceof Error ? feeErr.message : String(feeErr);
          skipped.push(`${provider}: ${detail}`);
          console.error(
            `[Action] executeOffRamp: SKIPPING ${provider} — fee treasury not configured for ` +
              `${params.network}. Set ${provider.toUpperCase()}_FEE_TREASURY_${params.network.toUpperCase()}. ${detail}`,
          );
          continue;
        }
      }

      // ── Pre-flight the beneficiary, BEFORE an order exists ──────────────
      //
      // A deferred payout attaches no beneficiary until after the user's deposit lands, so the
      // provider's own validation happens too late to protect them: a bad code surfaces as
      // "Invalid beneficiary bank_code" with the money already in and no payout to show for it.
      //
      // This resolve IS that pre-flight. `pickBank` only ever returns a code taken from this
      // provider's own institution list, so a non-null result is proof the provider can address
      // it; null means it cannot, and we move to the next provider with nothing deposited.
      const resolved = await Ramp.resolveBank(
        provider,
        { code: params.bank.bankCode, name: params.bank.bankName },
        params.fiatCurrency,
        params.payoutCountry,
      );
      if (!resolved) {
        const reason = `no bank matching "${params.bank.bankName}" for ${params.fiatCurrency}`;
        lastError = new Error(`${provider} has ${reason}`);
        skipped.push(`${provider}: ${reason}`);
        console.warn(
          `[Action] executeOffRamp: SKIPPING ${provider} — ${(lastError as Error).message}. ` +
            `Refused before any order was created, so nothing can be deposited against it.`,
        );
        continue;
      }
      // The flat fee depends on the rail, known only once the bank is resolved. Brails' comes
      // from the order's own quote, so it is held to the confirmed fee once the order exists.
      if (
        provider !== "brails" &&
        params.confirmedCorridorFee != null &&
        getCorridorFee(provider, params.fiatCurrency, payoutRailOf(resolved.code)) > params.confirmedCorridorFee + 1e-9
      ) {
        skipped.push(`${provider}: charges more than the confirmed fee`);
        console.warn(`[Action] executeOffRamp: SKIPPING ${provider} — it charges more than the user confirmed.`);
        continue;
      }

      const created = await Ramp.createOffRampOrderFor(provider, {
        amountUsdc: params.amountUsdc,
        fiatAmount: params.fiatAmount,
        inputMode: params.inputMode,
        bank: {
          accountNumber: params.bank.accountNumber,
          bankCode: resolved.code,
          accountName: params.bank.accountName,
          memo: params.bank.memo,
        },
        userRefundAddress: params.userRefundAddress,
        userEmail: userEmail,
        fiatCurrency: params.fiatCurrency,
        payoutCountry: params.payoutCountry,
        network: params.network,
        // Only the provider the quote was struck with can reuse it; a fallback provider
        // re-quotes from scratch, and the order carries whatever IT will pay out.
        quoteId: firstChoice === provider ? params.quoteId : undefined,
        quoteReference: firstChoice === provider ? params.quoteReference : undefined,
      });

      // The order's own fee, which can differ from the one checked above: Brails' comes from the
      // order's fresh quote. Nothing has been sent against the order yet, so it can be dropped.
      if (params.confirmedCorridorFee != null && Number(created.providerFee ?? 0) > params.confirmedCorridorFee + 1e-9) {
        skipped.push(`${provider}: its order charges more than the confirmed fee`);
        console.warn(`[Action] executeOffRamp: SKIPPING ${provider} — order ${created.id} charges ${created.providerFee}, more than confirmed.`);
        continue;
      }

      const isFiat = params.inputMode === "fiat" && !!params.fiatAmount;
      const finalAmountUsdc = isFiat ? Number(created.amount || params.amountUsdc) : params.amountUsdc;

      // ── The one payout figure ────────────────────────────────────────────
      // The provider that will PAY decides what the beneficiary receives, so that is what the
      // receipt records. Anything computed here from a display rate is an estimate, and
      // recording an estimate is exactly how the receipt came to disagree with the payout.
      const settled = await resolvePayoutFiat(created, provider, {
        amountUsdc: finalAmountUsdc,
        fiatCurrency: params.fiatCurrency,
        network: params.network,
        quotedBy: params.quotedBy,
        fiatAmount: params.fiatAmount,
        exchangeRate: params.exchangeRate,
      });

      // The order carries the settling provider's own figure back to the browser, so the
      // confirm screen shows what THIS provider pays even when it is not the one that quoted.
      if (settled.fiatAmount != null) {
        created.fiatAmount = String(settled.fiatAmount);
        created.fiatRate = settled.exchangeRate;
      }

      // Platform fee on the base amount (resolved server-side so the client can execute it
      // without reading secret env). Embedded in the order for the transfer step.
      //
      // Referral benefits are applied HERE, against the corridor's own rate, because this is
      // the figure the order carries and the user is charged. A referee inside their fee-free
      // allowance pays nothing; a referrer holding credits pays the remainder less those
      // credits. See lib/referrals/benefits.ts for why the waiver is spent before the credit.
      const benefit = await resolveWithdrawalFee({
        userId,
        volumeUsdc: finalAmountUsdc,
        feePercent: feeCfg.percent,
      });
      const fee = benefit.feeUsdc;

      // A fully waived fee means no fee leg at all, not a zero-value transfer to the
      // treasury — which would burn gas to move nothing and show up as a transaction the
      // user cannot explain.
      if (fee > 0) {
        created.fee = {
          percent: feeCfg.percent,
          usdc: fee.toFixed(6),
          collection: feeCfg.collection,
          address: feeAddress,
        };
      }

      if (benefit.waivedVolumeUsdc > 0 || benefit.creditAppliedUsdc > 0) {
        console.log(
          `[Referrals] withdrawal ${created.id}: waived ${benefit.waivedVolumeUsdc} volume, ` +
            `${benefit.creditAppliedUsdc} credit — fee ${benefit.standardFeeUsdc} -> ${fee}`,
        );
      }

      // Seal where this money is going, for EVERY withdrawal.
      //
      // Two different failures need it, and only the first was originally in scope:
      //
      //   1. A deferred payout (Stellar) has no beneficiary attached yet and relies on the
      //      browser to supply one once the deposit clears. A dropped connection there used to
      //      strand the money outright.
      //   2. ANY payout can fail after the user's deposit has landed, on any chain. That leaves
      //      a debt, and settling it by paying the bank — which is what the user actually asked
      //      for — needs the account number. `withdrawals` stores only a mask, so without this
      //      the sole remaining option is reversing USDC the user never asked to have back.
      //
      // Sealing only when `deferredInitialize` was true meant only Stellar was covered. Three of
      // the first four real debts were on Base and had nothing recoverable but `******9077`.
      //
      // Encrypted at rest, and cleared the moment the withdrawal completes — see the scrub in
      // triggerWithdrawalNotifications.
      const { sealBeneficiary } = await import("@/lib/ramp/beneficiary-vault");
      const pendingBeneficiary = sealBeneficiary({
        accountNumber: params.bank.accountNumber,
        accountName: params.bank.accountName,
        bankName: params.bank.bankName,
        memo: params.bank.memo,
      });

      const { recordWithdrawal } = await import("@/lib/supabase/transactions");
      await recordWithdrawal({
        userEmail: userEmail,
        pendingBeneficiary,
        amountUsdc: finalAmountUsdc,
        fiatCurrency: params.fiatCurrency,
        fiatAmount: settled.fiatAmount,
        exchangeRate: settled.exchangeRate,
        bankAccountMasked: params.bank.accountNumber.replace(/.(?=.{4})/g, "*"),
        institutionCode: resolved.code,
        status: "processing",
        paycrestOrderId: created.id,
        sourceChain: params.network,
        consolidated: params.consolidated,
        provider: created.provider,
        bitnobQuoteId: created.provider === "bitnob" ? created.providerRef : undefined,
        // Kept for Brails too: its address is the customer's for good, and this row is where the
        // next withdrawal finds it (Brails mints a new one on every request otherwise).
        bitnobDepositAddress:
          created.provider === "bitnob" || created.provider === "brails"
            ? created.providerAccount?.receiveAddress
            : undefined,
        depositMemo: created.providerAccount?.memo,
        feeUsdc: feeCfg.percent > 0 ? fee : undefined,
        feePercent: feeCfg.percent > 0 ? feeCfg.percent : undefined,
        // What the provider itself deducts on this corridor. Subtracted from our fee before a
        // referral commission is worked out, so a corridor that costs more to serve cannot
        // fund a commission out of margin that is not there.
        corridorFeeUsdc: Number(created.providerFee ?? 0),
        memo: params.bank.memo || undefined,
      });

      // Spend the benefits against the order that now exists. Done here rather than on
      // settlement because the discounted fee is already baked into that order — leaving the
      // balance intact until then would let a second withdrawal, started before this one
      // finished, be quoted against the same allowance. A failed withdrawal gets it back;
      // see releaseBenefits, wired into the payout webhooks.
      //
      // Nothing from here on may throw the order away: it exists and is recorded, so a failure
      // here falling into the catch below would create a second order for the same money.
      try {
        if (benefit.waivedVolumeUsdc > 0 || benefit.creditAppliedUsdc > 0) {
          const { data: row } = await supabaseAdmin
            .from('withdrawals')
            .select('id')
            .eq('provider_order_id', created.id)
            .maybeSingle();

          if (row?.id) {
            await spendBenefits({
              userId,
              withdrawalId: row.id,
              waivedVolumeUsdc: benefit.waivedVolumeUsdc,
              creditAppliedUsdc: benefit.creditAppliedUsdc,
            });
          }
        }

        // A withdrawal is the clearest possible "the owner is here", so it extends THIS device's
        // session — and only this one. Money arriving never does.
        await markSessionTransacted(params.accessToken);
      } catch (afterErr) {
        console.error(`[Action] executeOffRamp: order ${created.id} created, but a follow-up step failed:`, afterErr);
      }

      console.log(`[Action] executeOffRamp: order ${created.id} created on ${provider}`);
      return { order: created, provider };
    } catch (e) {
      lastError = e;
      console.error(`[Action] executeOffRamp: ${provider} failed, trying next:`, e);
    }
  }
  if (pinned) {
    // Something the user can fix (wrong account, below a limit) is said, as before: re-pricing
    // elsewhere would hide it and leave this provider out of their prices for no reason.
    // Downtime (5xx, a timeout, "unavailable") is the provider's, and is re-priced.
    const status = (lastError as { status?: number } | null)?.status ?? 0;
    const raw = lastError instanceof Error ? lastError.message : String(lastError);
    // So is a provider skipped before it was even asked (fee above the confirmed one, no fee
    // treasury, bank not on its list): nothing the user can do, so price it elsewhere.
    const down =
      skipped.length > 0 ||
      status >= 500 ||
      (lastError as Error | null)?.name === "TimeoutError" ||
      /unavailable|timed? ?out|try again later/i.test(raw);
    const actionable = down ? null : toUserSafeMessage(raw);
    if (actionable) throw new Error(actionable);
    console.warn(`[Action] executeOffRamp: ${pinned} could not take the order; asking the client to re-price.`);
    return { requote: true, unavailable: pinned };
  }
  // Every capable provider dropped out. Log why (config vs. genuine failure) so an
  // unconfigured corridor is distinguishable from a provider outage.
  if (skipped.length > 0) {
    console.error(
      `[Action] executeOffRamp: no provider could settle ${params.fiatCurrency} on ` +
        `${params.network}. Skipped for configuration:\n` +
        skipped.map((sk) => `  • ${sk}`).join("\n"),
    );
  }

  const rawMessage = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(
    toUserSafeMessage(rawMessage) ??
      `Withdrawals to ${params.fiatCurrency} are unavailable right now. Please try again later.`,
  );
}

/**
 * Verify a bank account (account number → account name).
 *
 * Providers are tried in the order that can actually serve this currency. The generic router
 * fallback isn't currency-aware, so an RWF lookup was being sent to a provider that doesn't
 * cover Rwanda, where it hung until the gateway timed out — and because that fallback's last
 * call is unguarded, the error escaped and took the page down with a 500 instead of showing
 * as a failed verification.
 */
export async function verifyBankAccount(
  institution: string,
  accountNumber: string,
  currency?: string,
  provider?: RampProviderName,
  /**
   * Settlement chain, when known. Constrains the candidates to providers that can ACTUALLY
   * settle this withdrawal — verifying against one that cannot is how a user passed a bank
   * check and then had the payout rejected by a different provider, after depositing.
   */
  network?: string,
  /** The bank's name, so a provider other than the one `institution` came from can find it. */
  bankName?: string,
  /** The payout country, so the bank is looked up in that country's list. */
  country?: string,
) {
  const fiat = currency ?? "NGN";

  // Checked before any provider is asked: one that resolves a wrong-length number would show
  // a verified name for an account the payout cannot pay. See lib/ramp/bank-account.
  // The same currency the lookup below uses, default included: a call that names none is looked
  // up as Nigerian, so it is held to the Nigerian length rule too. Checking one currency and
  // looking up another is how a wrong-length number got a verified name.
  const accountProblem = bankAccountProblem(fiat, accountNumber);
  if (accountProblem) throw new Error(accountProblem);

  // The caller's pinned provider first (the withdraw flow resolved the bank code against it),
  // then everything else that supports this currency ON THIS CHAIN.
  const ordered = await Ramp.offRampProviderOrder(fiat, network).catch(
    () => [] as RampProviderName[],
  );
  // A form loaded before a provider was paused may still name it; it is left out, not tried.
  const candidates = [
    ...(provider && !isOffRampPaused(provider) ? [provider] : []),
    ...ordered.filter((p) => p !== provider),
  ];
  if (candidates.length === 0) candidates.push("paycrest");

  const failures: { provider: RampProviderName; message: string }[] = [];
  for (const p of candidates) {
    try {
      // Each provider is asked with ITS code for the bank, the same one a payout through it
      // would use — the raw code is only ever valid at the provider whose list it came from.
      const bank = await Ramp.resolveBank(p, { code: institution, name: bankName }, fiat, country);
      if (!bank) {
        failures.push({ provider: p, message: `does not list "${bankName || institution}"` });
        continue;
      }
      const result = await Ramp.verifyAccountFor(p, bank.code, accountNumber, fiat);
      const name =
        typeof result?.data === "string" ? result.data : result?.data?.accountName;
      if (name) return result;
      failures.push({ provider: p, message: "no account name returned" });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      failures.push({ provider: p, message });
    }
  }

  console.error(
    `[Action] verifyBankAccount failed for ${fiat} / ${institution}:\n` +
      failures.map((f) => `  • ${f.provider}: ${f.message}`).join("\n"),
  );

  // Prefer a specific failure over a vague one. "temporarily unavailable" is true but useless,
  // and when it came from a provider tried *after* the right one it actively hid the answer.
  const isVague = (m: string) =>
    /temporarily unavailable|didn't respond|couldn't reach|unexpected response|try again shortly/i.test(m);
  const chosen = failures.find((f) => !isVague(f.message)) ?? failures[0];

  throw new Error(
    toUserSafeMessage(chosen?.message) ??
      "We couldn't verify this account. Check the details and try again.",
  );
}

/**
 * Ordered list of off-ramp providers to try for a currency (pinned flow). The withdraw
 * flow uses the first; on failure it re-resolves the bank for the next (see `pickBank`).
 */
export async function getOffRampProviderOrder(
  currency: string = "NGN",
): Promise<RampProviderName[]> {
  return Ramp.offRampProviderOrder(currency);
}

/**
 * Which of a destination's networks this user cannot use until they verify their identity.
 *
 * Some Brails corridors need the sender's verified name (`brailsNeedsSender`). A user Brails can
 * build a sender for is never gated. For anyone else, a network is still usable when another
 * provider can pay it — the withdrawal simply goes there. Only networks Brails alone pays are
 * returned, so the form can send the user to verification instead of to an order no provider
 * would take.
 */
export async function getKycGatedNetworks(currency: string, country: string): Promise<string[]> {
  const { brailsNeedsSender } = await import("@/lib/ramp/providers/brails");
  // Paused, Brails pays no network, so none is gated behind verifying for it.
  if (!country || !brailsNeedsSender(country) || isOffRampPaused("brails")) return [];

  const session = await requireUserId().catch(() => null);
  if (!session) return [];
  // The same check the order makes, not just the KYC status: an approved user whose verified
  // document gives no usable name or country cannot be paid there either.
  const { brailsSenderFor } = await import("@/lib/ramp/brails-sender");
  if (await brailsSenderFor({ id: session.userId }).catch(() => null)) return [];

  // Each provider's list once, in parallel; the gated networks are Brails' own that no other
  // provider can pay.
  const others = (await Ramp.offRampProviderOrder(currency)).filter((p) => p !== "brails");
  const listFor = (p: RampProviderName) =>
    Ramp.institutionsFor(p, currency, country)
      .then((r) => r.data)
      .catch(() => [] as RampInstitution[]);
  const [brailsList, ...otherLists] = await Promise.all([listFor("brails"), ...others.map(listFor)]);
  return brailsList
    .filter((inst) => !otherLists.some((list) => pickBank(list, { code: inst.code, name: inst.name }, country)))
    .map((inst) => inst.institutionCode || inst.code);
}

/**
 * UTILITIES
 */
export async function getInstitutions(
  currency: string = "NGN",
  provider?: RampProviderName,
  /** ISO-3166 country the user chose — disambiguates a currency shared by several. */
  country?: string,
) {
  if (provider) {
    try {
      const res = await Ramp.institutionsFor(provider, currency, country);
      if (res.data && res.data.length > 0) return res;
    } catch (err) {
      console.warn(
        `[Action] getInstitutions: ${provider} failed for ${currency}, attempting fallback`,
        err,
      );
    }
  }
  return await Ramp.getInstitutions(currency, country);
}

export async function getCurrencies() {
  return await Ramp.getCurrencies();
}

/** Payout destinations as countries — see `Ramp.getPayoutCountries`. */
export async function getPayoutCountries() {
  return await Ramp.getPayoutCountries();
}

/** Currencies the deposit (on-ramp) form may offer — only corridors a provider can fulfil. */
export async function getOnRampCurrencies() {
  return await Ramp.getOnRampCurrencies();
}

/**
 * Whether a deposit in this currency can be filled right now. Supported does not mean liquid —
 * see Ramp.isOnRampAvailable.
 */
export async function isOnRampAvailable(
  currency: RampCurrency,
  amountUsdc?: number,
): Promise<boolean> {
  return await Ramp.isOnRampAvailable(currency, amountUsdc);
}

/**
 * Chains a withdrawal can settle USDC on. Drives withdrawal routing dynamically instead of a
 * hardcoded network list.
 *
 * Given a currency, the answer comes from the providers that can still serve THAT corridor —
 * not from whichever provider happens to be primary. Without a currency it falls back to the
 * general list, which is what a caller with no corridor in mind should get.
 *
 * The providers' lists state what *they* support; the filter states what *we* enable.
 * Ethereum L1 is off (see BRIDGE_DISABLED_CHAINS in lib/circle/gateway), and since we
 * no longer track L1 balances it must not reach the withdrawal source picker either.
 */
export async function getRampNetworks(
  currency?: RampCurrency,
): Promise<string[]> {
  const FALLBACK = ["base", "polygon" /* , "ethereum" */];
  try {
    // Per currency when one is given: the chains depend on which providers can still serve
    // that corridor, not on what the primary provider supports in general. Without this a
    // KES withdrawal was offered Stellar — a chain no KES provider can settle on.
    const networks = (
      currency
        ? await Ramp.settlementNetworksForCurrency(currency)
        : await Ramp.getSettlementNetworks()
    ).filter(isBridgeable);
    return networks.length > 0 ? networks : FALLBACK;
  } catch {
    return FALLBACK;
  }
}

/**
 * Finalize a Bitnob payout, but ONLY once its on-chain deposit has actually settled.
 *
 * Bitnob accepts `finalize` as soon as a deposit is *detected*, so calling it on transaction
 * broadcast released payouts before the money arrived. We verify settlement ourselves first.
 *
 * With no address or tx hash there is nothing to verify against, so we refuse rather than
 * guess; the webhook and reconcile cron re-drive it later from `provider_metadata`.
 */
export async function finalizeBitnobPayoutAction(
  quoteId: string,
  deposit?: {
    address?: string;
    txHash?: string;
    /** What the payout will debit — base + Bitnob corridor fee. */
    amountUsdc?: number;
  },
): Promise<boolean> {
  if (!quoteId) return false;
  const { getBitnobClient } = await import("@/lib/bitnob/client");
  const client = getBitnobClient();

  if (!deposit?.address && !deposit?.txHash) {
    console.error(
      `[Action] finalizeBitnobPayoutAction: REFUSING to finalize ${quoteId} — no deposit ` +
        `address or tx hash to verify against. Payout stays pending_address_deposit; the ` +
        `webhook/reconcile cron will re-drive it.`,
    );
    return false;
  }

  for (let attempt = 1; attempt <= 15; attempt++) {
    const settled = await client
      .findSettledDeposit({
        address: deposit.address,
        txHash: deposit.txHash,
        minAmountUsdc: deposit.amountUsdc,
      })
      .catch((e) => {
        console.warn(`[Action] finalizeBitnobPayoutAction: deposit lookup failed:`, e);
        return null;
      });

    if (!settled) {
      console.log(
        `[Action] finalizeBitnobPayoutAction: deposit for ${quoteId} not settled yet ` +
          `(attempt ${attempt}/15) — holding payout.`,
      );
      await new Promise((r) => setTimeout(r, 4000));
      continue;
    }

    console.log(
      `[Action] finalizeBitnobPayoutAction: deposit ${settled.reference} settled ` +
        `(${settled.amountUsdc} USDC) — finalizing ${quoteId}.`,
    );
    try {
      await client.finalizePayout(quoteId);
      console.log(`[Action] finalizeBitnobPayoutAction: payout finalized for ${quoteId}`);
      return true;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/pending_address_deposit|cannot transition/i.test(msg)) {
        // Deposit is settled on our side but Bitnob hasn't opened the transition yet.
        console.log(`[Action] finalizeBitnobPayoutAction: ${quoteId} not transitionable yet (attempt ${attempt}/15)...`);
        await new Promise((r) => setTimeout(r, 4000));
        continue;
      }
      console.error(`[Action] finalizeBitnobPayoutAction failed for ${quoteId}:`, msg);
      return false;
    }
  }
  console.warn(
    `[Action] finalizeBitnobPayoutAction: gave up waiting on the deposit for ${quoteId} — ` +
      `NOT finalized. Reconcile cron will retry.`,
  );
  return false;
}

/**
 * Settle an off-ramp whose `initialize` was deferred, once its deposit has landed.
 *
 * This is the browser-driven path. Its job is authorisation — proving the caller owns the
 * withdrawal they are settling — after which `completeDeferredPayout` runs the verification
 * gates and creates the payout. The reconcile cron calls the same helper when the browser
 * never comes back.
 */
export async function settleDeferredBitnobPayoutAction(params: {
  quoteId: string;
  /** Our own order reference (`offramp_…`), which is also the withdrawal's provider_order_id. */
  orderId: string;
  /** Hash of the user's transfer to the deposit address. */
  txHash: string;
  /** What the payout debits: base + corridor fee. The deposit must cover it. */
  requiredUsdc: number;
  network: RampNetwork;
  fiatCurrency: RampCurrency;
  bank: { accountNumber: string; accountName: string; bankName: string; memo?: string };
  accessToken?: string;
}): Promise<{ ok: boolean; reason?: string }> {
  const session = await requireUserId(params.accessToken);

  if (!params.quoteId || !params.txHash) {
    return { ok: false, reason: "missing quote or transfer hash" };
  }

  const { supabaseAdmin } = await import("@/lib/supabase/adminClient");
  const { resolveSupabaseUserId } = await import("@/lib/kyc/guard");
  // ── The withdrawal must be this user's ────────────────────────────────────
  // Identity comes from the session, never the caller's payload: otherwise anyone could settle
  // someone else's pending quote against a deposit they did not make.
  const userId = await resolveSupabaseUserId(session.email ?? session.userId);
  const { data: row } = await supabaseAdmin
    .from("withdrawals")
    .select("id, user_id, tx_hash")
    .eq("provider", "bitnob")
    .eq("provider_order_id", params.orderId)
    .maybeSingle();

  // `!userId` is part of the condition, not a reason to skip it.
  //
  // This read `(userId && row.user_id !== userId)`, so a signed-in caller whose Supabase row
  // could not be resolved short-circuited the comparison to false and settled whatever order
  // id they passed — authenticated, but against somebody else's withdrawal. An identity we
  // cannot resolve is a refusal, never a pass.
  if (!row || !userId || row.user_id !== userId) {
    console.error(
      `[Action] settleDeferredBitnobPayout: ${params.orderId} does not belong to the caller — refusing.`,
    );
    return { ok: false, reason: "withdrawal not found for this account" };
  }

  // Gates, initialize and finalize all live in lib/ramp/deferred-settle — shared with the
  // reconcile cron, which recovers this exact flow when the browser never comes back.
  const { completeDeferredPayout } = await import("@/lib/ramp/deferred-settle");
  return completeDeferredPayout(
    {
      rowId: row.id,
      quoteId: params.quoteId,
      orderId: params.orderId,
      txHash: params.txHash,
      requiredUsdc: params.requiredUsdc,
      network: params.network,
      fiatCurrency: params.fiatCurrency,
      bank: {
        accountNumber: params.bank.accountNumber,
        accountName: params.bank.accountName,
        bankName: params.bank.bankName,
        memo: params.bank.memo,
      },
      userEmail: session.email,
      currentTxHash: row.tx_hash,
    },
    "[Action] settleDeferredBitnobPayout:",
  );
}



