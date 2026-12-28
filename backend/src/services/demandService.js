import Driver from '../models/Driver.js';
import Ride from '../models/Ride.js';
import { getLocationMaxAgeMs, getSearchRadiusKm } from '../utils/driverSearchRadius.js';
import { realFixFreshnessClause } from '../utils/driverGpsFix.js';
import { MATCHING_STATUSES } from '../utils/rideStatus.js';

const EARTH_RADIUS_KM = 6378.1;
/** Riders still searching after this long have usually given up; the stale sweep closes them. */
const WAITING_WINDOW_MS = 30 * 60 * 1000;
const HIGH_DEMAND_MIN_RIDERS = 3;

/**
 * Live demand around a driver: riders waiting for a driver against drivers free to take them,
 * within the first dispatch radius. Counts only, never who or where.
 * @returns {Promise<{level: 'unknown'|'none'|'some'|'high', riders_waiting: number, drivers_available: number, radius_km: number}>}
 */
export async function getNearbyDemand(driver) {
  const radiusKm = await getSearchRadiusKm({ phase: 'dispatch', attempts: 0 });
  const [lng, lat] = driver.currentLocation?.coordinates ?? [];
  if (!lng || !lat) return { level: 'unknown', riders_waiting: 0, drivers_available: 0, radius_km: radiusKm };

  const nearby = { $geoWithin: { $centerSphere: [[lng, lat], radiusKm / EARTH_RADIUS_KM] } };
  const vehicleType = driver.vehicleDetails?.vehicleType;
  const freshSince = new Date(Date.now() - (await getLocationMaxAgeMs()));

  const [waiting, available] = await Promise.all([
    Ride.countDocuments({
      status: { $in: MATCHING_STATUSES },
      driver: null,
      createdAt: { $gt: new Date(Date.now() - WAITING_WINDOW_MS) },
      pickupLocation: nearby,
      ...(vehicleType && { vehicleType }),
      // A card ride is not offered to anyone until it is paid.
      $nor: [{ paymentMethod: 'card', paymentStatus: 'pending' }],
    }),
    Driver.countDocuments({
      isOnline: true,
      isAvailable: true,
      documentsVerified: true,
      verificationStatus: 'approved',
      currentLocation: nearby,
      ...(vehicleType && { 'vehicleDetails.vehicleType': vehicleType }),
      ...realFixFreshnessClause(freshSince),
    }),
  ]);

  const high = waiting >= HIGH_DEMAND_MIN_RIDERS && waiting > available;
  return {
    level: waiting === 0 ? 'none' : high ? 'high' : 'some',
    riders_waiting: waiting,
    drivers_available: available,
    radius_km: radiusKm,
  };
}
