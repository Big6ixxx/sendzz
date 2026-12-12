/**
 * Operational alerts to the people who can act on them.
 *
 * Separate from `templates.ts` on purpose: those are customer emails, with a shared base that
 * every one of them renders through. An operational alert has a different job and a different
 * audience, and wiring it into that base would put every customer email one edit away from an
 * internal message.
 *
 * Two alerts live here, and they are different shapes:
 *
 *   * A refund owed — an EVENT. It happens once, costs a user money, and needs somebody to
 *     send USDC back by hand. Nothing surfaced these before; the first was found because the
 *     user complained, hours later.
 *   * A referral treasury running low — a CONDITION. It stays true until the wallet is topped
 *     up, and the job that notices it runs hourly, so it goes through the cooldown in
 *     lib/ops/alert-cooldown.ts rather than being sent on every run.
 */
import { explorerTxUrl } from "@/lib/explorers";
import { baseTemplate, reasonRows, statusEmailContent } from "./templates";
import { parseAdminRecipients } from "./admin-recipients";
import { sendEmail } from "./sendEmail";

export interface RefundOwedAlert {
  withdrawalId: string;
  orderId: string | null;
  userEmail: string;
  owedUsdc: number;
  amountUsdc: number;
  feeUsdc: number;
  fiatAmount: number | null;
  fiatCurrency: string;
  chain: string | null;
  /** The user's transfer in — proof their money left, and what an operator verifies first. */
  txHash: string | null;
  /** Where to send it back, when we hold a wallet for that chain. */
  refundAddress: string | null;
  provider: string | null;
  /**
   * Where the fiat was headed, so the alert says which of the two settlements is even possible.
   *
   * An operator reading this on their phone should not have to open the console to find out
   * whether they can pay the bank or only reverse the USDC.
   */
  payout?: {
    accountNumber: string | null;
    accountName: string | null;
    bankName: string | null;
    masked: string | null;
    payable: boolean;
  } | null;
}

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Alert every admin that a refund is owed.
 *
 * Sent once per withdrawal: the caller is behind the same notification guard that stops a user
 * being told twice, so a webhook, the browser and the cron all noticing the same failure
 * produce one alert rather than three.
 *
 * Never throws. A failure to alert must not roll back the failure handling that produced it —
 * the debt is recorded in the database either way, and the admin dashboard lists it regardless.
 */
export async function sendRefundOwedAlert(alert: RefundOwedAlert): Promise<void> {
  try {
    // `ADMIN_EMAILS` alone: this alert fires when something is already broken, so it must
    // not depend on a database read to reach anyone.
    const to = parseAdminRecipients(process.env.ADMIN_EMAILS);
    if (to.length === 0) {
      console.error(
        "[AdminAlert] refund owed but NO admin recipients configured — set ADMIN_EMAILS. " +
          `Withdrawal ${alert.withdrawalId} owes ${alert.owedUsdc} USDC.`,
      );
      return;
    }

    const appUrl = process.env.NEXT_PUBLIC_APP_URL || "https://sendzz.io";
    const explorer = explorerTxUrl(alert.chain, alert.txHash);

    const fiat =
      alert.fiatAmount != null
        ? `${alert.fiatAmount.toLocaleString(undefined, { maximumFractionDigits: 2 })} ${alert.fiatCurrency}`
        : "—";

    const rows: Array<[string, string]> = [
      ['User', esc(alert.userEmail)],
      ['Owed', `${esc(alert.owedUsdc.toFixed(6))} USDC`],
      ['Payout + fee', `${esc(alert.amountUsdc.toFixed(6))} + ${esc(alert.feeUsdc.toFixed(6))}`],
      ['Was to receive', esc(fiat)],
      ['Chain', esc(alert.chain ?? '—')],
      ['Provider', esc(alert.provider ?? '—')],
      ['Order', esc(alert.orderId ?? '—')],
      [
        'Send back to',
        alert.refundAddress
          ? esc(alert.refundAddress)
          : `no ${esc(alert.chain ?? '')} wallet on file — ask the user`,
      ],
    ];
    // Where the money was going. Only worth rendering when we can actually reach it — a row
    // saying "******6462" invites an operator to try, and there is nothing there to try with.
    const p = alert.payout;
    if (p?.payable && p.accountNumber) {
      rows.push(['Pay bank', esc(p.accountNumber)]);
      if (p.bankName) rows.push(['Bank', esc(p.bankName)]);
      if (p.accountName) rows.push(['Account name', esc(p.accountName)]);
    } else {
      rows.push([
        'Pay bank',
        `not recoverable${p?.masked ? ` (only ${esc(p.masked)} on file)` : ''} — reverse the USDC instead`,
      ]);
    }

    if (alert.txHash) {
      rows.push([
        'Their deposit',
        explorer
          ? `<a href="${esc(explorer)}" target="_blank" rel="noopener noreferrer" style="color:#006633 !important;text-decoration:underline;">${esc(alert.txHash)}</a>`
          : esc(alert.txHash),
      ]);
    }

    const MONO = new Set(['Order', 'Send back to', 'Their deposit', 'Pay bank']);
    const tableRows = rows
      .map(
        ([label, value]) => `
      <tr>
        <td style="padding: 14px 0; font-size: 11px; font-weight: 700; color: #707070; text-transform: uppercase; border-bottom: 1px dashed #E2E8E0;">${label}</td>
        <td style="padding: 14px 0; text-align: right; font-size: 13px; font-weight: 700; color: #111111; border-bottom: 1px dashed #E2E8E0; word-break: break-all;${MONO.has(label) ? " font-family: 'Courier New', Courier, monospace;" : ''}">${value}</td>
      </tr>`,
      )
      .join('');

    // Rendered inside the same shell as every customer email, so an alert looks like it came
    // from Sendzz rather than from a script. Only the badge and headline colour differ: this is
    // the one email that means something is wrong.
    const html = baseTemplate(`
    <div>
      <table width="100%" border="0" cellpadding="0" cellspacing="0" style="margin-bottom: 24px;">
        <tr>
          <td align="left" valign="middle">
            <img src="${appUrl}/logo-black.svg" alt="Sendzz" width="90" style="display: block;">
          </td>
          <td align="right" valign="middle">
            <span style="background-color: #B42318; color: #ffffff !important; padding: 6px 14px; border-radius: 20px; font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.5px; display: inline-block;">Action required</span>
          </td>
        </tr>
      </table>

      <div style="text-align: center; margin: 32px 0;">
        <h1 style="font-size: 38px; font-weight: 950; color: #B42318; margin: 0; letter-spacing: -1.5px;">${esc(alert.owedUsdc.toFixed(6))} USDC</h1>
        <p style="font-size: 13px; color: #707070; margin: 6px 0 0 0;">owed back to a user</p>
      </div>

      <p style="font-size: 14px; line-height: 1.7; color: #3f3f3f; margin: 0 0 8px 0;">
        A withdrawal failed <strong>after</strong> the user's deposit landed. Their USDC has left
        their wallet and no payout was made, so it has to be sent back manually.
      </p>

      <table width="100%" border="0" cellpadding="0" cellspacing="0" style="margin-top: 16px; margin-bottom: 8px;">
        ${tableRows}
      </table>

      <table width="100%" border="0" cellpadding="0" cellspacing="0" style="margin-top: 28px;">
        <tr>
          <td align="center">
            <a href="${appUrl}/admin/refunds" target="_blank" rel="noopener noreferrer"
               style="background-color:#006633;color:#ffffff !important;padding:14px 32px;border-radius:12px;font-size:14px;font-weight:800;text-decoration:none;display:inline-block;">
              Open Refunds Owed
            </a>
          </td>
        </tr>
      </table>

      <p style="font-size: 12px; line-height: 1.7; color: #909090; margin: 20px 0 0 0; text-align: center;">
        Record the transfer hash there once sent. The withdrawal then shows as reversed, and it
        cannot be paid twice.
      </p>
    </div>
  `);

    const text = [
      `ACTION REQUIRED — refund owed: ${alert.owedUsdc.toFixed(6)} USDC`,
      ``,
      `A withdrawal failed after the user's deposit landed. Their USDC has left their`,
      `wallet and no payout was made, so it must be sent back manually.`,
      ``,
      `User:          ${alert.userEmail}`,
      `Owed:          ${alert.owedUsdc.toFixed(6)} USDC (${alert.amountUsdc.toFixed(6)} payout + ${alert.feeUsdc.toFixed(6)} fee)`,
      `Was to receive:${fiat}`,
      `Chain:         ${alert.chain ?? "—"}`,
      `Provider:      ${alert.provider ?? "—"}`,
      `Order:         ${alert.orderId ?? "—"}`,
      `Send back to:  ${alert.refundAddress ?? `no ${alert.chain ?? ""} wallet on file — ask the user`}`,
      `Their deposit: ${alert.txHash ?? "—"}`,
      ``,
      `${appUrl}/admin/refunds`,
    ].join("\n");

    const res = await sendEmail({
      to,
      subject: `[Action required] Refund owed — ${alert.owedUsdc.toFixed(2)} USDC to ${alert.userEmail}`,
      html,
      text,
    });

    if (!res.success) {
      console.error(`[AdminAlert] refund-owed email failed: ${res.error}`);
      return;
    }
    console.log(
      `[AdminAlert] refund-owed alert sent to ${to.length} admin(s) for ${alert.orderId}`,
    );
  } catch (err) {
    console.error("[AdminAlert] refund-owed alert threw:", err);
  }
}

export interface ReferralTreasuryAlert {
  /** USDC currently in the payout wallet. */
  balanceUsdc: number;
  /** Total owed to referrers right now, paid or not. */
  pendingUsdc: number;
  /** How many referrers are waiting on it. */
  referrerCount: number;
  /** The wallet the sweep spends from. */
  walletId: string;
  chain: string;
  /** True when the balance cannot even cover what is owed today. */
  blocking: boolean;
}

/**
 * Tell the admins the referral payout wallet needs topping up.
 *
 * Sent BEFORE payouts start failing where possible, because the failure mode is otherwise
 * invisible: a sweep that cannot pay releases its earnings and retries next run, so nothing
 * breaks and nothing is lost — referral payments simply stop arriving, quietly, until somebody
 * happens to look.
 *
 * Rate-limited by the caller, not here. This function sends what it is asked to send; deciding
 * how often a standing condition is worth an email is a separate concern and lives in
 * lib/ops/alert-cooldown.ts.
 *
 * Never throws, for the same reason the refund alert does not: an alert that failed to send
 * must not take down the job that noticed the problem.
 */
export async function sendReferralTreasuryAlert(
  alert: ReferralTreasuryAlert,
): Promise<void> {
  try {
    const to = parseAdminRecipients(process.env.ADMIN_EMAILS);
    if (to.length === 0) {
      console.error(
        "[AdminAlert] referral treasury low but NO admin recipients configured — set ADMIN_EMAILS. " +
          `Balance ${alert.balanceUsdc.toFixed(2)} USDC against ${alert.pendingUsdc.toFixed(2)} owed.`,
      );
      return;
    }

    const appUrl = process.env.NEXT_PUBLIC_APP_URL || "https://sendzz.io";
    const shortfall = Math.max(0, alert.pendingUsdc - alert.balanceUsdc);

    const rows: Array<[string, string]> = [
      ["Balance", `${esc(alert.balanceUsdc.toFixed(2))} USDC`],
      ["Owed to referrers", `${esc(alert.pendingUsdc.toFixed(2))} USDC`],
      ["Referrers waiting", esc(String(alert.referrerCount))],
      ["Shortfall", shortfall > 0 ? `${esc(shortfall.toFixed(2))} USDC` : "none yet"],
      ["Wallet", esc(alert.walletId)],
      ["Network", esc(alert.chain)],
    ];

    const MONO = new Set(["Wallet"]);
    const tableRows = rows
      .map(
        ([label, value]) => `
      <tr>
        <td style="padding: 14px 0; font-size: 11px; font-weight: 700; color: #707070; text-transform: uppercase; border-bottom: 1px dashed #E2E8E0;">${label}</td>
        <td style="padding: 14px 0; text-align: right; font-size: 13px; font-weight: 700; color: #111111; border-bottom: 1px dashed #E2E8E0; word-break: break-all;${MONO.has(label) ? " font-family: 'Courier New', Courier, monospace;" : ""}">${value}</td>
      </tr>`,
      )
      .join("");

    // Amber rather than red when it is only a warning. A heads-up that looks identical to an
    // emergency teaches people that emergencies can wait.
    const accent = alert.blocking ? "#B42318" : "#B54708";
    const badge = alert.blocking ? "Payouts blocked" : "Top up soon";

    const html = baseTemplate(`
    <div>
      <table width="100%" border="0" cellpadding="0" cellspacing="0" style="margin-bottom: 24px;">
        <tr>
          <td align="left" valign="middle">
            <img src="${appUrl}/logo-black.svg" alt="Sendzz" width="90" style="display: block;">
          </td>
          <td align="right" valign="middle">
            <span style="background-color: ${accent}; color: #ffffff !important; padding: 6px 14px; border-radius: 20px; font-size: 11px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.5px; display: inline-block;">${badge}</span>
          </td>
        </tr>
      </table>

      <div style="text-align: center; margin: 32px 0;">
        <h1 style="font-size: 38px; font-weight: 950; color: ${accent}; margin: 0; letter-spacing: -1.5px;">${esc(alert.balanceUsdc.toFixed(2))} USDC</h1>
        <p style="font-size: 13px; color: #707070; margin: 6px 0 0 0;">left in the referral payout wallet</p>
      </div>

      <p style="font-size: 14px; line-height: 1.7; color: #3f3f3f; margin: 0 0 8px 0;">
        ${
          alert.blocking
            ? "Referral payouts <strong>cannot be paid</strong> from this balance. Earnings are being held and retried each run, so nothing is lost — but referrers are not being paid until this wallet is topped up."
            : "Referral payouts are still going through, but the balance is getting close to what is owed. Topping it up now avoids payouts stalling."
        }
      </p>

      <p style="font-size: 14px; line-height: 1.7; color: #3f3f3f; margin: 0 0 8px 0;">
        This wallet does not fill itself. Deposit revenue sits with Paycrest, and bridge and
        withdrawal fees go to Bitnob-hosted addresses — none of it lands here. Topping up means
        withdrawing from those and sending USDC to this wallet on ${esc(alert.chain)}.
      </p>

      <table width="100%" border="0" cellpadding="0" cellspacing="0" style="margin-top: 16px; margin-bottom: 8px;">
        ${tableRows}
      </table>

      <p style="font-size: 12px; line-height: 1.7; color: #909090; margin: 20px 0 0 0; text-align: center;">
        Nothing is lost while this is unfunded. Earnings keep accruing and the first run after a
        top-up pays them.
      </p>
    </div>
  `);

    const text = [
      `${alert.blocking ? "PAYOUTS BLOCKED" : "TOP UP SOON"} — referral payout wallet`,
      ``,
      `Balance:           ${alert.balanceUsdc.toFixed(2)} USDC`,
      `Owed to referrers: ${alert.pendingUsdc.toFixed(2)} USDC`,
      `Referrers waiting: ${alert.referrerCount}`,
      `Shortfall:         ${shortfall > 0 ? `${shortfall.toFixed(2)} USDC` : "none yet"}`,
      `Wallet:            ${alert.walletId}`,
      `Network:           ${alert.chain}`,
      ``,
      `This wallet does not fill itself. Deposit revenue sits with Paycrest, and bridge and`,
      `withdrawal fees go to Bitnob-hosted addresses — none of it lands here. Top up by`,
      `withdrawing from those and sending USDC to this wallet on ${alert.chain}.`,
      ``,
      `Nothing is lost while it is unfunded: earnings keep accruing and the first run after`,
      `a top-up pays them.`,
    ].join("\n");

    const res = await sendEmail({
      to,
      subject: alert.blocking
        ? `[Action required] Referral payouts blocked — ${alert.balanceUsdc.toFixed(2)} USDC left`
        : `[Heads up] Referral payout wallet low — ${alert.balanceUsdc.toFixed(2)} USDC left`,
      html,
      text,
    });

    if (!res.success) {
      console.error(`[AdminAlert] referral-treasury email failed: ${res.error}`);
      return;
    }
    console.log(`[AdminAlert] referral-treasury alert sent to ${to.length} admin(s)`);
  } catch (err) {
    console.error("[AdminAlert] referral-treasury alert threw:", err);
  }
}

export interface SolanaFeePayerAlert {
  address: string;
  balanceSol: number;
  thresholdSol: number;
  network: string;
  /** True when it can no longer pay for a sponsored transaction at all. */
  blocking: boolean;
}

/**
 * Tell the admins the Solana fee payer needs SOL.
 *
 * Every sponsored Solana send, off-ramp settlement, burn and claim is paid from it, so when it
 * empties they all fail at once — with an error that names nobody. A CONDITION, so the caller
 * gates it through lib/ops/alert-cooldown. Never throws.
 */
export async function sendSolanaFeePayerAlert(alert: SolanaFeePayerAlert): Promise<void> {
  try {
    const to = parseAdminRecipients(process.env.ADMIN_EMAILS);
    if (to.length === 0) {
      console.error(
        "[AdminAlert] Solana fee payer low but NO admin recipients configured — set ADMIN_EMAILS. " +
          `${alert.address} holds ${alert.balanceSol.toFixed(4)} SOL.`,
      );
      return;
    }

    const accent = alert.blocking ? "#B42318" : "#B54708";
    const headline = alert.blocking
      ? "Solana sponsorship has stopped: the fee payer cannot pay for another transaction."
      : "The Solana fee payer is running low.";

    const html = baseTemplate(`
    <div>
      <h1 style="font-size: 30px; font-weight: 900; color: ${accent}; margin: 0 0 12px 0;">${esc(alert.balanceSol.toFixed(4))} SOL</h1>
      <p style="font-size: 14px; line-height: 1.7; color: #3f3f3f; margin: 0 0 12px 0;">${esc(headline)}
        Solana sends, withdrawals settled on Solana, and CCTP burns and claims are all paid from this
        wallet. Top it up with SOL on ${esc(alert.network)}.</p>
      <p style="font-size: 13px; color: #3f3f3f; margin: 0;">Wallet: <span style="font-family: 'Courier New', Courier, monospace; word-break: break-all;">${esc(alert.address)}</span></p>
      <p style="font-size: 13px; color: #3f3f3f; margin: 4px 0 0 0;">Alert threshold: ${esc(alert.thresholdSol.toFixed(2))} SOL</p>
    </div>
  `);

    const text = [
      `${alert.blocking ? "SOLANA SPONSORSHIP STOPPED" : "SOLANA FEE PAYER LOW"} — ${alert.balanceSol.toFixed(4)} SOL`,
      ``,
      headline,
      `Solana sends, withdrawals settled on Solana, and CCTP burns and claims are all paid from`,
      `this wallet. Top it up with SOL on ${alert.network}.`,
      ``,
      `Wallet:    ${alert.address}`,
      `Threshold: ${alert.thresholdSol.toFixed(2)} SOL`,
    ].join("\n");

    const res = await sendEmail({
      to,
      subject: alert.blocking
        ? `[Action required] Solana fee payer empty — ${alert.balanceSol.toFixed(4)} SOL left`
        : `[Heads up] Solana fee payer low — ${alert.balanceSol.toFixed(4)} SOL left`,
      html,
      text,
    });
    if (!res.success) {
      console.error(`[AdminAlert] solana-feepayer email failed: ${res.error}`);
      return;
    }
    console.log(`[AdminAlert] solana-feepayer alert sent to ${to.length} admin(s)`);
  } catch (err) {
    console.error("[AdminAlert] solana-feepayer alert threw:", err);
  }
}

export interface SolanaClaimBlockedAlert {
  subject: string;
  owner: string;
  tokenAccount: string;
  burnTxHash?: string;
  sourceChain?: string;
}

/**
 * A bridge to Solana was burned but its claim refused: we opened the recipient's USDC account
 * once and they closed it (lib/solana/rent-once). The USDC stays claimable once someone opens
 * that account again. The caller gates it through lib/ops/alert-cooldown. Never throws.
 */
export async function sendSolanaClaimBlockedAlert(alert: SolanaClaimBlockedAlert): Promise<void> {
  try {
    const to = parseAdminRecipients(process.env.ADMIN_EMAILS);
    if (to.length === 0) {
      console.error(
        `[AdminAlert] Solana claim blocked but NO admin recipients configured (set ADMIN_EMAILS). Account ${alert.tokenAccount}.`,
      );
      return;
    }
    const rows: [string, string][] = [
      ['User', alert.subject],
      ['Solana wallet', alert.owner],
      ['USDC account', alert.tokenAccount],
      ['Burn', alert.burnTxHash ? `${alert.burnTxHash} (${alert.sourceChain ?? 'unknown chain'})` : 'not given'],
    ];
    const html = baseTemplate(`
    <div>
      <h1 style="font-size: 24px; font-weight: 900; color: #B54708; margin: 0 0 12px 0;">A Solana claim is waiting on you</h1>
      <p style="font-size: 14px; line-height: 1.7; color: #3f3f3f; margin: 0 0 12px 0;">This user bridged USDC to Solana, but
        their USDC account was opened on our rent once before and has since been closed, so the claim was refused.
        The burn has happened. Open the account (or have the user open it), then the claim can be delivered.</p>
      ${rows
        .map(([k, v]) => `<p style="font-size: 13px; color: #3f3f3f; margin: 4px 0 0 0;">${esc(k)}: <span style="font-family: 'Courier New', Courier, monospace; word-break: break-all;">${esc(v)}</span></p>`)
        .join('')}
    </div>
  `);
    const text = [
      'SOLANA CLAIM BLOCKED',
      '',
      'Bridged USDC is burned but its claim was refused: the USDC account was opened on our rent',
      'once and has since been closed. Open the account, then the claim can be delivered.',
      '',
      ...rows.map(([k, v]) => `${k}: ${v}`),
    ].join('\n');
    const res = await sendEmail({
      to,
      subject: `[Action required] Solana claim blocked for ${alert.owner}`,
      html,
      text,
    });
    if (!res.success) console.error(`[AdminAlert] solana-claim-blocked email failed: ${res.error}`);
  } catch (err) {
    console.error('[AdminAlert] solana-claim-blocked alert threw:', err);
  }
}

export interface SolanaRentUnsettledAlert {
  tokenAccount: string;
  signature: string | null;
}

/**
 * A rent reservation went stale and the RPC has no record of its transaction, so we cannot tell
 * whether we paid. Sends to and claims for that account are refused until an admin settles it.
 * The caller gates it through lib/ops/alert-cooldown. Never throws.
 */
export async function sendSolanaRentUnsettledAlert(alert: SolanaRentUnsettledAlert): Promise<void> {
  try {
    const to = parseAdminRecipients(process.env.ADMIN_EMAILS);
    if (to.length === 0) {
      console.error(`[AdminAlert] Solana rent unsettled but NO admin recipients configured (set ADMIN_EMAILS). Account ${alert.tokenAccount}.`);
      return;
    }
    const sig = alert.signature ?? 'none';
    const steps = [
      `Look up the transaction ${sig} on a Solana explorer.`,
      `If it landed: UPDATE solana_rent_paid SET status = 'paid', paid_at = now() WHERE token_account = '${alert.tokenAccount}' AND status = 'reserved';`,
      `If it never landed: UPDATE solana_rent_paid SET status = 'released' WHERE token_account = '${alert.tokenAccount}' AND status = 'reserved';`,
    ];
    const html = baseTemplate(`
    <div>
      <h1 style="font-size: 24px; font-weight: 900; color: #B54708; margin: 0 0 12px 0;">A Solana rent record needs settling</h1>
      <p style="font-size: 14px; line-height: 1.7; color: #3f3f3f; margin: 0 0 12px 0;">We reserved rent to open this USDC account,
        but the transaction was never confirmed or released and the RPC has no record of it. Sends to and claims for this
        account are refused until it is settled.</p>
      <p style="font-size: 13px; color: #3f3f3f; margin: 4px 0 0 0;">USDC account: <span style="font-family: 'Courier New', Courier, monospace; word-break: break-all;">${esc(alert.tokenAccount)}</span></p>
      ${steps.map((s) => `<p style="font-size: 13px; color: #3f3f3f; margin: 8px 0 0 0; font-family: 'Courier New', Courier, monospace; word-break: break-all;">${esc(s)}</p>`).join('')}
    </div>
  `);
    const text = ['SOLANA RENT RECORD NEEDS SETTLING', '', `USDC account: ${alert.tokenAccount}`, '', ...steps].join('\n');
    const res = await sendEmail({ to, subject: `[Action required] Solana rent record unsettled for ${alert.tokenAccount}`, html, text });
    if (!res.success) console.error(`[AdminAlert] solana-rent-unsettled email failed: ${res.error}`);
  } catch (err) {
    console.error('[AdminAlert] solana-rent-unsettled alert threw:', err);
  }
}

export interface KycReviewAlert {
  userEmail: string;
  sessionId: string;
  /** Already verified once, sending a new ID (see app/api/kyc/session). */
  reverify: boolean;
  /** Why Didit did not approve it by itself. */
  reasons?: { title: string; detail?: string }[];
}

/**
 * Tell the admins a verification is waiting for a person: Didit could not decide it and put it
 * In Review. Until somebody approves or declines it in the Didit console, the user stays
 * unverified (or, sending a new ID, on their earlier verification). An EVENT, sent once per session
 * entering review. Never throws.
 */
export async function sendKycReviewAlert(alert: KycReviewAlert): Promise<void> {
  try {
    const to = parseAdminRecipients(process.env.ADMIN_EMAILS);
    if (to.length === 0) {
      console.error(
        "[AdminAlert] KYC in review but NO admin recipients configured — set ADMIN_EMAILS. " +
          `Session ${alert.sessionId}.`,
      );
      return;
    }

    const { diditConsoleSessionUrl } = await import("@/lib/kyc/didit-client");
    const consoleUrl = diditConsoleSessionUrl(alert.sessionId);
    const what = alert.reverify
      ? "An already verified user sent a new ID, and Didit could not verify it automatically. Their earlier verification stands until you decide."
      : "Didit could not verify this user automatically. Their account stays unverified until you decide.";
    const reasons = alert.reasons ?? [];

    // The layout every verification email shares (statusEmailContent), one row per reason Didit
    // gave, so the decision can be made from the email and checked in the console.
    const html = baseTemplate(
      statusEmailContent({
        badge: "Review needed",
        badgeColor: "#B54708",
        title: "Verification in review",
        subtitle: "waiting for an admin decision",
        intro: esc(what),
        rows: [
          ["User", esc(alert.userEmail)],
          ["Type", alert.reverify ? "New ID from a verified user" : "First verification"],
          ["Session", esc(alert.sessionId)],
          ...(reasons.length
            ? reasonRows(reasons)
            : [["Reason", "None given. See the session in Didit."] as [string, string]]),
        ],
        mono: ["Session"],
        button: { href: esc(consoleUrl), label: "Review in Didit" },
        note: "The user is emailed the outcome when you approve or decline. A note you add when declining is included in that email.",
      }),
    );

    const text = [
      `REVIEW NEEDED: identity verification`,
      ``,
      what,
      ``,
      `User:    ${alert.userEmail}`,
      `Type:    ${alert.reverify ? "New ID from a verified user" : "First verification"}`,
      `Session: ${alert.sessionId}`,
      ...(reasons.length ? reasons.map((r) => `Reason:  ${r.title}. ${r.detail ?? ""}`) : ["Reason:  none given"]),
      ``,
      consoleUrl,
    ].join("\n");

    const res = await sendEmail({
      to,
      subject: `[Review needed] Identity verification for ${alert.userEmail}`,
      html,
      text,
    });
    if (!res.success) {
      console.error(`[AdminAlert] kyc-review email failed: ${res.error}`);
      return;
    }
    console.log(`[AdminAlert] kyc-review alert sent to ${to.length} admin(s) for session ${alert.sessionId}`);
  } catch (err) {
    console.error("[AdminAlert] kyc-review alert threw:", err);
  }
}

/** Why a deposit sent to Brails went uncredited. See uncreditedFinding in lib/ramp/brails-payout. */
export type UncreditedFinding =
  | "no_memo"
  | "wrong_memo"
  | "memo_ok"
  | "not_on_ledger"
  | "credited"
  | "settling"
  | "unchecked"
  | "parked";

export interface UncreditedDepositAlert {
  orderId: string;
  userEmail: string | null;
  amountUsdc: number;
  fiatCurrency: string | null;
  chain: string;
  txHash: string;
  depositAddress: string | null;
  expectedMemo: string | null;
  memoOnLedger: string | null;
  finding: UncreditedFinding;
  /** Why the payout was stopped, for a `parked` one. */
  reason?: string | null;
  createdAt: string;
}

const UNCREDITED_VERDICT: Record<UncreditedFinding, string> = {
  no_memo:
    "The payment went out WITHOUT its memo, so Brails cannot tell whose it is. Ask Brails to credit it to this customer or return it, quoting the hash.",
  wrong_memo:
    "The payment went out with a different memo than this customer's. Ask Brails to credit it to this customer or return it, quoting the hash.",
  memo_ok:
    "The payment went out with the right memo and address, yet Brails has not credited it. Send Brails the hash and ask why.",
  not_on_ledger:
    "This hash is not a successful payment on the ledger: the money probably never left the user's wallet. Check the wallet, then close the withdrawal as failed.",
  credited:
    "Brails credited this deposit, but it was never matched to its withdrawal and no payout started. Start the payout or refund by hand.",
  settling:
    "Brails has received this deposit but has not settled it after six hours. Send Brails the hash and ask why.",
  unchecked:
    "Brails has not credited this deposit. Check the payment on the explorer and send Brails the hash.",
  parked:
    "Brails credited this deposit, but its payout was stopped for review (reason below) and will not continue on its own. Check Brails, then mark it paid or failed from the admin refunds page.",
};

/**
 * Tell the admins a withdrawal's USDC was sent to Brails and never paid out: the user's balance
 * is down, the withdrawal sits at processing, and nothing else says money is owed. Sent once per
 * withdrawal; the caller gates it. Never throws.
 */
export async function sendUncreditedDepositAlert(alert: UncreditedDepositAlert): Promise<boolean> {
  try {
    const to = parseAdminRecipients(process.env.ADMIN_EMAILS);
    if (to.length === 0) {
      console.error(
        "[AdminAlert] Uncredited Brails deposit but NO admin recipients configured — set ADMIN_EMAILS. " +
          `Order ${alert.orderId}, tx ${alert.txHash}.`,
      );
      return false;
    }

    const verdict = UNCREDITED_VERDICT[alert.finding];
    const explorer = explorerTxUrl(alert.chain, alert.txHash);
    const amount = `${alert.amountUsdc.toFixed(2)} USDC`;
    const rows: [string, string][] = [
      ["Order", alert.orderId],
      ...(alert.reason ? ([["Reason", alert.reason]] as [string, string][]) : []),
      ["User", alert.userEmail ?? "unknown"],
      ["Amount", amount],
      ["Payout", alert.fiatCurrency ?? "?"],
      ["Chain", alert.chain],
      ["Placed", alert.createdAt],
      ["Tx hash", alert.txHash],
      ["Sent to", alert.depositAddress ?? "unknown"],
      ...(alert.chain === "stellar"
        ? ([
            ["Memo expected", alert.expectedMemo ?? "none recorded"],
            ["Memo on ledger", alert.memoOnLedger ?? "none"],
          ] as [string, string][])
        : []),
    ];

    const html = baseTemplate(
      statusEmailContent({
        badge: "Money held",
        badgeColor: "#B42318",
        title: amount,
        subtitle: "sent to Brails, never paid out",
        intro: esc(verdict),
        rows: rows.map(([label, value]) => [label, esc(value)]),
        mono: ["Tx hash", "Sent to", "Memo expected", "Memo on ledger"],
        button: explorer
          ? { href: esc(explorer), label: "View the payment" }
          : { href: esc(`${process.env.NEXT_PUBLIC_APP_URL || "https://sendzz.io"}/admin/transactions`), label: "Open admin" },
        note: "The withdrawal stays at processing until it is closed by hand. This is the only email about it.",
      }),
    );

    const text = [
      `MONEY HELD AT BRAILS: ${amount} never paid out`,
      ``,
      verdict,
      ``,
      ...rows.map(([label, value]) => `${label}: ${value}`),
      ...(explorer ? [``, explorer] : []),
    ].join("\n");

    const res = await sendEmail({
      to,
      subject: `[Action required] ${amount} sent to Brails was never paid out (order ${alert.orderId})`,
      html,
      text,
    });
    if (!res.success) {
      console.error(`[AdminAlert] uncredited-deposit email failed: ${res.error}`);
      return false;
    }
    console.log(`[AdminAlert] uncredited-deposit alert sent to ${to.length} admin(s) for order ${alert.orderId}`);
    return true;
  } catch (err) {
    console.error("[AdminAlert] uncredited-deposit alert threw:", err);
    return false;
  }
}

export interface DepositReviewAlert {
  orderId: string;
  userEmail: string | null;
  amountFiat: number | null;
  currency: string | null;
  amountUsdc: number | null;
  /** What Paycrest says about it, e.g. "under_review". */
  detail: string;
  createdAt: string;
}

/**
 * A fiat deposit still pending two days on with money received at Paycrest: held for review, or
 * partly paid. Not failed automatically, because its payer did pay, so somebody has to follow it
 * up with Paycrest. Sent once per deposit (lib/ramp/stale-deposits). Returns whether it went out.
 */
export async function sendDepositReviewAlert(alert: DepositReviewAlert): Promise<boolean> {
  try {
    const to = parseAdminRecipients(process.env.ADMIN_EMAILS);
    if (to.length === 0) {
      console.error(
        "[AdminAlert] deposit held for review but NO admin recipients configured — set ADMIN_EMAILS. " +
          `Order ${alert.orderId}.`,
      );
      return false;
    }
    const fiat = alert.amountFiat != null ? `${alert.amountFiat} ${alert.currency ?? ""}`.trim() : "unknown";
    const usdc = alert.amountUsdc != null ? `${alert.amountUsdc} USDC` : "unknown";
    const intro =
      "This deposit is still pending two days after the order, and Paycrest shows money received for it. " +
      "It has been left pending rather than failed. Ask Paycrest support to settle or refund it.";
    const rows: [string, string][] = [
      ["Order", esc(alert.orderId)],
      ["User", esc(alert.userEmail ?? "unknown")],
      ["Amount", esc(`${fiat} for ${usdc}`)],
      ["Paycrest says", esc(alert.detail)],
      ["Ordered", esc(alert.createdAt)],
    ];
    const html = baseTemplate(
      statusEmailContent({
        badge: "Review needed",
        badgeColor: "#B54708",
        title: "Deposit held at Paycrest",
        subtitle: "pending for over two days",
        intro: esc(intro),
        rows,
        mono: ["Order"],
        button: { href: esc(`${process.env.NEXT_PUBLIC_APP_URL || "https://sendzz.io"}/admin/transactions`), label: "Open transactions" },
        note: "It confirms by itself if Paycrest settles it. This is the only email about it.",
      }),
    );
    const text = [`DEPOSIT HELD AT PAYCREST: ${fiat}`, ``, intro, ``, ...rows.map(([l, v]) => `${l}: ${v}`)].join("\n");
    const res = await sendEmail({
      to,
      subject: `[Review needed] Deposit of ${fiat} held at Paycrest (order ${alert.orderId})`,
      html,
      text,
    });
    if (!res.success) {
      console.error(`[AdminAlert] deposit-review email failed: ${res.error}`);
      return false;
    }
    console.log(`[AdminAlert] deposit-review alert sent to ${to.length} admin(s) for order ${alert.orderId}`);
    return true;
  } catch (err) {
    console.error("[AdminAlert] deposit-review alert threw:", err);
    return false;
  }
}

export interface GasPolicyLimitAlert {
  detail: string;
}

/** Circle Gas Station refused a transaction because a policy limit was reached. Never throws; false if not sent. */
export async function sendGasPolicyLimitAlert(alert: GasPolicyLimitAlert): Promise<boolean> {
  try {
    const to = parseAdminRecipients(process.env.ADMIN_EMAILS);
    if (to.length === 0) {
      console.error(
        "[AdminAlert] Gas sponsor policy limit reached but NO admin recipients configured; set ADMIN_EMAILS. " +
          `Detail: ${alert.detail}`,
      );
      return false;
    }

    const html = baseTemplate(`
    <div>
      <h1 style="font-size: 26px; font-weight: 900; color: #B42318; margin: 0 0 12px 0;">Gas sponsorship limit reached</h1>
      <p style="font-size: 14px; line-height: 1.7; color: #3f3f3f; margin: 0 0 12px 0;">Circle Gas Station refused to
        pay gas because a limit in its policy was reached. Sponsored EVM transactions (sends, email
        transfers, bridges, withdrawals) may fail until the limit resets, usually at 00:00 UTC.</p>
      <p style="font-size: 14px; line-height: 1.7; color: #3f3f3f; margin: 0 0 12px 0;">Open the Circle Developer
        Console, go to Gas Station, then Policies, and raise the limit that was hit.</p>
      <p style="font-size: 13px; color: #3f3f3f; margin: 0;">Sponsor said: <span style="font-family: 'Courier New', Courier, monospace;">${esc(alert.detail)}</span></p>
      <p style="font-size: 12px; color: #6b6b6b; margin: 12px 0 0 0;">Reported by a user's browser, so confirm in the Circle Console before changing anything.</p>
    </div>
  `);

    const text = [
      `GAS SPONSORSHIP LIMIT REACHED`,
      ``,
      `Circle Gas Station refused to pay gas because a limit in its policy was reached.`,
      `Sponsored EVM transactions (sends, email transfers, bridges, withdrawals) may fail until`,
      `the limit resets, usually at 00:00 UTC.`,
      ``,
      `Circle Developer Console > Gas Station > Policies: raise the limit that was hit.`,
      ``,
      `Sponsor said: ${alert.detail}`,
      ``,
      `Reported by a user's browser, so confirm in the Circle Console before changing anything.`,
    ].join("\n");

    const res = await sendEmail({
      to,
      subject: "[Action required] Gas sponsorship limit reached, sends are failing",
      html,
      text,
    });
    if (!res.success) {
      console.error(`[AdminAlert] gas-policy email failed: ${res.error}`);
      return false;
    }
    console.log(`[AdminAlert] gas-policy alert sent to ${to.length} admin(s)`);
    return true;
  } catch (err) {
    console.error("[AdminAlert] gas-policy alert threw:", err);
    return false;
  }
}
