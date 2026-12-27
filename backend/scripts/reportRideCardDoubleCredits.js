/**
 * Lists card payments for rides that were ALSO credited to the rider's wallet by the old webhook code. Read only.
 *
 *   node scripts/reportRideCardDoubleCredits.js
 */
import '../src/config/env.js';
import mongoose from 'mongoose';
import Payment from '../src/models/Payment.js';
import WalletFundingTransaction from '../src/models/WalletFundingTransaction.js';

await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false });
try {
  const rows = await Payment.aggregate([
    { $match: { method: 'card', paymentType: 'ride_payment', ride: { $ne: null }, reference: { $type: 'string' } } },
    { $lookup: { from: WalletFundingTransaction.collection.name, localField: 'reference', foreignField: 'reference', as: 'credit' } },
    { $match: { 'credit.0': { $exists: true } } },
    { $sort: { createdAt: 1 } },
    { $project: { reference: 1, status: 1, amount: 1, user: 1, ride: 1, createdAt: 1 } },
  ]);
  for (const r of rows) {
    // completed: ride paid AND wallet credited. refunded: card refunded AND wallet credited.
    // anything else: the ride was never marked paid, so the wallet credit is the only value the rider received.
    const verdict = ['completed', 'refunded'].includes(r.status) ? 'DOUBLE' : 'wallet only';
    console.log([verdict, r.createdAt.toISOString(), r.reference, r.status, `₦${r.amount}`, `user ${r.user}`, `ride ${r.ride}`].join('  '));
  }
  const doubles = rows.filter((r) => ['completed', 'refunded'].includes(r.status));
  console.log(`${doubles.length} double credit(s), ₦${doubles.reduce((s, r) => s + r.amount, 0)} in total`);
} finally {
  await mongoose.disconnect();
}
