import mongoose from 'mongoose';
import DriverWallet from '../models/DriverWallet.js';
import Transaction from '../models/Transaction.js';
import logger from '../utils/logger.js';

const PENDING_HOURS = Number(process.env.WALLET_PENDING_HOURS) || 24;

/**
 * Max outstanding cash-commission debt a driver may carry before being blocked
 * from going online / accepting cash rides. 0 (default) = disabled (no ceiling
 * enforced). Set DRIVER_COMMISSION_DEBT_CEILING > 0 to enable — the check points
 * are already wired (see isDriverOverCommissionCeiling), so enabling is a config
 * change only, not a code change.
 */
const COMMISSION_DEBT_CEILING = Number(process.env.DRIVER_COMMISSION_DEBT_CEILING) || 0;

/** Withdrawable funds = available minus commission debt and refund clawback (floored at 0). */
function getWithdrawableBalance(wallet) {
  const available = Number(wallet?.availableBalance) || 0;
  const owed = (Number(wallet?.commissionOwed) || 0) + (Number(wallet?.clawbackOwed) || 0);
  return Math.max(0, available - owed);
}

/**
 * Whether a driver's outstanding commission debt is over the configured ceiling.
 * Returns false whenever the ceiling is disabled (<= 0), so callers can guard
 * unconditionally and enabling enforcement is a one-line config change.
 */
function isDriverOverCommissionCeiling(commissionOwed) {
  if (!(COMMISSION_DEBT_CEILING > 0)) return false;
  return (Number(commissionOwed) || 0) > COMMISSION_DEBT_CEILING;
}

function generateTransactionId(prefix = 'TXN') {
  return `${prefix}-${Date.now()}-${new mongoose.Types.ObjectId().toString()}`;
}

const utcDayKey = () => new Date().toISOString().slice(0, 10);

/**
 * Atomic upsert for the driver wallet. The previous find-then-create
 * pattern raced under concurrent first-time reads (two devices polling
 * /auth/user/me at the same time both saw findOne === null, both tried
 * to create, and the loser hit the unique index on `driverId` → the
 * global error handler surfaced this as `409 "driverId already
 * exists"` on a plain GET endpoint).
 *
 * `findOneAndUpdate({ upsert: true })` is atomic at the DB level. The
 * try/catch wraps the rare MongoDB-documented case where two concurrent
 * upserts each decide to insert; the loser gets 11000, and we treat
 * that as "the other call won the create — just fetch and return".
 */
async function upsertWallet(driverId, extraSetOnInsert = {}) {
  const today = utcDayKey();
  try {
    return await DriverWallet.findOneAndUpdate(
      { driverId },
      {
        $setOnInsert: {
          driverId,
          statsDate: today,
          todayEarnings: 0,
          ...extraSetOnInsert,
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
  } catch (err) {
    if (err?.code === 11000) {
      logger.debug(
        `DriverWallet upsert hit concurrent 11000 for driver ${driverId}; refetching`
      );
      return DriverWallet.findOne({ driverId });
    }
    throw err;
  }
}

/**
 * Roll over todayEarnings when UTC day changes. Call before reads/credits.
 */
export async function ensureWalletDayStats(driverId) {
  const today = utcDayKey();
  const w = await upsertWallet(driverId);
  if (w?.statsDate === today) return w;
  return DriverWallet.findOneAndUpdate(
    { driverId },
    { $set: { statsDate: today, todayEarnings: 0 } },
    { new: true }
  );
}

async function getOrCreateWallet(driverId, currency = 'NGN') {
  return upsertWallet(driverId, { currency });
}

/**
 * Credit driver's available balance as soon as a wallet or card ride completes.
 * Older credits may still sit in pendingCredits until the release cron drains
 * them; new credits are not added there.
 *
 * Exactly once per ride: the ledger row is written FIRST under an id derived from the ride, and the unique index on
 * transactionId rejects a second one, so a retry or a concurrent completion cannot pay twice.
 *
 * After the credit lands, outstanding debt is collected in this order:
 * 1. commissionOwed — routine cash-ride commission, usually the smaller amount
 * 2. clawbackOwed — recovery of a refund on a ride this driver was already paid
 */
async function creditRideEarning(driverId, driverNetAmount, commissionAmount, rideId, currency = 'NGN', session = null) {
  if (driverNetAmount < 0 || commissionAmount < 0) {
    throw new Error('Amounts must be non-negative');
  }

  const opts = session ? { session } : {};
  let wallet = await getOrCreateWallet(driverId, currency);
  if (session) {
    const w = await DriverWallet.findOne({ driverId }).session(session);
    if (!w) throw new Error('Wallet not found in session');
  }

  await ensureWalletDayStats(driverId);
  wallet = await DriverWallet.findOne({ driverId }).session(session || null);
  if (!wallet) throw new Error('Wallet not found');
  const balanceBefore = Number(wallet.availableBalance) || 0;

  // Rows written before ids were derived from the ride carry a random id, so look for those too.
  const dup = rideId
    ? await Transaction.findOne({ rideId, driverId, type: 'ride_earning' }).session(session || null).lean()
    : null;
  if (dup) {
    logger.warn(`creditRideEarning: ride ${rideId} was already credited to driver ${driverId}`);
    return { wallet, rideEarningTxnId: dup.transactionId, duplicate: true };
  }

  const rideEarningTxnId = rideId ? `RE-${rideId}-${driverId}` : generateTransactionId('RE');
  try {
    await Transaction.create(
      [
        {
          transactionId: rideEarningTxnId,
          rideId,
          driverId,
          type: 'ride_earning',
          amount: driverNetAmount,
          currency,
          balanceBefore,
          balanceAfter: balanceBefore + driverNetAmount,
          metadata: { rideId: rideId?.toString(), pending: false },
        },
      ],
      opts
    );
  } catch (err) {
    if (err?.code === 11000) return { wallet, rideEarningTxnId, duplicate: true };
    throw err;
  }

  try {
    wallet = await DriverWallet.findOneAndUpdate(
      { driverId },
      {
        $inc: {
          availableBalance: driverNetAmount,
          totalEarned: driverNetAmount,
          todayEarnings: driverNetAmount,
        },
      },
      { new: true, ...opts }
    );
    if (!wallet) throw new Error('Wallet not found');
  } catch (err) {
    // No money moved: remove the row so a retry is not mistaken for a duplicate.
    await Transaction.deleteOne({ transactionId: rideEarningTxnId }, opts).catch(() => {});
    throw err;
  }

  if (commissionAmount > 0) {
    const commissionTxnId = generateTransactionId('COM');
    await Transaction.create(
      [
        {
          transactionId: commissionTxnId,
          rideId,
          driverId,
          type: 'commission',
          amount: commissionAmount,
          currency,
          balanceBefore: 0,
          balanceAfter: commissionAmount,
          metadata: { rideId: rideId?.toString() },
        },
      ],
      opts
    );
  }

  try {
    await sweepCommissionOwed(driverId, session);
    await sweepClawbackOwed(driverId, session);
  } catch (err) {
    logger.error(
      `creditRideEarning: debt sweep failed for driver ${driverId} (ride ${rideId}): ${err.message}`
    );
  }

  return { wallet, rideEarningTxnId };
}

/**
 * Accrue cash-ride commission as driver debt. The driver collected the full
 * fare in cash (incl. commission), so nothing is credited to the wallet —
 * instead commissionOwed grows by the commission amount. Idempotent per ride
 * via the commission_accrued Transaction row.
 */
async function accrueCommissionDebt(driverId, commissionAmount, rideId, currency = 'NGN', session = null) {
  if (commissionAmount == null || commissionAmount <= 0) return { accrued: 0 };
  const opts = session ? { session } : {};

  if (rideId) {
    const dup = await Transaction.findOne({ rideId, driverId, type: 'commission_accrued' })
      .session(session || null)
      .lean();
    if (dup) return { duplicate: true, accrued: 0 };
  }

  await getOrCreateWallet(driverId, currency);
  const before = await DriverWallet.findOne({ driverId }).session(session || null);
  const balanceBefore = Number(before?.commissionOwed) || 0;

  const wallet = await DriverWallet.findOneAndUpdate(
    { driverId },
    { $inc: { commissionOwed: commissionAmount } },
    { new: true, ...opts }
  );
  if (!wallet) throw new Error('Wallet not found');

  const txnId = generateTransactionId('CMA');
  await Transaction.create(
    [
      {
        transactionId: txnId,
        rideId,
        driverId,
        type: 'commission_accrued',
        amount: commissionAmount,
        currency,
        balanceBefore,
        balanceAfter: wallet.commissionOwed,
        metadata: { rideId: rideId?.toString(), source: 'cash_ride' },
      },
    ],
    opts
  );

  // Settle the new debt from any balance the driver already has, so the wallet
  // shows only their own money. Best-effort: the debt is recorded above, so a
  // sweep failure must never break the payment flow — it will be repaid by the
  // next sweep on a future credit.
  let swept = 0;
  try {
    const sweepResult = await sweepCommissionOwed(driverId, session);
    swept = sweepResult?.swept || 0;
  } catch (err) {
    logger.error(
      `accrueCommissionDebt: immediate sweep failed for driver ${driverId} (ride ${rideId}): ${err.message}`
    );
  }

  return { wallet, accrued: commissionAmount, swept, transactionId: txnId };
}

/**
 * Sweep outstanding commission debt out of AVAILABLE balance. Reduces
 * commissionOwed and availableBalance together by the swept amount. Atomic and
 * guarded so the balance can never go negative; remaining debt persists for the
 * next credit. Call after any event that increases availableBalance.
 */
async function sweepCommissionOwed(driverId, session = null) {
  const opts = session ? { session } : {};
  const wallet = await DriverWallet.findOne({ driverId }).session(session || null);
  if (!wallet) return { swept: 0 };

  const sweep = Math.min(
    Number(wallet.availableBalance) || 0,
    Number(wallet.commissionOwed) || 0
  );
  if (sweep <= 0) return { swept: 0 };

  const balanceBefore = wallet.availableBalance;
  const updated = await DriverWallet.findOneAndUpdate(
    { driverId, availableBalance: { $gte: sweep }, commissionOwed: { $gte: sweep } },
    { $inc: { availableBalance: -sweep, commissionOwed: -sweep } },
    { new: true, ...opts }
  );
  if (!updated) {
    // Concurrent modification changed balances; skip rather than risk negative.
    logger.debug(`sweepCommissionOwed: skipped for driver ${driverId} (concurrent change)`);
    return { swept: 0 };
  }

  const txnId = generateTransactionId('CMS');
  await Transaction.create(
    [
      {
        transactionId: txnId,
        driverId,
        type: 'commission_swept',
        amount: -sweep,
        currency: updated.currency,
        balanceBefore,
        balanceAfter: updated.availableBalance,
        metadata: { commissionOwedAfter: updated.commissionOwed },
      },
    ],
    opts
  );

  return { swept: sweep, wallet: updated };
}

/**
 * Recover an already-paid ride earning after an admin refund.
 * Debits available balance immediately, and records anything that cannot be
 * covered as clawbackOwed. Idempotent per ride.
 */
async function recordRefundClawback(driverId, amount, rideId, reference, session = null) {
  const clawbackAmount = Math.round((Number(amount) || 0) * 100) / 100;
  if (clawbackAmount <= 0) return { skipped: true, reason: 'non_positive' };

  const opts = session ? { session } : {};
  const existing = await Transaction.findOne({
    rideId,
    driverId,
    type: { $in: ['clawback_accrued', 'refund'] },
  })
    .session(session || null)
    .lean();
  if (existing) return { duplicate: true, accrued: 0 };

  const earning = await Transaction.findOne({ rideId, driverId, type: 'ride_earning' })
    .session(session || null)
    .lean();
  if (!earning) return { skipped: true, reason: 'driver_not_credited' };

  await getOrCreateWallet(driverId);
  const wallet = await DriverWallet.findOne({ driverId }).session(session || null);
  if (!wallet) throw new Error('Wallet not found');

  let immediateDebit = Math.min(Number(wallet.availableBalance) || 0, clawbackAmount);
  immediateDebit = Math.round(immediateDebit * 100) / 100;
  const balanceBefore = Number(wallet.availableBalance) || 0;

  if (immediateDebit > 0) {
    const debited = await DriverWallet.findOneAndUpdate(
      { driverId, availableBalance: { $gte: immediateDebit } },
      { $inc: { availableBalance: -immediateDebit } },
      { new: true, ...opts }
    );
    if (!debited) immediateDebit = 0;
  }

  const remainder = Math.round((clawbackAmount - immediateDebit) * 100) / 100;
  let after = await DriverWallet.findOne({ driverId }).session(session || null);
  if (remainder > 0) {
    after = await DriverWallet.findOneAndUpdate(
      { driverId },
      { $inc: { clawbackOwed: remainder } },
      { new: true, ...opts }
    );
  }
  if (!after) throw new Error('Wallet not found');

  const txnId = generateTransactionId('CLW');
  await Transaction.create(
    [
      {
        transactionId: txnId,
        rideId,
        driverId,
        type: 'clawback_accrued',
        amount: -immediateDebit,
        currency: after.currency || 'NGN',
        balanceBefore,
        balanceAfter: Number(after.availableBalance) || 0,
        metadata: {
          rideId: rideId?.toString(),
          reference: reference || null,
          remainderOwed: remainder,
          clawbackAmount,
        },
      },
    ],
    opts
  );

  return {
    wallet: after,
    immediateDebit,
    remainder,
    transactionId: txnId,
  };
}

/**
 * Sweep outstanding refund clawback out of available balance. Call after
 * sweepCommissionOwed so routine commission debt is collected first.
 */
async function sweepClawbackOwed(driverId, session = null) {
  const opts = session ? { session } : {};
  const wallet = await DriverWallet.findOne({ driverId }).session(session || null);
  if (!wallet) return { swept: 0 };

  const sweep = Math.min(
    Number(wallet.availableBalance) || 0,
    Number(wallet.clawbackOwed) || 0
  );
  if (sweep <= 0) return { swept: 0 };

  const balanceBefore = wallet.availableBalance;
  const updated = await DriverWallet.findOneAndUpdate(
    { driverId, availableBalance: { $gte: sweep }, clawbackOwed: { $gte: sweep } },
    { $inc: { availableBalance: -sweep, clawbackOwed: -sweep } },
    { new: true, ...opts }
  );
  if (!updated) {
    logger.debug(`sweepClawbackOwed: skipped for driver ${driverId} (concurrent change)`);
    return { swept: 0 };
  }

  const txnId = generateTransactionId('CLS');
  await Transaction.create(
    [
      {
        transactionId: txnId,
        driverId,
        type: 'clawback_swept',
        amount: -sweep,
        currency: updated.currency,
        balanceBefore,
        balanceAfter: updated.availableBalance,
        metadata: { clawbackOwedAfter: updated.clawbackOwed },
      },
    ],
    opts
  );

  return { swept: sweep, wallet: updated };
}

/**
 * Release pending credits to available balance for a driver (availableAt <= now).
 * Creates balance_release transaction(s). Call from cron or before payout.
 */
async function releasePendingForDriver(driverId, session = null) {
  const opts = session ? { session } : {};
  const wallet = await DriverWallet.findOne({ driverId }).session(session || null);
  if (!wallet || wallet.pendingCredits.length === 0) return { released: 0 };

  const now = new Date();
  const toRelease = wallet.pendingCredits.filter((c) => c.availableAt <= now);
  if (toRelease.length === 0) return { released: 0 };

  const totalRelease = toRelease.reduce((s, c) => s + c.amount, 0);

  // Relative update, and only if no other release got there first. Writing back the balances read above would erase
  // an earning or payout that landed in between.
  const updated = await DriverWallet.findOneAndUpdate(
    { driverId, pendingBalance: wallet.pendingBalance, pendingCredits: { $size: wallet.pendingCredits.length } },
    {
      $inc: {
        availableBalance: totalRelease,
        pendingBalance: -Math.min(totalRelease, Number(wallet.pendingBalance) || 0),
      },
      $pull: { pendingCredits: { availableAt: { $lte: now } } },
    },
    { new: true, ...opts }
  );
  if (!updated) return { released: 0 };
  const balanceAfter = updated.availableBalance;
  const balanceBefore = balanceAfter - totalRelease;

  const txnId = generateTransactionId('REL');
  await Transaction.create(
    [
      {
        transactionId: txnId,
        driverId,
        type: 'balance_release',
        amount: totalRelease,
        currency: wallet.currency,
        balanceBefore,
        balanceAfter,
        metadata: { releasedCount: toRelease.length },
      },
    ],
    opts
  );

  // Same order as a fresh credit: commission debt, then refund clawback.
  await sweepCommissionOwed(driverId, session);
  await sweepClawbackOwed(driverId, session);

  return { released: totalRelease };
}

/**
 * Release all pending credits across all wallets (cron job).
 */
async function releaseAllPendingBalances() {
  const wallets = await DriverWallet.find({ pendingBalance: { $gt: 0 } });
  let totalReleased = 0;
  for (const w of wallets) {
    try {
      const { released } = await releasePendingForDriver(w.driverId);
      totalReleased += released;
    } catch (err) {
      logger.error(`releasePendingForDriver failed for ${w.driverId}: ${err.message}`);
    }
  }
  return totalReleased;
}

/**
 * Match a wallet only while `amount` is withdrawable (available minus commission and clawback debt), so the check and
 * the debit are one atomic step.
 */
function withdrawableAtLeast(driverId, amount) {
  return {
    driverId,
    availableBalance: { $gte: amount },
    $expr: {
      $gte: [
        {
          $subtract: [
            '$availableBalance',
            { $add: [{ $ifNull: ['$commissionOwed', 0] }, { $ifNull: ['$clawbackOwed', 0] }] },
          ],
        },
        amount,
      ],
    },
  };
}

/**
 * Debit available balance for payout. Call only when payout is approved.
 * The balance moves first; if the ledger row cannot be written the debit is undone.
 */
async function debitForPayout(driverId, amount, reference, session = null) {
  if (amount <= 0) throw new Error('Payout amount must be positive');

  const opts = session ? { session } : {};
  const wallet = await DriverWallet.findOne({ driverId }).session(session || null);
  if (!wallet) throw new Error('Wallet not found');

  await releasePendingForDriver(driverId, session);

  // Funds earmarked for outstanding commission debt are not withdrawable.
  const updated = await DriverWallet.findOneAndUpdate(
    withdrawableAtLeast(driverId, amount),
    { $inc: { availableBalance: -amount, totalWithdrawn: amount } },
    { new: true, ...opts }
  );
  if (!updated) {
    throw new Error('Insufficient withdrawable balance (commission owed reserved)');
  }

  const txnId = generateTransactionId('WTH');
  try {
    await Transaction.create(
      [
        {
          transactionId: txnId,
          driverId,
          type: 'withdrawal',
          amount: -amount,
          currency: updated.currency,
          balanceBefore: updated.availableBalance + amount,
          balanceAfter: updated.availableBalance,
          metadata: { reference },
        },
      ],
      opts
    );
  } catch (err) {
    await DriverWallet.updateOne(
      { driverId },
      { $inc: { availableBalance: amount, totalWithdrawn: -amount } },
      opts
    );
    throw err;
  }

  return { wallet: updated, transactionId: txnId };
}

/**
 * Take the change a driver kept from a cash ride out of their wallet, so it can be given to the rider. The platform
 * never funds it. Returns null when the driver cannot cover it. The caller claims the ride first (once per ride).
 */
async function debitChangeFromDriver(driverId, amount, rideId) {
  if (!(amount > 0)) throw new Error('Change amount must be positive');
  const updated = await DriverWallet.findOneAndUpdate(
    withdrawableAtLeast(driverId, amount),
    { $inc: { availableBalance: -amount } },
    { new: true }
  );
  if (!updated) return null;
  const transactionId = generateTransactionId('CHG');
  try {
    await Transaction.create({
      transactionId,
      rideId,
      driverId,
      type: 'change_debit',
      amount: -amount,
      currency: updated.currency,
      balanceBefore: updated.availableBalance + amount,
      balanceAfter: updated.availableBalance,
      metadata: { rideId: rideId?.toString(), source: 'cash_change' },
    });
  } catch (err) {
    await DriverWallet.updateOne({ driverId }, { $inc: { availableBalance: amount } });
    throw err;
  }
  return { wallet: updated, transactionId };
}

/** Undo debitChangeFromDriver when the rider could not be credited. */
async function undoChangeDebit(driverId, amount, transactionId) {
  await DriverWallet.updateOne({ driverId }, { $inc: { availableBalance: amount } });
  await Transaction.deleteOne({ transactionId });
}

/**
 * Restore available balance when a pending withdrawal is rejected.
 * Opposite of debitForPayout (without going through pending-hold again).
 */
async function creditWithdrawalRejection(driverId, amount, reference, session = null) {
  if (amount <= 0) throw new Error('Refund amount must be positive');

  const opts = session ? { session } : {};
  await getOrCreateWallet(driverId);
  const wallet = await DriverWallet.findOne({ driverId }).session(session || null);
  if (!wallet) throw new Error('Wallet not found');

  const balanceBefore = wallet.availableBalance;
  const updated = await DriverWallet.findOneAndUpdate(
    { driverId },
    {
      $inc: {
        availableBalance: amount,
        totalWithdrawn: -Math.min(amount, Number(wallet.totalWithdrawn) || 0),
      },
    },
    { new: true, ...opts }
  );
  if (!updated) throw new Error('Wallet not found');

  const txnId = generateTransactionId('WTR');
  await Transaction.create(
    [
      {
        transactionId: txnId,
        driverId,
        type: 'refund',
        amount,
        currency: updated.currency,
        balanceBefore,
        balanceAfter: updated.availableBalance,
        metadata: { reference, reason: 'withdrawal_rejected' },
      },
    ],
    opts
  );

  return { wallet: updated, transactionId: txnId };
}

/**
 * Refund: deduct from driver wallet if already credited (pending or available).
 * Creates refund transaction.
 */
async function debitRefund(driverId, amount, rideId, reason, session = null) {
  if (amount <= 0) throw new Error('Refund debit amount must be positive');

  const opts = session ? { session } : {};
  const wallet = await DriverWallet.findOne({ driverId }).session(session || null);
  if (!wallet) throw new Error('Wallet not found');

  await releasePendingForDriver(driverId, session);
  const walletRefreshed = await DriverWallet.findOne({ driverId }).session(session || null);

  const deductFromAvailable = Math.min(amount, walletRefreshed.availableBalance);
  const deductFromPending = amount - deductFromAvailable;
  const balanceBefore = walletRefreshed.availableBalance + walletRefreshed.pendingBalance;

  if (deductFromPending > 0) {
    const pendingCredits = [...walletRefreshed.pendingCredits].sort(
      (a, b) => new Date(a.availableAt) - new Date(b.availableAt)
    );
    let remaining = deductFromPending;
    const newPendingCredits = [];
    for (const c of pendingCredits) {
      if (remaining <= 0) {
        newPendingCredits.push(c);
        continue;
      }
      const take = Math.min(c.amount, remaining);
      remaining -= take;
      if (c.amount > take) {
        newPendingCredits.push({
          amount: c.amount - take,
          availableAt: c.availableAt,
          rideId: c.rideId,
        });
      }
    }
    walletRefreshed.pendingCredits = newPendingCredits;
    walletRefreshed.pendingBalance -= deductFromPending;
  }

  walletRefreshed.availableBalance -= deductFromAvailable;
  walletRefreshed.totalEarned = Math.max(0, walletRefreshed.totalEarned - amount);
  await walletRefreshed.save(opts);

  const balanceAfter = walletRefreshed.availableBalance + walletRefreshed.pendingBalance;

  const txnId = generateTransactionId('REF');
  await Transaction.create(
    [
      {
        transactionId: txnId,
        rideId,
        driverId,
        type: 'refund',
        amount: -amount,
        currency: walletRefreshed.currency,
        balanceBefore,
        balanceAfter,
        metadata: { reason },
      },
    ],
    opts
  );

  return { wallet: walletRefreshed, transactionId: txnId };
}

/**
 * Credit driver available balance when rider cancels (after accept / after arrival).
 * Goes to DriverWallet (what the driver app displays), not UserWallet.
 * Idempotent per ride + driver via Transaction row.
 */
async function creditCancellationCompensation(driverId, amount, rideId, session = null) {
  if (!driverId || amount <= 0) return null;
  const opts = session ? { session } : {};

  const dup = await Transaction.findOne({
    rideId,
    driverId,
    type: 'cancellation_compensation',
  })
    .session(session || null)
    .lean();
  if (dup) return { duplicate: true, transactionId: dup.transactionId };

  let wallet = await DriverWallet.findOne({ driverId }).session(session || null);
  if (!wallet) throw new Error('DriverWallet not found');

  const balanceBefore = wallet.availableBalance;
  const balanceAfter = balanceBefore + amount;

  wallet = await DriverWallet.findOneAndUpdate(
    { driverId },
    {
      $inc: {
        availableBalance: amount,
        totalEarned: amount,
        todayEarnings: amount,
      },
    },
    { new: true, ...opts }
  );
  if (!wallet) throw new Error('DriverWallet credit failed');

  const txnId = generateTransactionId('CAN');
  await Transaction.create(
    [
      {
        transactionId: txnId,
        rideId,
        driverId,
        type: 'cancellation_compensation',
        amount,
        currency: wallet.currency,
        balanceBefore,
        balanceAfter,
        metadata: { source: 'rider_cancellation' },
      },
    ],
    opts
  );

  // Compensation lands directly in available balance — sweep any debt.
  await sweepCommissionOwed(driverId, session);

  return { wallet, transactionId: txnId };
}

/**
 * Reimburse a cash-ride promo. The rider handed the driver the discounted fare,
 * while commission was booked on the full fare. Credit the difference now.
 * Idempotent per ride via the promo_subsidy Transaction row.
 */
async function creditPromoSubsidy(driverId, subsidyAmount, rideId, currency = 'NGN', session = null) {
  const amount = Math.max(0, Number(subsidyAmount) || 0);
  if (!driverId || amount <= 0) return { credited: 0 };
  const opts = session ? { session } : {};

  if (rideId) {
    const dup = await Transaction.findOne({ rideId, driverId, type: 'promo_subsidy' })
      .session(session || null)
      .lean();
    if (dup) return { duplicate: true, credited: 0 };
  }

  await getOrCreateWallet(driverId, currency);
  const before = await DriverWallet.findOne({ driverId }).session(session || null);
  const balanceBefore = Number(before?.availableBalance) || 0;

  const wallet = await DriverWallet.findOneAndUpdate(
    { driverId },
    { $inc: { availableBalance: amount, totalEarned: amount } },
    { new: true, ...opts }
  );
  if (!wallet) throw new Error('Wallet not found');

  const txnId = generateTransactionId('PRM');
  await Transaction.create(
    [
      {
        transactionId: txnId,
        rideId,
        driverId,
        type: 'promo_subsidy',
        amount,
        currency: wallet.currency || currency,
        balanceBefore,
        balanceAfter: balanceBefore + amount,
        metadata: { rideId: rideId?.toString(), source: 'cash_promo' },
      },
    ],
    opts
  );

  return { wallet, transactionId: txnId, credited: amount };
}

export {
  getOrCreateWallet,
  creditRideEarning,
  recordRefundClawback,
  sweepClawbackOwed,
  creditCancellationCompensation,
  creditPromoSubsidy,
  accrueCommissionDebt,
  sweepCommissionOwed,
  getWithdrawableBalance,
  isDriverOverCommissionCeiling,
  releasePendingForDriver,
  releaseAllPendingBalances,
  debitForPayout,
  debitChangeFromDriver,
  undoChangeDebit,
  creditWithdrawalRejection,
  debitRefund,
  PENDING_HOURS,
  COMMISSION_DEBT_CEILING,
  generateTransactionId,
  utcDayKey,
};
