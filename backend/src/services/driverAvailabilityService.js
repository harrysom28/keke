import Driver from '../models/Driver.js';
import { isScheduledRideInDispatchWindow } from '../utils/scheduledRide.js';

/**
 * Return a driver to the matching pool after a trip ends, is cancelled, or is flagged.
 * Keeps is_online true so the dashboard does not stay on "On a trip" until manual toggle.
 */
export async function restoreDriverAvailabilityAfterTrip(driverIdOrDoc) {
  const driver =
    driverIdOrDoc && typeof driverIdOrDoc.save === 'function'
      ? driverIdOrDoc
      : driverIdOrDoc
        ? await Driver.findById(driverIdOrDoc)
        : null;

  if (!driver) {
    return false;
  }

  driver.isAvailable = true;
  driver.isOnline = true;
  driver.lastActiveAt = new Date();
  if (!driver.onlineSessionStartedAt) {
    driver.onlineSessionStartedAt = new Date();
  }

  // Targeted update, not driver.save(): save() validates the whole profile, so a driver with e.g. no vehicle colour
  // on file would make every "end trip" fail here, after the ride is completed and before it is paid.
  await Driver.updateOne(
    { _id: driver._id },
    {
      $set: {
        isAvailable: true,
        isOnline: true,
        lastActiveAt: driver.lastActiveAt,
        onlineSessionStartedAt: driver.onlineSessionStartedAt,
      },
    }
  );
  return true;
}

/**
 * A driver lost a booking (cancelled by either side). Put them back in the pool only if that booking was keeping them
 * busy: one for later was not, and forcing them online would offer rides to a driver who is offline or on another trip.
 */
export async function releaseDriverFromBooking(driverId, { isScheduled, scheduledAt } = {}) {
  if (isScheduled && !isScheduledRideInDispatchWindow(scheduledAt)) return false;
  const Ride = (await import('../models/Ride.js')).default;
  if (await Ride.findActiveRideForDriver(driverId)) return false;
  return restoreDriverAvailabilityAfterTrip(driverId);
}

/**
 * Intentional offline only (logout, role switch). Do not call on login or app restart.
 * Skips if the driver has an active trip.
 */
export async function forceDriverOffline(userId) {
  if (!userId) return false;
  const driver = await Driver.findOne({ user: userId }).select('_id');
  if (!driver) return false;

  try {
    const Ride = (await import('../models/Ride.js')).default;
    const activeRide = await Ride.findActiveRideForDriver?.(driver._id);
    if (activeRide) return false;
  } catch {
    // If ride lookup fails, still prefer going offline on logout.
  }

  const result = await Driver.updateOne(
    { _id: driver._id },
    {
      $set: {
        isOnline: false,
        isAvailable: false,
        onlineSessionStartedAt: null,
      },
    }
  );
  return (result.modifiedCount || result.nModified || 0) > 0;
}

/** @deprecated use forceDriverOffline */
export const forceDriverOfflineOnLogin = forceDriverOffline;
