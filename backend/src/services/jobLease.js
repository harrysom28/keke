import mongoose from 'mongoose';
import logger from '../utils/logger.js';

/**
 * Run a background job on one server at a time.
 *
 * Every server copy starts the same timers. The first to take the lease runs the job and the others skip that round.
 * The lease is not released early, because another copy's timer may fire moments later. It expires by itself, so a
 * server that dies cannot block the job. Keep `leaseMs` a little shorter than the job's interval.
 */
export async function runExclusive(name, leaseMs, fn) {
  const now = new Date();
  try {
    await mongoose.connection
      .collection('job_leases')
      .updateOne(
        { _id: name, until: { $lte: now } },
        { $set: { until: new Date(now.getTime() + leaseMs), pid: process.pid } },
        { upsert: true }
      );
  } catch (err) {
    // Duplicate key: the lease exists and has not expired, so another copy has this round.
    if (err?.code !== 11000) logger.warn(`Job ${name} skipped, lease unavailable: ${err.message}`);
    return false;
  }
  await fn();
  return true;
}
