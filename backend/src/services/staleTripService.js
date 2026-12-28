import Ride from '../models/Ride.js';
import Driver from '../models/Driver.js';
import UserWalletTransaction from '../models/UserWalletTransaction.js';
import logger from '../utils/logger.js';
import { getSocketService } from './socketService.js';
import { logRideAudit } from './rideAuditLogService.js';
import { safeTrigger } from './pusherService.js';
import { runExclusive } from './jobLease.js';

// 15 minutes is a real signal-loss window (device dead, network gone, app
// killed by OEM). The old 8-minute value fired on normal trips because the
// trigger was Ride.updatedAt — which doesn't bump during an in-progress
// trip at all. Now that `lastDriverLocationAt` is a true GPS heartbeat from
// the driver's device, 15 minutes is safely above normal trip duration.
const STALE_MINUTES = 15;
// Legacy rides that existed before lastDriverLocationAt was introduced
// fall back to updatedAt with a longer window so they're not falsely flagged
// during the deploy.
const STALE_LEGACY_MINUTES = 20;
const TICK_MS = 5 * 60 * 1000;
const STALE_SEARCHING_MINUTES = 30;
/**
 * Driver accepted (or marked en-route / arrived) but the ride hasn't progressed.
 * When the ride doc has had no updates for this many minutes we treat the driver
 * as a no-show, refund the rider's escrow hold in full and free the driver.
 */
const STALE_PRE_PICKUP_MINUTES = 12;
/** A driver waiting at the pickup with a live phone is not a no-show. Give the rider this long to come out. */
const MAX_PICKUP_WAIT_MINUTES = 30;

/** The driver marked arrived, is still inside the wait limit, and their phone is still reporting. */
async function isDriverWaitingAtPickup(ride) {
  if (ride.status !== 'arrived' || !ride.driver || !ride.arrivedAt) return false;
  if (Date.now() - new Date(ride.arrivedAt).getTime() > MAX_PICKUP_WAIT_MINUTES * 60 * 1000) return false;
  return Boolean(
    await Driver.exists({
      _id: ride.driver,
      'currentLocation.lastUpdated': { $gt: new Date(Date.now() - STALE_PRE_PICKUP_MINUTES * 60 * 1000) },
    })
  );
}

function stopRideAutomationTimers(rideId) {
  const id = rideId?.toString?.() || String(rideId || '');
  if (!id) return;
  if (global.automationTimers && global.automationTimers.has(id)) {
    const timers = global.automationTimers.get(id);
    timers.forEach((t) => clearTimeout(t));
    global.automationTimers.delete(id);
    logger.info(`🧹 Stopped automation timers for stale ride ${id}`);
  }
}

async function emitTripEventToRiderAndDriver(ride, event, payload) {
  const socketService = getSocketService();
  if (socketService?.io) {
    if (ride?.rider) socketService.io.to(`user:${ride.rider.toString()}`).emit(event, payload);
    const driverDocId = ride?.driver?.toString?.() || null;
    if (driverDocId) socketService.io.to(`driver:${driverDocId}`).emit(event, payload);
    try {
      const driverDoc = driverDocId ? await Driver.findById(driverDocId).select('user').lean() : null;
      const driverUserId = driverDoc?.user?.toString?.();
      if (driverUserId) socketService.io.to(`driver:${driverUserId}`).emit(event, payload);
    } catch {
      // ignore
    }
  }

  if (ride?._id) {
    // Fire-and-forget on purpose (a Pusher outage must not slow the sweep); safeTrigger never rejects.
    void safeTrigger(`private.ride.${ride._id.toString()}`, event, payload);
  }
}

/**
 * Change a ride only if it is still in the state the sweep saw. The sweep handles rides one by one, so a trip can start,
 * end or come back online before its turn; saving the copy read earlier would undo that.
 */
async function claimRide(ride, stillStale, $set, note) {
  const claimed = await Ride.findOneAndUpdate(
    { _id: ride._id, status: ride.status, ...stillStale },
    { $set, $push: { statusHistory: { status: $set.status, timestamp: new Date(), note } } }
  );
  if (claimed) ride.status = $set.status;
  return Boolean(claimed);
}

export async function flagRideAsStaleTimeout(ride, stillStale = {}) {
  if (!ride || ride.status !== 'in-progress') return false;

  const claimed = await claimRide(
    ride,
    stillStale,
    {
      status: 'issue_flagged',
      completed_by: 'system',
      completion_reason: 'timeout',
      flag: ride.flag || 'stale_timeout',
    },
    `Auto-flagged by system (no driver GPS ping for > ${STALE_MINUTES}m)`
  );
  if (!claimed) return false;

  stopRideAutomationTimers(ride._id);

  if (ride.driver) {
    try {
      const { restoreDriverAvailabilityAfterTrip } = await import('./driverAvailabilityService.js');
      await restoreDriverAvailabilityAfterTrip(ride.driver);
    } catch (err) {
      logger.warn(`Failed to restore driver ${ride.driver} after stale flag: ${err.message}`);
    }
  }

  await logRideAudit({
    rideId: ride._id,
    action: 'stale_flag',
    initiatedBy: null,
    initiatedByRole: 'system',
    details: { reason: 'timeout', staleMinutes: STALE_MINUTES },
  });

  await emitTripEventToRiderAndDriver(ride, 'trip:flagged', { rideId: ride._id.toString(), reason: 'timeout' });

  try {
    const { sendToUser } = await import('./notificationService.js');
    await sendToUser(ride.rider, 'rider', {
      title: 'Trip flagged',
      message: 'Your trip was automatically flagged. Support will review it shortly.',
      type: 'alert',
      priority: 'high',
      screen: 'home',
      ride_id: ride._id,
      event_key: 'trip_flagged_timeout',
      data: { subType: 'trip_flagged', rideId: ride._id.toString(), reason: 'timeout' },
    });
    if (ride.driver) {
      const driverDoc = await Driver.findById(ride.driver).select('user').lean();
      if (driverDoc?.user) {
        await sendToUser(driverDoc.user, 'driver', {
          title: 'Trip flagged — you are online',
          message: 'This trip was flagged for review. You can accept new rides now.',
          type: 'alert',
          priority: 'high',
          screen: 'home',
          ride_id: ride._id,
          event_key: 'trip_flagged_timeout',
          data: { subType: 'trip_flagged', rideId: ride._id.toString(), reason: 'timeout' },
        });
      }
    }
  } catch (err) {
    logger.warn(`Stale ride push failed for ride ${ride._id}: ${err.message}`);
  }

  return true;
}

/** How long after losing signal a driver can still pick the trip up again. */
const RESUME_WINDOW_MS = 3 * 60 * 60 * 1000;

/**
 * The driver is back after their trip was closed for lost signal: reopen it, so they can end it and be paid. Without
 * this a dead zone of 15 minutes takes the trip away from both apps for good.
 * Not when it is old, was reviewed by an admin, or either person is on another trip by now.
 */
export async function resumeTimedOutTrip(driverId) {
  const closedForSignal = {
    driver: driverId,
    status: 'issue_flagged',
    completed_by: 'system',
    completion_reason: 'timeout',
    updatedAt: { $gt: new Date(Date.now() - RESUME_WINDOW_MS) },
  };
  const ride = await Ride.findOne(closedForSignal).sort({ updatedAt: -1 }).select('_id rider').lean();
  if (!ride) return null;
  const [driverBusy, riderBusy] = await Promise.all([
    Ride.findActiveRideForDriver(driverId),
    Ride.findActiveRideForRider(ride.rider),
  ]);
  if (driverBusy || riderBusy) return null;

  const now = new Date();
  const resumed = await Ride.findOneAndUpdate(
    { ...closedForSignal, _id: ride._id },
    {
      $set: { status: 'in-progress', completed_by: null, completion_reason: null, flag: null, lastDriverLocationAt: now },
      $push: { statusHistory: { status: 'in-progress', timestamp: now, note: 'Driver back online; trip resumed' } },
    },
    { new: true }
  );
  if (!resumed) return null;

  await Driver.updateOne({ _id: driverId }, { $set: { isAvailable: false } });
  logger.info(`Trip ${ride._id} resumed: driver ${driverId} is back online`);
  const rideId = ride._id.toString();
  await emitTripEventToRiderAndDriver(resumed, 'trip:driver_online', { rideId, resumed: true });
  try {
    await logRideAudit({
      rideId: ride._id,
      action: 'driver_reconnected',
      initiatedBy: null,
      initiatedByRole: 'system',
      details: { resumedFrom: 'issue_flagged' },
    });
    const { sendToUser } = await import('./notificationService.js');
    await sendToUser(ride.rider, 'rider', {
      title: 'Your trip is back on',
      message: 'Your driver is connected again, so your trip continues.',
      type: 'alert',
      priority: 'high',
      screen: 'home',
      ride_id: ride._id,
      event_key: 'trip_resumed',
      data: { subType: 'trip_resumed', rideId },
    });
  } catch (err) {
    logger.warn(`Trip resumed notice failed for ride ${rideId}: ${err.message}`);
  }
  return resumed;
}

class StaleTripService {
  constructor() {
    this.intervalId = null;
    this.isRunning = false;
  }

  start() {
    if (this.intervalId) return;
    const run = () =>
      runExclusive('stale-trips', TICK_MS * 0.9, () => this.tick()).catch((err) =>
        logger.error(`Stale trip tick failed: ${err.message}`)
      );
    this.intervalId = setInterval(run, TICK_MS);
    // Run once on boot
    run();
    logger.info('Stale trip service started');
  }

  stop() {
    if (this.intervalId) clearInterval(this.intervalId);
    this.intervalId = null;
    logger.info('Stale trip service stopped');
  }

  async tick() {
    if (this.isRunning) return;
    this.isRunning = true;
    try {
      // ── Flag stale in-progress rides ──────────────────────────────────
      // Primary signal: lastDriverLocationAt (true GPS heartbeat from driver
      // during active trip). Fallback: updatedAt for legacy rides that
      // predate that field.
      const cutoff = new Date(Date.now() - STALE_MINUTES * 60 * 1000);
      const legacyCutoff = new Date(Date.now() - STALE_LEGACY_MINUTES * 60 * 1000);
      const staleRides = await Ride.find({
        status: 'in-progress',
        $or: [
          { lastDriverLocationAt: { $lt: cutoff } },
          {
            lastDriverLocationAt: { $exists: false },
            updatedAt: { $lt: legacyCutoff },
          },
          {
            lastDriverLocationAt: null,
            updatedAt: { $lt: legacyCutoff },
          },
        ],
      }).select('_id rider driver status startedAt updatedAt lastDriverLocationAt flag completed_by completion_reason statusHistory fare');

      if (staleRides.length > 0) {
        logger.warn(`Found ${staleRides.length} stale in-progress rides to flag`);
      }

      for (const ride of staleRides) {
        try {
          await flagRideAsStaleTimeout(ride, { lastDriverLocationAt: ride.lastDriverLocationAt ?? null });
        } catch (err) {
          logger.error(`Failed to flag stale ride ${ride?._id}: ${err.message}`);
        }
      }

      // ── Cancel stale searching/requested rides ────────────────────────
      const searchCutoff = new Date(Date.now() - STALE_SEARCHING_MINUTES * 60 * 1000);
      const staleSearchingRides = await Ride.find({
        status: { $in: ['searching', 'requested'] },
        updatedAt: { $lt: searchCutoff },
      }).select('_id rider driver status createdAt updatedAt statusHistory completed_by completion_reason');

      if (staleSearchingRides.length > 0) {
        logger.warn(`Found ${staleSearchingRides.length} stale searching/requested rides to cancel`);
      }

      for (const ride of staleSearchingRides) {
        try {
          const claimed = await claimRide(
            ride,
            { updatedAt: { $lt: searchCutoff } },
            {
              status: 'cancelled',
              completed_by: null,
              completion_reason: null,
              cancellation: {
                cancelledBy: 'system',
                reason: 'No driver found within time limit',
                cancelledAt: new Date(),
                cancellationFee: 0,
              },
            },
            `Auto-cancelled by system: no driver found after ${STALE_SEARCHING_MINUTES} minutes`
          );
          if (!claimed) continue;

          stopRideAutomationTimers(ride._id);

          logger.info(`Auto-cancelled stale searching ride ${ride._id}`);

          // Notify rider
          try {
            const { sendToUser } = await import('./notificationService.js');
            await sendToUser(ride.rider, 'rider', {
              title: 'No driver found',
              message: 'We could not find a driver for your ride. Please try again.',
              type: 'alert',
              priority: 'high',
              screen: 'home',
              ride_id: ride._id,
              event_key: 'ride_cancelled_no_driver',
              data: { subType: 'ride_cancelled', rideId: ride._id.toString(), reason: 'no_driver' },
            });
          } catch (err) {
            logger.warn(`Stale searching ride push failed for ride ${ride._id}: ${err.message}`);
          }

          // Notify via Pusher
          await emitTripEventToRiderAndDriver(ride, 'trip:cancelled', {
            rideId: ride._id.toString(),
            reason: 'no_driver',
          });

        } catch (err) {
          logger.error(`Failed to cancel stale searching ride ${ride?._id}: ${err.message}`);
        }
      }
      // ── End stale searching cleanup ───────────────────────────────────

      // ── Cancel rides stuck after accept (driver no-show) ──────────────
      const prePickupCutoff = new Date(Date.now() - STALE_PRE_PICKUP_MINUTES * 60 * 1000);
      const stuckPrePickupRides = await Ride.find({
        status: { $in: ['accepted', 'driver_en_route', 'arrived'] },
        updatedAt: { $lt: prePickupCutoff },
        // A booking is accepted long before its pickup: the driver is only late once that time has passed.
        $or: [{ isScheduled: { $ne: true } }, { scheduledAt: null }, { scheduledAt: { $lt: prePickupCutoff } }],
      }).select(
        '_id rider driver status paymentMethod paymentStatus fare statusHistory acceptedAt arrivedAt completed_by completion_reason cancellation'
      );

      if (stuckPrePickupRides.length > 0) {
        logger.warn(
          `Found ${stuckPrePickupRides.length} stuck pre-pickup rides to auto-cancel (driver no-show)`
        );
      }

      for (const ride of stuckPrePickupRides) {
        try {
          if (await isDriverWaitingAtPickup(ride)) continue;
          await autoCancelStuckPrePickupRide(ride, prePickupCutoff);
        } catch (err) {
          logger.error(`Failed to auto-cancel stuck ride ${ride?._id}: ${err.message}`);
        }
      }
      // ── End stuck pre-pickup cleanup ──────────────────────────────────

      try {
        await nudgeDriversWithStaleGps();
      } catch (err) {
        logger.warn(`GPS nudge failed: ${err.message}`);
      }

    } catch (err) {
      logger.error(`Stale trip tick failed: ${err.message}`);
    } finally {
      this.isRunning = false;
    }
  }
}

async function autoCancelStuckPrePickupRide(ride, cutoff) {
  const previousStatus = ride.status;
  const rideId = ride._id;

  // Before any money moves: the trip may have started since the sweep read it.
  const claimed = await claimRide(
    ride,
    { updatedAt: { $lt: cutoff } },
    {
      status: 'cancelled',
      completed_by: 'system',
      completion_reason: 'timeout',
      cancellation: {
        cancelledBy: 'system',
        reason: `Auto-cancelled: stuck in ${previousStatus} > ${STALE_PRE_PICKUP_MINUTES}m without progress`,
        cancelledAt: new Date(),
        cancellationFee: 0,
        cancellationScenario: 'driverCancel',
      },
      ...(ride.paymentMethod === 'wallet' ? { paymentStatus: 'refunded' } : {}),
    },
    `Auto-cancelled by system: no progress from ${previousStatus} for ${STALE_PRE_PICKUP_MINUTES}m`
  );
  if (!claimed) return;

  if (ride.paymentMethod === 'wallet') {
    try {
      const riderId = ride.rider?._id ?? ride.rider;
      const fareAmount = Number(ride.fare?.totalFare) || 0;
      if (riderId) {
        const hasHold = await UserWalletTransaction.findOne({
          idempotencyKey: `hold:${rideId}`,
          type: 'hold',
        })
          .select('_id')
          .lean();
        if (hasHold) {
          const { processCancellation } = await import('./escrowWalletService.js');
          await processCancellation(rideId, riderId, null, fareAmount, 'driverCancel');
          logger.info(`Escrow released for stuck pre-pickup ride ${rideId}`);
        }
      }
    } catch (escrowErr) {
      logger.error(
        `Escrow release failed for stuck pre-pickup ride ${rideId}: ${escrowErr.message}`
      );
    }
  }

  stopRideAutomationTimers(rideId);

  // Free the driver
  if (ride.driver) {
    try {
      const { restoreDriverAvailabilityAfterTrip } = await import('./driverAvailabilityService.js');
      await restoreDriverAvailabilityAfterTrip(ride.driver);
    } catch (err) {
      logger.warn(`Failed to free driver ${ride.driver} after auto-cancel: ${err.message}`);
    }
  }

  await logRideAudit({
    rideId,
    action: 'auto_cancel_no_progress',
    initiatedBy: null,
    initiatedByRole: 'system',
    details: {
      reason: 'driver_no_show',
      previousStatus,
      staleMinutes: STALE_PRE_PICKUP_MINUTES,
    },
  });

  // Notify rider
  const wasArrived = previousStatus === 'arrived';
  const refundNote =
    ride.paymentMethod === 'wallet' ? ' Your wallet hold has been released.' : '';
  const riderMessage = wasArrived
    ? `Your ride was cancelled because it never started.${refundNote}`
    : `Your driver did not arrive in time.${refundNote}`;
  try {
    const { sendToUser } = await import('./notificationService.js');
    await sendToUser(ride.rider, 'rider', {
      title: 'Ride cancelled',
      message: riderMessage,
      type: 'alert',
      priority: 'high',
      screen: 'home',
      ride_id: rideId,
      event_key: 'ride_cancelled_no_show',
      data: {
        subType: 'ride_cancelled',
        rideId: rideId.toString(),
        reason: wasArrived ? 'no_pickup' : 'driver_no_show',
      },
    });
  } catch (err) {
    logger.warn(`No-show rider push failed for ride ${rideId}: ${err.message}`);
  }

  // Notify driver (so the dashboard clears the stale ride card)
  if (ride.driver) {
    try {
      const driverDoc = await Driver.findById(ride.driver).select('user').lean();
      if (driverDoc?.user) {
        const { sendToUser } = await import('./notificationService.js');
        await sendToUser(driverDoc.user, 'driver', {
          title: 'Ride auto-cancelled',
          message: wasArrived
            ? 'The trip never started, so it was cancelled. You can take new rides now.'
            : `A ride was auto-cancelled by the system after ${STALE_PRE_PICKUP_MINUTES}m of no progress.`,
          type: 'alert',
          priority: 'normal',
          ride_id: rideId,
          event_key: 'ride_auto_cancelled',
          data: { subType: 'ride_auto_cancelled', rideId: rideId.toString() },
        });
      }
    } catch (err) {
      logger.warn(`No-show driver push failed for ride ${rideId}: ${err.message}`);
    }
  }

  await emitTripEventToRiderAndDriver(ride, 'trip:cancelled', {
    rideId: rideId.toString(),
    reason: wasArrived ? 'no_pickup' : 'driver_no_show',
    previousStatus,
  });

  logger.info(`Auto-cancelled stuck pre-pickup ride ${rideId} (was ${previousStatus})`);
}

/**
 * One push when an online driver's real GPS fix is about to fall out of
 * matching (or just did), and not again for an hour. Push only — no SMS.
 *
 * Window: lastRealFixAt older than (freshness - 30s) and newer than
 * (freshness + 5 min). Freshness is settings.dispatch.locationFreshnessSeconds.
 */
export async function nudgeDriversWithStaleGps(nowMs = Date.now()) {
  const {
    GPS_NUDGE_LEAD_SECONDS,
    GPS_NUDGE_TAIL_SECONDS,
    GPS_NUDGE_REPEAT_MS,
    GPS_NUDGE_TITLE,
    GPS_NUDGE_BODY,
  } = await import('../utils/driverGpsFix.js');
  const { getLocationMaxAgeMs } = await import('../utils/driverSearchRadius.js');

  const freshnessMs = await getLocationMaxAgeMs();
  const freshnessSec = Math.round(freshnessMs / 1000);
  const olderThan = new Date(nowMs - (freshnessSec - GPS_NUDGE_LEAD_SECONDS) * 1000);
  const newerThan = new Date(nowMs - (freshnessSec + GPS_NUDGE_TAIL_SECONDS) * 1000);
  const nudgedSince = new Date(nowMs - GPS_NUDGE_REPEAT_MS);

  // Inverted or empty window (freshness too small to lead by 30s, or the
  // bounds crossed). Nothing to send.
  if (olderThan.getTime() <= newerThan.getTime()) {
    return { sent: 0 };
  }

  const candidates = await Driver.find({
    isOnline: true,
    'currentLocation.lastRealFixAt': { $lt: olderThan, $gt: newerThan },
    $or: [{ lastGpsNudgeAt: null }, { lastGpsNudgeAt: { $lt: nudgedSince } }],
  })
    .select('_id user')
    .lean();

  if (candidates.length === 0) return { sent: 0 };

  const { sendToUser } = await import('./notificationService.js');
  let sent = 0;

  for (const driver of candidates) {
    // Claim the hour slot before sending so a second tick cannot double-push.
    const claimed = await Driver.findOneAndUpdate(
      {
        _id: driver._id,
        isOnline: true,
        'currentLocation.lastRealFixAt': { $lt: olderThan, $gt: newerThan },
        $or: [{ lastGpsNudgeAt: null }, { lastGpsNudgeAt: { $lt: nudgedSince } }],
      },
      { $set: { lastGpsNudgeAt: new Date(nowMs) } }
    );
    if (!claimed || !driver.user) continue;

    try {
      const notification = await sendToUser(driver.user, 'driver', {
        title: GPS_NUDGE_TITLE,
        message: GPS_NUDGE_BODY,
        type: 'push',
        priority: 'high',
        screen: 'home',
        event_key: 'gps_stale_nudge',
        data: { subType: 'gps_stale_nudge' },
      });
      if (notification) sent += 1;
    } catch (err) {
      logger.warn(`GPS nudge push failed for driver ${driver._id}: ${err.message}`);
    }
  }

  if (sent > 0) {
    logger.info(`GPS nudge sent to ${sent} driver(s)`);
  }
  return { sent };
}

const staleTripService = new StaleTripService();

export default staleTripService;

