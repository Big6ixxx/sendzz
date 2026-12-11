import { SOLANA_RECIPIENT_NEEDS_ACCOUNT } from '@/lib/solana/recipient-messages';
import { MIN_TRANSACTION_MESSAGE } from '@/lib/transaction-minimum';
import { GENERIC_ERROR_MESSAGE, toUserSafeMessage } from './sanitize';
import { reportClientError } from './report';
import { classifySolanaSendError } from '@/lib/solana/send-errors';

/**
 * Centralized app error classifier for Sendzz.
 *
 * Converts ALL raw errors — blockchain reverts, UserOperation failures, Circle/Privy
 * errors, network issues — into safe, human-readable messages.
 *
 * Rules:
 *  - Always logs the FULL raw error to console.error for debugging.
 *  - NEVER surfaces raw calldata, hex strings, or stack traces to users.
 *  - Returns a short, actionable message the user can understand.
 *
 * Usage (anywhere in the app):
 *   import { parseAppError, isUserCancelled } from '@/lib/errors/appErrors';
 *
 *   } catch (err) {
 *     if (!isUserCancelled(err)) toast.error(parseAppError(err));
 *   }
 */

export interface AppError {
  message: string;
  category:
    | 'user_cancelled'
    | 'already_processed'
    | 'attestation_pending'
    | 'attestation_expired'
    | 'broadcast_unconfirmed'
    | 'blockhash_expired'
    | 'sponsor_refused'
    | 'ata_rent_limited'
    | 'ata_rent_used'
    | 'ata_rent_external'
    | 'ata_claim_used'
    | 'ata_rent_busy'
    | 'ata_claim_busy'
    | 'wallet_not_ready'
    | 'wallet_not_registered'
    | 'insufficient_funds'
    | 'destination_not_ready'
    | 'network'
    | 'rate_limit'
    | 'service_unavailable'
    | 'contract_revert'
    | 'validation'
    | 'unknown';
  isSilent: boolean;
  isAlreadyProcessed: boolean;
}

export const GAS_POLICY_LIMIT = /exceeded max [\w ]{1,40}? of the policy/i;

/** The gas sponsor refused because a policy limit was reached ("Exceeded max daily transaction of the policy"). */
export function isGasPolicyLimit(message: string): boolean {
  return GAS_POLICY_LIMIT.test(message);
}

function raw(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * Last line of defence before an unrecognised message is shown verbatim.
 *
 * Anything that smells like machine output — hex blobs, addresses, XDR, event logs,
 * stack traces, JSON, or just too much text — gets replaced by the generic message.
 * Users should never see a Soroban diagnostic dump or a viem revert payload.
 */
function looksTechnical(message: string): boolean {
  if (message.length > 120) return true;
  if (/[\n\r{}[\]]/.test(message)) return true;
  if (/0x[0-9a-f]{6,}/i.test(message)) return true;
  // Base58/base32 chain identifiers: Stellar G.../C..., Solana pubkeys
  if (/\b[A-Z2-7]{40,}\b/.test(message)) return true;
  if (/\b[1-9A-HJ-NP-Za-km-z]{32,}\b/.test(message)) return true;
  if (/\b(topics|xdr|scval|calldata|abi|rpc|panic|at\s+\w+\.\w+)\b/i.test(message)) return true;
  if (/^(Error|TypeError|RangeError|SyntaxError):/.test(message)) return true;
  if (/\b(details|version):\s|\bviem@|json is not a valid request object/i.test(message)) return true;
  return false;
}

/**
 * Classify `err` and, unless it is a silent cancellation, report it to the server log: the
 * flows that reach here run in the browser, where no one but the user would ever see them.
 */
export function classifyAppError(err: unknown): AppError {
  const result = classify(err);
  if (!result.isSilent) reportClientError(err, result.message);
  return result;
}

/** The user-safe message for `err`, without reporting it — for callers that report in bulk. */
export function friendlyErrorMessage(err: unknown): string {
  return classify(err).message;
}

function classify(err: unknown): AppError {
  const rawMsg = raw(err);
  const msg = rawMsg.toLowerCase();
  console.error('[App Error Raw Message]:', rawMsg);
  console.error('[App Error Object]:', err);

  // The open tab was loaded from an earlier deploy, so the server no longer has the action it
  // is calling. Nothing ran — the call was refused before it reached our code — and only a
  // reload fixes it.
  if (msg.includes('failed to find server action') || (msg.includes('server action') && msg.includes('was not found'))) {
    return { message: 'Sendzz was just updated. Please refresh the page and try again.', category: 'validation', isSilent: false, isAlreadyProcessed: false };
  }

  if (
    msg.includes('user rejected') ||
    msg.includes('user denied') ||
    msg.includes('rejected the request') ||
    msg.includes('cancelled') ||
    msg.includes('canceled') ||
    msg.includes('user cancelled')
  ) {
    return { message: 'Transaction cancelled.', category: 'user_cancelled', isSilent: true, isAlreadyProcessed: false };
  }

  if (
    msg.includes('unauthorized') ||
    msg.includes('autherror') ||
    msg.includes('invalid access token') ||
    msg.includes('jwt expired')
  ) {
    return { message: 'Your session expired. Please refresh the page to continue.', category: 'validation', isSilent: false, isAlreadyProcessed: false };
  }

  // ── Solana ──────────────────────────────────────────────────────────────────
  //
  // Before the CCTP checks below on purpose: the RPC's "This transaction has already been
  // processed" is a duplicate broadcast, not CCTP's "message already received", and must not be
  // reported as a delivered bridge. And before the generic insufficient-funds check: our fee
  // payer running out of SOL is not the user's balance.
  if (msg.includes('sponsor_refused') || msg.includes('cannot be sponsored')) {
    return { message: "This transfer isn't one we can cover the network fee for. Please contact support if this keeps happening.", category: 'sponsor_refused', isSilent: false, isAlreadyProcessed: false };
  }
  if (msg.includes('ata_rent_used')) {
    return { message: "We already set up a USDC account for this Solana address once, and it has since been closed. Ask the recipient to set it up again themselves, or send on another network.", category: 'ata_rent_used', isSilent: false, isAlreadyProcessed: false };
  }
  if (msg.includes('ata_rent_external')) {
    return { message: SOLANA_RECIPIENT_NEEDS_ACCOUNT, category: 'ata_rent_external', isSilent: false, isAlreadyProcessed: false };
  }
  if (msg.includes('ata_claim_used')) {
    return { message: "Your Solana USDC account was closed after we set it up, so we cannot set it up again. Please contact support.", category: 'ata_claim_used', isSilent: false, isAlreadyProcessed: false };
  }
  if (msg.includes('ata_claim_busy')) {
    return { message: "Your Solana USDC account is still being set up. Please try again in a few minutes.", category: 'ata_claim_busy', isSilent: false, isAlreadyProcessed: false };
  }
  if (msg.includes('ata_rent_busy')) {
    return { message: "This Solana address is still being set up from an earlier transfer. Please try again in a few minutes.", category: 'ata_rent_busy', isSilent: false, isAlreadyProcessed: false };
  }
  if (msg.includes('ata_rent_limited')) {
    return { message: "You've reached this month's limit for sending to new Solana addresses. Ask the recipient to set up their USDC account first, or send on another network.", category: 'ata_rent_limited', isSilent: false, isAlreadyProcessed: false };
  }
  if (msg.includes('below_minimum')) {
    return { message: MIN_TRANSACTION_MESSAGE, category: 'validation', isSilent: false, isAlreadyProcessed: false };
  }
  {
    const solana = classifySolanaSendError(rawMsg);
    if (solana?.code === 'blockhash_expired') {
      return { message: solana.message, category: 'blockhash_expired', isSilent: false, isAlreadyProcessed: false };
    }
    if (solana?.code === 'already_landed') {
      return { message: solana.message, category: 'broadcast_unconfirmed', isSilent: false, isAlreadyProcessed: false };
    }
    if (solana?.code === 'sponsor_unfunded') {
      return { message: solana.message, category: 'service_unavailable', isSilent: false, isAlreadyProcessed: false };
    }
    if (solana?.code === 'insufficient_usdc') {
      return { message: solana.message, category: 'insufficient_funds', isSilent: false, isAlreadyProcessed: false };
    }
  }
  // Admins are alerted when this is reported (app/api/client-error).
  if (isGasPolicyLimit(msg)) {
    return { message: 'Transfers are temporarily unavailable. Nothing was sent. Please try again later.', category: 'service_unavailable', isSilent: false, isAlreadyProcessed: false };
  }
  if (msg.includes('gas sponsor error') || msg.includes('gas station error')) {
    return { message: "We couldn't cover the network fee for this transfer right now. Nothing was sent — please try again shortly.", category: 'service_unavailable', isSilent: false, isAlreadyProcessed: false };
  }

  // A fast transfer's attestation is only valid for a short window on the destination chain.
  // Past it the signature is refused permanently, so retrying is useless until Circle signs the
  // message again — which is what the caller does on seeing this category. The message must not
  // say "try again": it said exactly that for months while every retry failed identically.
  if (
    msg.includes('message expired') ||
    msg.includes('must be re-signed') ||
    msg.includes('signature expired')
  ) {
    return { message: 'This transfer needs a fresh signature. We have requested one — your funds are safe, please check back in a minute.', category: 'attestation_expired', isSilent: false, isAlreadyProcessed: false };
  }

  if (
    msg.includes('nonce already used') ||
    msg.includes('message already received') ||
    msg.includes('message already processed') ||
    // The Stellar claim route sanitises Soroban errors before they reach the browser, so the
    // raw wordings above never survive the trip. Match its output and its error code too —
    // otherwise an already-claimed transfer falls through to the generic "couldn't complete"
    // branch below, and the user is told to retry something that can never succeed.
    msg.includes('already been claimed') ||
    msg.includes('already_claimed') ||
    msg.includes('already arrived')
  ) {
    return { message: 'This transfer was already processed. Please refresh your balance.', category: 'already_processed', isSilent: false, isAlreadyProcessed: true };
  }

  // Broadcast, not yet mined. The funds may already be moving, so this must never read as a
  // failure the user should retry — a retry here is how someone pays the same person twice.
  if (
    msg.includes('not confirmed within') ||
    msg.includes('waitforuseroperationreceipt') ||
    msg.includes('timed out while waiting for user operation')
  ) {
    return { message: 'Your transfer is still confirming on the network. Your funds are safe — please don\'t send it again; it will appear in your history shortly.', category: 'broadcast_unconfirmed', isSilent: false, isAlreadyProcessed: false };
  }

  if (
    msg.includes('pending_confirmations') ||
    msg.includes('attestation not found') ||
    msg.includes('still finalizing') ||
    msg.includes('attestation is still pending')
  ) {
    return { message: 'Transfer is still being verified. Please try again in 1–2 minutes.', category: 'attestation_pending', isSilent: false, isAlreadyProcessed: false };
  }

  if (
    msg.includes('no accounts') ||
    msg.includes('wallet not ready') ||
    msg.includes('privy wallet not ready') ||
    msg.includes('embedded wallet not found')
  ) {
    return { message: 'Your wallet is still loading. Please wait a moment and try again.', category: 'wallet_not_ready', isSilent: false, isAlreadyProcessed: false };
  }

  if (
    msg.includes('cannot find target wallet') ||
    msg.includes("wallet doesn't exist") ||
    msg.includes('wallet not registered')
  ) {
    return { message: 'Your wallet is being set up for the first time. Please try again in a few seconds.', category: 'wallet_not_registered', isSilent: false, isAlreadyProcessed: false };
  }

  // ── Stellar: the server isn't authorised to sign for the user's wallet ────
  if (
    msg.includes('no valid authorization signatures') ||
    msg.includes('authorization-signature') ||
    msg.includes('needs to authorise this app')
  ) {
    return { message: 'Your Stellar wallet still needs to authorise this app. Reload the page and try again.', category: 'destination_not_ready', isSilent: false, isAlreadyProcessed: false };
  }

  // ── Stellar: recipient can't hold USDC yet (no trustline) ─────────────────
  if (
    msg.includes('trustline') ||
    msg.includes('trust line') ||
    msg.includes('op_no_trust') ||
    msg.includes('not set up to receive')
  ) {
    return { message: "Your Stellar account isn't ready to receive USDC yet. We're finishing setup — please retry in a moment.", category: 'destination_not_ready', isSilent: false, isAlreadyProcessed: false };
  }

  // ── Stellar / Soroban host errors — always opaque, never user-facing ───────
  if (
    msg.includes('soroban') ||
    msg.includes('hosterror') ||
    msg.includes('error(contract') ||
    msg.includes('diagnostic event') ||
    msg.includes('escalating error') ||
    msg.includes('tx_failed') ||
    msg.includes('op_underfunded')
  ) {
    return { message: 'The claim could not be completed on Stellar right now. Your funds are safe — please try again shortly.', category: 'contract_revert', isSilent: false, isAlreadyProcessed: false };
  }

  if (
    msg.includes('useroperation') ||
    msg.includes('user operation') ||
    msg.includes('executing user operation') ||
    msg.includes('entrypoint')
  ) {
    if (msg.includes('simulatevalidation') || msg.includes('simulate validation'))
      return { message: "We couldn't cover the network fee for this transfer right now. Please try again in a moment.", category: 'service_unavailable', isSilent: false, isAlreadyProcessed: false };
    if (msg.includes('aa21') || msg.includes("didn't pay prefund") || msg.includes('prefund'))
      return { message: 'Insufficient funds to cover the network fee.', category: 'insufficient_funds', isSilent: false, isAlreadyProcessed: false };
    if (msg.includes('aa25') || msg.includes('invalid account nonce'))
      return { message: 'Transaction conflict detected. Please wait a moment and try again.', category: 'unknown', isSilent: false, isAlreadyProcessed: false };
    if (msg.includes('json is not a valid request object'))
      return { message: 'Transfer service is temporarily unavailable. Please try again shortly.', category: 'service_unavailable', isSilent: false, isAlreadyProcessed: false };
    return { message: 'Transaction could not be completed. Please try again.', category: 'contract_revert', isSilent: false, isAlreadyProcessed: false };
  }

  if (
    msg.includes('insufficient funds') ||
    msg.includes('insufficient balance') ||
    msg.includes('gas required exceeds') ||
    msg.includes('fee too low') ||
    msg.includes('underpriced')
  ) {
    return { message: 'Insufficient balance to complete this action.', category: 'insufficient_funds', isSilent: false, isAlreadyProcessed: false };
  }

  if (
    msg.includes('network error') ||
    msg.includes('fetch failed') ||
    msg.includes('econnrefused') ||
    msg.includes('timeout') ||
    msg.includes('failed to fetch') ||
    msg.includes('503') ||
    msg.includes('502')
  ) {
    return { message: 'Network issue. Please check your connection and try again.', category: 'network', isSilent: false, isAlreadyProcessed: false };
  }

  if (msg.includes('rate limit') || msg.includes('too many requests') || msg.includes('429')) {
    return { message: 'Too many requests. Please wait a moment and try again.', category: 'rate_limit', isSilent: false, isAlreadyProcessed: false };
  }

  if (
    msg.includes('execution reverted') ||
    msg.includes('revert') ||
    msg.includes('calldata') ||
    msg.includes('request arguments') ||
    (msg.includes('0x') && msg.length > 200)
  ) {
    return { message: 'Action could not be completed right now. Please try again.', category: 'contract_revert', isSilent: false, isAlreadyProcessed: false };
  }

  if (!looksTechnical(rawMsg)) {
    return { message: rawMsg, category: 'unknown', isSilent: false, isAlreadyProcessed: false };
  }

  // Only echo the original when it's clean — no provider names, no JSON, no request paths.
  // The raw text is already in the console for whoever is debugging.
  return {
    message: toUserSafeMessage(rawMsg) ?? GENERIC_ERROR_MESSAGE,
    category: 'unknown',
    isSilent: false,
    isAlreadyProcessed: false,
  };
}

/** Shorthand: returns just the user-safe message string */
export function parseAppError(err: unknown): string {
  return classifyAppError(err).message;
}

/** Returns true when the error is a silent user cancellation — no toast needed */
export function isUserCancelled(err: unknown): boolean {
  return classifyAppError(err).isSilent;
}
