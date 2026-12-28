import Ride from '../models/Ride.js';
import RideOffer from '../models/RideOffer.js';
import logger from '../utils/logger.js';
import rideMatchingService from './rideMatchingService.js';
import notificationService from './notificationService.js';
import { dispatchRide, notifyNoDriverFound } from './driverNotificationService.js';
import { runExclusive } from './jobLease.js';
import { SCHEDULED_DISPATCH_LEAD_MS, PICKUP_REMINDER_LEAD_MS } from '../utils/scheduledRide.js';

/**
 * Service to handle scheduled rides
 * Automatically assigns drivers when scheduled time arrives
 */
class ScheduledRideService {
  constructor() {
    this.intervalId = null;
    this.isRunning = false;
  }

  /**
   * Start the scheduled ride processor
   */
  start() {
    // Check for scheduled rides every minute
    this.intervalId = setInterval(() => {
      runExclusive('scheduled-rides', 54_000, () => this.processScheduledRides()).catch((err) =>
        logger.error(`Scheduled ride tick failed: ${err.message}`)
      );
    }, 60000); // 1 minute

    logger.info('Scheduled ride service started');
  }

  /**
   * Stop the scheduled ride processor
   */
  stop() {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
      logger.info('Scheduled ride service stopped');
    }
  }

  /**
   * Remind drivers of bookings they accepted earlier. Without this only the app's own screens show them.
   */
  async remindDrivers(now = new Date()) {
    const due = await Ride.find({
      isScheduled: true,
      status: 'accepted',
      driver: { $ne: null },
      scheduledAt: { $gt: now, $lte: new Date(now.getTime() + PICKUP_REMINDER_LEAD_MS) },
      // Accepted at short notice: the driver has just seen it.
      acceptedAt: { $lte: new Date(now.getTime() - 5 * 60_000) },
    })
      .select('driver scheduledAt pickupLocation pickupReminderFor')
      .populate('driver', 'user')
      .lean();

    for (const ride of due) {
      if (!ride.driver?.user || String(ride.pickupReminderFor) === String(ride.driver._id)) continue;
      // Claimed before sending, so a second server or a slow tick cannot send it twice.
      const claimed = await Ride.updateOne(
        { _id: ride._id, status: 'accepted', driver: ride.driver._id, pickupReminderFor: { $ne: ride.driver._id } },
        { $set: { pickupReminderFor: ride.driver._id } }
      );
      if (!claimed.modifiedCount) continue;

      const minutes = Math.max(1, Math.round((new Date(ride.scheduledAt) - now) / 60_000));
      const place = ride.pickupLocation?.name || ride.pickupLocation?.address || 'the pickup point';
      await notificationService.sendToUser(ride.driver.user, 'driver', {
        title: 'Upcoming booking',
        message: `Pickup in ${minutes} min at ${place}. Please head there in time.`,
        type: 'alert',
        priority: 'high',
        screen: 'home',
        ride_id: ride._id,
        event_key: 'pickup_reminder',
        data: { subType: 'pickup_reminder', rideId: String(ride._id) },
      });
    }
  }

  /**
   * Process scheduled rides that are ready to be assigned
   */
  async processScheduledRides() {
    if (this.isRunning) {
      logger.warn('Scheduled ride processor still running, skipping this tick');
      return;
    }
    this.isRunning = true;
    try {
      const now = new Date();
      await this.remindDrivers(now).catch((err) => logger.error(`Pickup reminders failed: ${err.message}`));

      const fiveMinutesFromNow = new Date(now.getTime() + SCHEDULED_DISPATCH_LEAD_MS);

      // Find scheduled rides that are within 5 minutes of their scheduled time
      // and haven't been assigned a driver yet
      const scheduledRides = await Ride.find({
        isScheduled: true,
        status: { $in: ['requested', 'searching', 'scheduled'] },
        scheduledAt: {
          $lte: fiveMinutesFromNow,
          $gte: now,
        },
        driver: null,
        // Do not auto-dispatch unpaid card bookings
        $nor: [{ paymentMethod: 'card', paymentStatus: 'pending' }],
      })
        .populate('rider', 'name phone deviceToken')
        .populate('vehicleType')
        .lean();

      for (const ride of scheduledRides) {
        try {
          const excludeIds = (ride.notifiedDriverIds || []).map((id) => id.toString());
          const matchedDrivers = await rideMatchingService.findAndMatchDrivers(
            ride,
            undefined,
            5,
            excludeIds
          );

          if (matchedDrivers.length > 0) {
            setImmediate(() => {
              (async () => {
                try {
                  const rideDoc = await Ride.findById(ride._id)
                    .populate('rider', 'name phone profileImage rating deviceToken')
                    .populate('vehicleType');
                  if (!rideDoc) return;

                  await dispatchRide(rideDoc, matchedDrivers);
                } catch (err) {
                  logger.error(
                    `Scheduled ride dispatchRide failed for ${ride._id}: ${err.message}`
                  );
                }
              })();
            });
          }
        } catch (error) {
          logger.error(`Error processing scheduled ride ${ride._id}: ${error.message}`);
        }
      }

      // Also check for scheduled rides that are past their time but still unassigned
      const overdueRides = await Ride.find({
        isScheduled: true,
        status: { $in: ['requested', 'searching', 'scheduled'] },
        scheduledAt: { $lt: now },
        driver: null,
        $nor: [{ paymentMethod: 'card', paymentStatus: 'pending' }],
      })
        .populate('rider', 'name phone deviceToken')
        .lean();

      for (const ride of overdueRides) {
        try {
          // Try to find alternative drivers with larger radius
          const excludeIds = (ride.notifiedDriverIds || []).map((id) => id.toString());
          const matchedDrivers = await rideMatchingService.findAndMatchDrivers(
            ride,
            undefined,
            10,
            excludeIds
          );

          if (matchedDrivers.length > 0) {
            setImmediate(() => {
              (async () => {
                try {
                  const rideDoc = await Ride.findById(ride._id)
                    .populate('rider', 'name phone profileImage rating deviceToken')
                    .populate('vehicleType');
                  if (!rideDoc) return;

                  await dispatchRide(rideDoc, matchedDrivers);
                } catch (err) {
                  logger.error(
                    `Overdue scheduled ride dispatchRide failed for ${ride._id}: ${err.message}`
                  );
                }
              })();
            });
          } else if (
            // Someone still has the offer on screen: give them until it expires.
            !(await RideOffer.exists({ ride_id: ride._id, status: 'pending', expires_at: { $gt: new Date() } }))
          ) {
            // Only if it is still waiting: a driver may have accepted while we were searching.
            const closed = await Ride.findOneAndUpdate(
              { _id: ride._id, driver: null, status: { $in: ['requested', 'searching', 'scheduled'] } },
              {
                $set: { status: 'no-driver-found' },
                $push: {
                  statusHistory: {
                    status: 'no-driver-found',
                    timestamp: new Date(),
                    note: 'No driver found for scheduled ride',
                  },
                },
              }
            );
            if (closed) {

              const deviceToken = ride.rider?.deviceToken;
              if (deviceToken) {
                const pushData = notificationService.buildStandardPushData({
                  type: 'ride_update',
                  subType: 'no_driver_found',
                  rideId: ride._id.toString(),
                  screen: 'ride_tracking',
                  priority: 'high',
                });
                await notificationService.sendPushNotification(
                  deviceToken,
                  'No Driver Available',
                  'We couldn\'t find a driver for your scheduled ride. Please try again.',
                  pushData,
                  ride.rider?._id?.toString?.()
                );
              }
            }
          }
        } catch (error) {
          logger.error(`Error processing overdue scheduled ride ${ride._id}: ${error.message}`);
        }
      }
    } catch (error) {
      logger.error(`Error in scheduled ride processor: ${error.message}`);
    } finally {
      this.isRunning = false;
    }
  }
}

/**
 * Offer an unassigned scheduled ride to nearby drivers.
 * Does not cancel the booking if nobody is found — the poller/overdue path owns that.
 */
export async function offerUnassignedScheduledRide(
  rideId,
  { excludeDriverIds = [], overdue = false } = {}
) {
  const rideDoc = await Ride.findById(rideId)
    .populate('rider', 'name phone profileImage rating deviceToken')
    .populate('vehicleType');

  if (!rideDoc || rideDoc.driver) return { offered: false };
  if (!['requested', 'searching', 'scheduled'].includes(rideDoc.status)) {
    return { offered: false };
  }
  if (
    rideDoc.paymentMethod === 'card' &&
    String(rideDoc.paymentStatus || '').toLowerCase() === 'pending'
  ) {
    return { offered: false };
  }

  const matchedDrivers = await rideMatchingService.findAndMatchDrivers(
    rideDoc,
    undefined,
    overdue ? 10 : 5,
    excludeDriverIds
  );

  if (matchedDrivers.length === 0) {
    logger.info(`offerUnassignedScheduledRide: no drivers for ${rideId}`);
    return { offered: false };
  }

  await dispatchRide(rideDoc, matchedDrivers);
  return { offered: true, driverCount: matchedDrivers.length };
}

const scheduledRideService = new ScheduledRideService();

export default scheduledRideService;
