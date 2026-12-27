/**
 * One place that turns a successful Paystack `ride_card` charge into a paid ride.
 *
 * Called by the app (/payment/verify-ride-card) and by the Paystack webhook, in any order and possibly at once. The
 * ride is claimed with a single conditional update, so exactly one caller marks it paid and starts the driver search.
 * This money is payment for a ride: it must never be credited to the rider's wallet.
 */
import Payment from '../models/Payment.js';
import Ride from '../models/Ride.js';
import logger from '../utils/logger.js';
import { refundTransaction } from './paystackService.js';
import { startRideSearchAfterCardPayment } from './rideCardPaymentDispatch.js';

const PAID_RIDE_STATUSES = ['charged', 'held', 'completed', 'settled'];

/** Paystack normally returns metadata as an object, but it can come back as a JSON string. */
export function parsePaystackMetadata(metadata) {
  if (metadata && typeof metadata === 'object') return metadata;
  if (typeof metadata === 'string' && metadata.trim().startsWith('{')) {
    try {
      return JSON.parse(metadata) || {};
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * The charge succeeded but its ride cannot use it (cancelled, already paid with another charge). Send it back.
 * The Payment row is claimed first so two callers cannot both ask Paystack for a refund.
 */
async function refundUnusableCharge(reference, reason) {
  const claimed = await Payment.findOneAndUpdate(
    { reference, status: { $in: ['initialized', 'pending', 'failed'] } },
    { $set: { status: 'processing', failureReason: reason } },
    { new: true }
  );
  if (!claimed) {
    const existing = await Payment.findOne({ reference }).select('status').lean();
    if (existing?.status === 'refunded' || existing?.status === 'processing') return { outcome: 'refunded' };
    return { outcome: 'needs_review', reason: `${reason}; no payment record to refund` };
  }

  const result = await refundTransaction(reference);
  if (!result?.status) {
    await Payment.updateOne({ _id: claimed._id }, { $set: { status: 'failed' } });
    logger.error(`Ride card charge ${reference} needs a manual refund: ${reason}`);
    return { outcome: 'needs_review', reason: `${reason}; automatic refund failed` };
  }
  await Payment.updateOne(
    { _id: claimed._id },
    { $set: { status: 'refunded', refundReason: reason, refundedAt: new Date(), refundAmount: claimed.amount } }
  );
  logger.info(`Ride card charge ${reference} refunded: ${reason}`);
  return { outcome: 'refunded' };
}

/**
 * @param {object} p
 * @param {string} p.reference   Paystack reference of a charge Paystack reports as successful
 * @param {number} p.amountKobo  amount Paystack received
 * @param {object} p.metadata    { type:'ride_card', userId, rideId }
 * @returns {Promise<{outcome:'paid'|'already_paid'|'refunded'|'needs_review', ride?:object, amount:number, driversNotified?:number, reason?:string}>}
 */
export async function fulfilRideCardPayment({ reference, amountKobo, metadata }) {
  const { rideId, userId } = parsePaystackMetadata(metadata);
  const amount = Number(amountKobo || 0) / 100;
  const review = (reason) => {
    logger.error(`Ride card charge ${reference} needs review: ${reason}`);
    return { outcome: 'needs_review', reason, amount };
  };

  const ride = rideId ? await Ride.findById(rideId) : null;
  if (!ride) return review('ride not found');
  if (String(ride.rider) !== String(userId)) return review('ride belongs to another rider');

  const existing = await Payment.findOne({ reference }).lean();
  if (existing?.status === 'completed') return { outcome: 'already_paid', ride, amount };
  if (existing?.status === 'refunded') return { outcome: 'refunded', ride, amount };
  if (existing && Math.round(Number(existing.amount) * 100) > Number(amountKobo)) {
    return review(`expected ₦${existing.amount}, received ₦${amount}`);
  }

  const claimed = await Ride.findOneAndUpdate(
    {
      _id: ride._id,
      status: { $nin: ['cancelled', 'completed', 'no-driver-found'] },
      paymentStatus: { $in: ['pending', 'failed', null] },
    },
    { $set: { paymentStatus: 'charged', paymentMethod: 'card', cardPaymentReference: reference } },
    { new: true }
  );

  if (!claimed) {
    const now = await Ride.findById(ride._id);
    if (now.cardPaymentReference === reference) return { outcome: 'already_paid', ride: now, amount };
    if (PAID_RIDE_STATUSES.includes(now.paymentStatus)) {
      // Paid before cardPaymentReference existed: cannot tell whether this is the same charge, so do not move money.
      if (!now.cardPaymentReference) return review('ride already paid; check whether this is a second charge');
      return { ...(await refundUnusableCharge(reference, 'ride_already_paid')), ride: now, amount };
    }
    return { ...(await refundUnusableCharge(reference, `ride_${now.status}`)), ride: now, amount };
  }

  await Payment.findOneAndUpdate(
    { reference },
    {
      $set: {
        user: claimed.rider,
        ride: claimed._id,
        amount,
        method: 'card',
        status: 'completed',
        paymentType: 'ride_payment',
        transactionId: reference,
        paidAt: new Date(),
      },
    },
    { upsert: true, new: true }
  ).catch((err) => logger.error(`Ride card payment row for ${reference} not saved: ${err.message}`));

  let driversNotified = 0;
  try {
    ({ drivers_notified: driversNotified } = await startRideSearchAfterCardPayment(claimed._id));
  } catch (err) {
    logger.error(`Driver search after card payment failed for ride ${claimed._id}: ${err.message}`);
  }
  logger.info(`Ride card payment confirmed for ride ${claimed._id} (₦${amount}); drivers_notified=${driversNotified}`);
  return { outcome: 'paid', ride: claimed, amount, driversNotified };
}
