import Ride from '../models/Ride.js';
import Driver from '../models/Driver.js';
import RideOffer from '../models/RideOffer.js';
import UserWalletTransaction from '../models/UserWalletTransaction.js';
import VehicleType from '../models/VehicleType.js';
import { getAdminSettings } from '../utils/adminSettingsCache.js';
import User from '../models/User.js';
import { calculateDistance, calculateDuration, calculateFare } from '../utils/geolocation.js';
import { resolveVehicleFarePricing } from '../utils/pricingResolver.js';
import { NotFoundError, ValidationError, ConflictError } from '../utils/errors.js';
import { asyncHandler } from '../utils/errors.js';
import logger from '../utils/logger.js';
import rideMatchingService, { getVehicleTypeId } from '../services/rideMatchingService.js';
import surgePricingService from '../services/surgePricingService.js';
import {
  dispatchRide,
  notifyNoDriverFound,
  cancelUnacceptedRide,
} from '../services/driverNotificationService.js';
import { mapRideStatusForClientApi, getLifecycleStatus, logRideLifecycle } from '../utils/rideStatus.js';
import { getSocketService } from '../services/socketService.js';
import { safeTrigger } from '../services/pusherService.js';
import { calculateFareBreakdown as calculateFareBreakdownFromSettings, getSettings } from '../services/settingsService.js';
import { finalizeDriverCompletion, emitTripEvent, formatDistanceForCopy } from '../services/rideCompletionService.js';
import { proximityFieldsForCompletion, DROPOFF_FLAG_FAR, DROPOFF_FLAG_DISPUTED } from '../utils/dropoffProximity.js';
import {
  validateRiderBalance,
  holdRideFunds,
  chargeServiceFee,
  settleRide,
  processCancellation,
  splitCancellationPenalty,
  resolveRiderCancellationScenario,
  measureCancellationDistance,
  debitRiderCancellationFee,
  creditDriverCancellationShare,
  EscrowWalletError,
} from '../services/escrowWalletService.js';
import { assertPaymentMethodEnabled } from '../services/paymentMethodsService.js';
import { amountDueOf, driverCostOf, riderTotalOf } from '../utils/riderTotal.js';
import { resolvePromoCodeForRide, riderFareAfterDiscount } from '../services/promoCodeService.js';
import SupportTicket from '../models/SupportTicket.js';
import { logRideAudit } from '../services/rideAuditLogService.js';
import {
  getSearchRadiusKm,
  resolveDispatchSearchRadiusKm,
} from '../utils/driverSearchRadius.js';

const normalizeRideCurrency = (currency) => {
  const normalized = String(currency || 'NGN').toUpperCase();
  return normalized === 'USD' ? 'NGN' : normalized;
};

/**
 * Request ride - matches mobile app endpoint /api/booking/request-ride
 */
export async function createRequestedRide(req, res) {
  const {
    pickupLocation,
    dropoffLocation,
    vehicleTypeId,
    paymentMethod,
    promoCode,
    scheduledAt,
    driverId: preferredDriverIdRaw,
    driver_id: preferredDriverIdSnake,
  } = req.body;
  const riderId = req.user._id;
  const preferredDriverIdRawResolved = preferredDriverIdRaw ?? preferredDriverIdSnake;
  const preferredDriverId =
    typeof preferredDriverIdRawResolved === 'string' && preferredDriverIdRawResolved.trim()
      ? preferredDriverIdRawResolved.trim()
      : null;

  // Log received location data for debugging
  logger.info('📍 Ride request received:', {
    pickupLocation: {
      lat: pickupLocation?.lat,
      lng: pickupLocation?.lng,
      name: pickupLocation?.name,
      address: pickupLocation?.address,
      type: typeof pickupLocation?.lat,
    },
    dropoffLocation: {
      lat: dropoffLocation?.lat,
      lng: dropoffLocation?.lng,
      name: dropoffLocation?.name,
      address: dropoffLocation?.address,
      type: typeof dropoffLocation?.lat,
    },
    vehicleTypeId,
    preferredDriverId: preferredDriverId || null,
  });

  // Validate and normalize location data
  if (!pickupLocation || !pickupLocation.lat || !pickupLocation.lng) {
    logger.error('❌ Invalid pickup location:', pickupLocation);
    throw new ValidationError('Pickup location is required with valid latitude and longitude');
  }

  if (!dropoffLocation || !dropoffLocation.lat || !dropoffLocation.lng) {
    logger.error('❌ Invalid dropoff location:', dropoffLocation);
    throw new ValidationError('Dropoff location is required with valid latitude and longitude');
  }

  // Normalize coordinates to numbers
  const normalizedPickupLat = typeof pickupLocation.lat === 'string' ? parseFloat(pickupLocation.lat) : pickupLocation.lat;
  const normalizedPickupLng = typeof pickupLocation.lng === 'string' ? parseFloat(pickupLocation.lng) : pickupLocation.lng;
  const normalizedDropoffLat = typeof dropoffLocation.lat === 'string' ? parseFloat(dropoffLocation.lat) : dropoffLocation.lat;
  const normalizedDropoffLng = typeof dropoffLocation.lng === 'string' ? parseFloat(dropoffLocation.lng) : dropoffLocation.lng;

  // Validate coordinates are valid numbers
  if (isNaN(normalizedPickupLat) || isNaN(normalizedPickupLng) || isNaN(normalizedDropoffLat) || isNaN(normalizedDropoffLng)) {
    logger.error('❌ Invalid coordinate values:', {
      pickupLat: normalizedPickupLat,
      pickupLng: normalizedPickupLng,
      dropoffLat: normalizedDropoffLat,
      dropoffLng: normalizedDropoffLng,
    });
    throw new ValidationError('Invalid location coordinates. Please ensure latitude and longitude are valid numbers.');
  }

  // Validate coordinate ranges
  if (normalizedPickupLat < -90 || normalizedPickupLat > 90 || normalizedPickupLng < -180 || normalizedPickupLng > 180 ||
      normalizedDropoffLat < -90 || normalizedDropoffLat > 90 || normalizedDropoffLng < -180 || normalizedDropoffLng > 180) {
    logger.error('❌ Coordinates out of valid range:', {
      pickupLat: normalizedPickupLat,
      pickupLng: normalizedPickupLng,
      dropoffLat: normalizedDropoffLat,
      dropoffLng: normalizedDropoffLng,
    });
    throw new ValidationError('Location coordinates are out of valid range');
  }

  logger.info('✅ Validated locations:', {
    pickup: { lat: normalizedPickupLat, lng: normalizedPickupLng, name: pickupLocation.name, address: pickupLocation.address },
    dropoff: { lat: normalizedDropoffLat, lng: normalizedDropoffLng, name: dropoffLocation.name, address: dropoffLocation.address },
  });

  const [activeRide, vehicleType, settings] = await Promise.all([
    Ride.findActiveRideForRider(riderId),
    VehicleType.findById(vehicleTypeId),
    getAdminSettings(),
  ]);

  // Check if rider has active ride
  if (activeRide) {
    throw new ConflictError('You already have an active ride');
  }

  // Validate scheduled time is in the future
  if (scheduledAt) {
    const scheduledTime = new Date(scheduledAt);
    if (isNaN(scheduledTime.getTime()) || scheduledTime <= new Date()) {
      throw new ValidationError('Scheduled time must be a valid future date and time');
    }
  }

  // Validate vehicle type
  if (!vehicleType || !vehicleType.isActive) {
    throw new NotFoundError('Vehicle type');
  }

  // Calculate distance and duration using normalized coordinates
  const distanceKm = calculateDistance(
    normalizedPickupLat,
    normalizedPickupLng,
    normalizedDropoffLat,
    normalizedDropoffLng
  );
  
  logger.info('📏 Calculated distance:', { distanceKm, unit: 'km' });

  const durationMinutes = calculateDuration(distanceKm);

  const resolvedPricing = resolveVehicleFarePricing(vehicleType, settings?.pricing);
  const fareBreakdown = calculateFare(distanceKm, durationMinutes, resolvedPricing);

  const surgePricing = await surgePricingService.calculateSurgeMultiplier();

  // Apply surge pricing to fare
  const fareWithSurge = surgePricingService.applySurgePricing(
    fareBreakdown.totalFare,
    surgePricing.multiplier
  );

  const totalFare = fareWithSurge.finalFare;

  const { promocode, discountAmount } = await resolvePromoCodeForRide({
    code: promoCode,
    user: req.user,
    rideAmount: totalFare,
    vehicleTypeId,
  });
  const riderChargeTotal = riderFareAfterDiscount(totalFare, discountAmount);

  const normalizedPaymentMethod = await assertPaymentMethodEnabled(paymentMethod || 'cash');
  const isWalletPayment = normalizedPaymentMethod === 'wallet';
  const isCardPayment = normalizedPaymentMethod === 'card';
  let escrowBreakdown = null;
  if (isWalletPayment) {
    try {
      const validated = await validateRiderBalance(riderId, totalFare, riderChargeTotal);
      escrowBreakdown = validated.breakdown;
    } catch (err) {
      if (err.name === 'EscrowWalletError') throw err;
      throw new ValidationError(err.message || 'Wallet validation failed');
    }
  } else if (isCardPayment) {
    // Driver/platform split stays on the full fare. Paystack charges riderChargeTotal + service charge later.
    escrowBreakdown = await calculateFareBreakdownFromSettings(totalFare);
  }

  // Every ride carries the service charge. Cash riders pay it to the driver, who owes it to the platform.
  const { riderServiceCharge } = escrowBreakdown ?? (await calculateFareBreakdownFromSettings(totalFare));

  // Create ride request with normalized coordinates
  const rideData = {
    rider: riderId,
    vehicleType: vehicleTypeId,
    pickupLocation: {
      type: 'Point',
      coordinates: [normalizedPickupLng, normalizedPickupLat], // GeoJSON format: [longitude, latitude]
      address: pickupLocation.address || pickupLocation.name || '',
      name: pickupLocation.name || pickupLocation.address || '',
    },
    dropoffLocation: {
      type: 'Point',
      coordinates: [normalizedDropoffLng, normalizedDropoffLat], // GeoJSON format: [longitude, latitude]
      address: dropoffLocation.address || dropoffLocation.name || '',
      name: dropoffLocation.name || dropoffLocation.address || '',
    },
    status: scheduledAt ? 'scheduled' : 'searching',
    isScheduled: !!scheduledAt,
    scheduledAt: scheduledAt ? new Date(scheduledAt) : null,
    fare: {
      baseFare: fareBreakdown.baseFare,
      distanceFare: fareBreakdown.distanceFare,
      timeFare: fareBreakdown.timeFare,
      surgeMultiplier: fareWithSurge.surgeMultiplier,
      totalFare,
      riderChargeTotal,
      riderServiceCharge,
      ...(escrowBreakdown && {
        platformRevenue: escrowBreakdown.platformFee,
        driverNetAmount: escrowBreakdown.driverEarning,
      }),
    },
    ...(isWalletPayment && { paymentStatus: 'held' }),
    // Card stays pending until Paystack verify; do not dispatch until then.
    ...(isCardPayment && { paymentStatus: 'pending' }),
    distance: {
      value: distanceKm,
      unit: 'km',
    },
    duration: {
      estimated: durationMinutes,
      unit: 'minutes',
    },
    paymentMethod: normalizedPaymentMethod,
    promoCode: promocode?._id || null,
    discountAmount,
    ...(preferredDriverId && { preferredDriver: preferredDriverId }),
    statusHistory: [{
      status: scheduledAt ? 'scheduled' : 'searching',
      timestamp: new Date(),
      note: scheduledAt ? 'Ride scheduled' : 'Ride searching for driver',
    }],
  };

  // For card + preferred driver: validate availability before creating (user will pay next).
  if (isCardPayment && preferredDriverId) {
    const preferred = await Driver.findById(preferredDriverId)
      .populate('user', 'role')
      .populate('vehicleDetails.vehicleType');
    if (!preferred || String(preferred.user?.role || '') !== 'driver') {
      throw new ValidationError('Selected driver was not found. Please choose another driver.');
    }
    if (!preferred.isOnline || !preferred.isAvailable) {
      throw new ValidationError(
        'The driver you selected is not available right now. Please choose another driver.'
      );
    }
  }

  const ride = await Ride.create(rideData);
  logRideLifecycle(logger, ride, { event: 'ride_created' });
  if (isWalletPayment) {
    try {
      await holdRideFunds(riderId, ride._id, riderChargeTotal);
    } catch (err) {
      await Ride.deleteOne({ _id: ride._id });
      if (err.name === 'EscrowWalletError') throw err;
      throw new ValidationError(err.message || 'Failed to hold fare');
    }
  }
  if (promocode) {
    const applied = await promocode.applyCode(req.user, ride, discountAmount);
    if (!applied) {
      if (isWalletPayment) {
        try {
          await processCancellation(ride._id, riderId, null, riderChargeTotal, 'beforeAccept');
        } catch (cancelErr) {
          logger.error(
            `requestRide: escrow release failed after promo apply miss for ride ${ride._id}: ${cancelErr.message}`
          );
        }
      }
      await Ride.deleteOne({ _id: ride._id });
      throw new ValidationError('Could not apply this promo code');
    }
  }
  await ride.populate('rider', 'name phone profileImage rating');
  await ride.populate('vehicleType', 'name displayName image');

  // Card: create the ride but do NOT match/dispatch until Paystack verifies.
  // Wallet/cash: existing immediate dispatch path (unchanged).
  let matchedDrivers = [];
  let usedPreferredDriver = false;

  const abortRideAfterHold = async (message, statusCode = 400) => {
    try {
      if (isWalletPayment) {
        await processCancellation(ride._id, riderId, null, riderChargeTotal, 'beforeAccept');
      }
    } catch (cancelErr) {
      logger.error(
        `requestRide: escrow release failed after preferred-driver abort for ride ${ride._id}: ${cancelErr.message}`
      );
    }
    await Ride.deleteOne({ _id: ride._id });
    throw new ValidationError(message);
  };

  if (!isCardPayment) {
    // Round 1: if the rider hand-picked a driver, send the offer to that driver
    // ALONE (Bolt/Uber-style sequential offer). If they let it expire/decline,
    // `dispatchRide` already retries with a fresh batch (excluding everyone in
    // `notifiedDriverIds`), so the trip rolls forward to the next available
    // driver automatically.
    if (preferredDriverId) {
      try {
        const preferred = await Driver.findById(preferredDriverId)
          .populate('user', 'name deviceToken fcm_token role')
          .populate('vehicleDetails.vehicleType');

        if (!preferred) {
          await abortRideAfterHold('Selected driver was not found. Please choose another driver.');
        }

        const rideVehicleTypeId = getVehicleTypeId(ride.vehicleType);
        const preferredVehicleTypeId = getVehicleTypeId(preferred.vehicleDetails?.vehicleType);
        const sameVehicle =
          !rideVehicleTypeId ||
          !preferredVehicleTypeId ||
          preferredVehicleTypeId === rideVehicleTypeId;

        if (!sameVehicle) {
          await abortRideAfterHold(
            'Selected driver cannot fulfill this vehicle type. Please choose another driver.'
          );
        }

        if (String(preferred.user?.role || '') !== 'driver') {
          await abortRideAfterHold('Selected driver is not available. Please choose another driver.');
        }

        if (!preferred.isOnline || !preferred.isAvailable) {
          await abortRideAfterHold(
            'The driver you selected is not available right now. Please choose another driver.'
          );
        }

        matchedDrivers = [{ driver: preferred, score: 100, distance: 0 }];
        usedPreferredDriver = true;
        logger.info(
          `requestRide: exclusive offer to preferred driver ${preferredDriverId} for ride ${ride._id}`
        );
      } catch (err) {
        if (err instanceof ValidationError) throw err;
        logger.warn(
          `requestRide: failed to resolve preferred driver ${preferredDriverId} for ride ${ride._id}: ${err.message}`
        );
        await abortRideAfterHold('Could not request the selected driver. Please try again.');
      }
    } else {
      matchedDrivers = await rideMatchingService.findAndMatchDrivers(
        ride,
        await getSearchRadiusKm({ phase: 'dispatch', attempts: 0 }),
        5
      );
    }

    logger.info(
      `Ride ${ride._id} dispatching to ${matchedDrivers.length} driver(s) ` +
        `(preferred=${usedPreferredDriver})`
    );

    if (!ride.isScheduled && (ride.status === 'searching' || ride.status === 'requested')) {
      if (matchedDrivers.length > 0) {
        setImmediate(() => {
          (async () => {
            try {
              await dispatchRide(ride, matchedDrivers, usedPreferredDriver ? { maxOffers: 1 } : {});
            } catch (err) {
              logger.error(`dispatchRide error for ride ${ride._id}: ${err.message}`);
            }
          })();
        });
      } else {
        logger.warn(`No matched drivers for ride ${ride._id}`);
        setImmediate(() => {
          notifyNoDriverFound(ride).catch((err) =>
            logger.error(`notifyNoDriverFound failed: ${err.message}`)
          );
        });
      }
    }
  } else {
    logger.info(
      `Ride ${ride._id} created with card payment pending — dispatch deferred until Paystack verify`
    );
  }

  res.status(201).json({
    status: 'success',
    message: isCardPayment
      ? 'Ride created. Complete card payment to find a driver.'
      : 'Ride requested successfully',
    data: {
      ride: await formatRideResponse(ride),
      payment_required: isCardPayment,
      surge_pricing: {
        multiplier: surgePricing.multiplier,
        is_surged: surgePricing.isSurged,
        reason: surgePricing.reason,
      },
      drivers_notified: matchedDrivers.length,
    },
  });
}

export const requestRide = asyncHandler(createRequestedRide);

/**
 * Get fare estimate - matches mobile app endpoint /api/booking/destination-details
 */
export const getFareEstimate = asyncHandler(async (req, res) => {
  const { pickupLocation, dropoffLocation, vehicleTypeId } = req.query;

  if (!pickupLocation || !dropoffLocation || !vehicleTypeId) {
    throw new ValidationError('Pickup location, dropoff location, and vehicle type are required');
  }

  const pickup = JSON.parse(pickupLocation);
  const dropoff = JSON.parse(dropoffLocation);

  // Calculate distance and duration
  const distanceKm = calculateDistance(
    pickup.lat,
    pickup.lng,
    dropoff.lat,
    dropoff.lng
  );

  const durationMinutes = calculateDuration(distanceKm);

  const [vehicleType, settings] = await Promise.all([
    VehicleType.findById(vehicleTypeId),
    getAdminSettings(),
  ]);

  if (!vehicleType || !vehicleType.isActive) {
    throw new NotFoundError('Vehicle type');
  }

  const resolvedPricing = resolveVehicleFarePricing(vehicleType, settings?.pricing);
  const fareBreakdown = calculateFare(distanceKm, durationMinutes, resolvedPricing);

  const surgePricing = await surgePricingService.calculateSurgeMultiplier();

  const fareWithSurge = surgePricingService.applySurgePricing(
    fareBreakdown.totalFare,
    surgePricing.multiplier
  );

  const fareAmount = Math.round(Number(fareWithSurge.finalFare || 0));
  const riderBreakdown = await calculateFareBreakdownFromSettings(fareAmount);

  res.json({
    status: 'success',
    data: {
      distance: {
        value: distanceKm,
        unit: 'km',
        text: `${distanceKm.toFixed(2)} km`,
      },
      duration: {
        value: durationMinutes,
        unit: 'minutes',
        text: `${durationMinutes} min`,
      },
      fare: {
        baseFare: fareBreakdown.baseFare,
        distanceFare: fareBreakdown.distanceFare,
        timeFare: fareBreakdown.timeFare,
        minimumFare: fareBreakdown.minimumFare,
        preSurgeFare: fareBreakdown.totalFare,
        totalFare: fareAmount,
        surgeMultiplier: surgePricing.multiplier,
        isSurged: surgePricing.isSurged,
        surgeReason: surgePricing.reason,
        currency: fareBreakdown.currency || 'NGN',
        riderServiceCharge: riderBreakdown.riderServiceCharge,
        riderTotal: riderBreakdown.riderTotal,
      },
      cost: String(fareAmount),
    },
  });
});

/**
 * Fare estimate preview (Keke default) - GET /api/rides/fare-estimate
 * Query: originLat, originLng, destLat, destLng
 * Response shape matches mobile booking sheet preview requirements.
 */
export const getFareEstimatePreview = asyncHandler(async (req, res) => {
  const { originLat, originLng, destLat, destLng } = req.query;

  const oLat = parseFloat(originLat);
  const oLng = parseFloat(originLng);
  const dLat = parseFloat(destLat);
  const dLng = parseFloat(destLng);

  if ([oLat, oLng, dLat, dLng].some((n) => Number.isNaN(n))) {
    throw new ValidationError('originLat, originLng, destLat, destLng must be valid numbers');
  }

  // Not lean(): booking works the fare out from a full document, and the preview must match it.
  let vehicleType = await VehicleType.findOne({
    isActive: true,
    $or: [
      { name: { $regex: /keke/i } },
      { displayName: { $regex: /keke/i } },
    ],
  });

  if (!vehicleType?._id) {
    vehicleType = await VehicleType.findOne({ isActive: true }).sort({ order: 1 });
  }

  if (!vehicleType?._id) {
    throw new ValidationError('No active vehicle type is configured');
  }

  const distanceKm = calculateDistance(oLat, oLng, dLat, dLng);
  const estimatedMins = calculateDuration(distanceKm);

  const settings = await getAdminSettings();
  const resolvedPricing = resolveVehicleFarePricing(vehicleType, settings?.pricing);
  const fareBreakdown = calculateFare(distanceKm, estimatedMins, resolvedPricing);
  const surgePricing = await surgePricingService.calculateSurgeMultiplier();
  const fareWithSurge = surgePricingService.applySurgePricing(
    fareBreakdown.totalFare,
    surgePricing.multiplier
  );

  const fareAmount = Math.round(Number(fareWithSurge.finalFare || 0));
  const breakdown = await calculateFareBreakdownFromSettings(fareAmount);

  const formatNgn = (n) => `₦${Number(n || 0).toLocaleString()}`;

  res.json({
    status: 'success',
    data: {
      fareAmount: breakdown.fareAmount,
      riderServiceCharge: breakdown.riderServiceCharge,
      riderTotal: breakdown.riderTotal,
      distanceKm: Number(distanceKm.toFixed(1)),
      estimatedMins,
      display: {
        'Ride fare': formatNgn(breakdown.fareAmount),
        'Service charge': formatNgn(breakdown.riderServiceCharge),
        Total: formatNgn(breakdown.riderTotal),
      },
    },
  });
});

/**
 * Get active ride for rider - matches /api/booking/active-ride
 */
export const getActiveRide = asyncHandler(async (req, res) => {
  // findActiveRideForRider already includes populate, so we don't need to call it again
  const ride = await Ride.findActiveRideForRider(req.user._id);

  if (!ride) {
    return res.json({
      status: 'success',
      data: {
        ride: null,
      },
    });
  }

  res.json({
    status: 'success',
    data: {
      ride: await formatRideResponse(ride),
    },
  });
});

/**
 * Get active ride for driver - matches /api/booking/driver/active-ride
 */
export const getDriverActiveRide = asyncHandler(async (req, res) => {
  // Get driver
  const driver = await Driver.findOne({ user: req.user._id });
  if (!driver) {
    // Return empty data instead of error if driver profile doesn't exist
    return res.json({
      status: 'success',
      data: {},
    });
  }

  let ride = await Ride.findActiveRideForDriver(driver._id);
  if (!ride) {
    const { resumeTimedOutTrip } = await import('../services/staleTripService.js');
    if (await resumeTimedOutTrip(driver._id)) ride = await Ride.findActiveRideForDriver(driver._id);
  }

  if (!ride) {
    return res.json({
      status: 'success',
      data: {},
    });
  }

  res.json({
    status: 'success',
    data: {
      ride: formatDriverRideResponse(ride),
    },
  });
});

/**
 * Find nearby drivers - matches /api/booking/find-driver
 */
export const findNearbyDrivers = asyncHandler(async (req, res) => {
  const { loc_lat, loc_long, vehicleTypeId } = req.query;

  if (!loc_lat || !loc_long) {
    throw new ValidationError('Location latitude and longitude are required');
  }

  const latitude = parseFloat(loc_lat);
  const longitude = parseFloat(loc_long);

  if (isNaN(latitude) || isNaN(longitude)) {
    throw new ValidationError('Invalid location coordinates');
  }

  // Find nearby available drivers (admin-configurable preview radius).
  // When the rider selected a vehicle type, filter inside the geo query so
  // the .limit(20) returns 20 of that type rather than 20 of any type.
  const nearbyDrivers = await Driver.findNearbyAvailable(
    latitude,
    longitude,
    await getSearchRadiusKm({ phase: 'preview' }),
    vehicleTypeId || null
  );

  logger.info(`Found ${nearbyDrivers.length} nearby available drivers at (${latitude}, ${longitude})`);

  if (process.env.DEBUG_DRIVER_STATS === 'true') {
    // Debug: Check total drivers in database with different criteria
    const totalDrivers = await Driver.countDocuments({});
    const onlineDrivers = await Driver.countDocuments({ isOnline: true });
    const availableDrivers = await Driver.countDocuments({ isOnline: true, isAvailable: true });
    const verifiedDrivers = await Driver.countDocuments({
      isOnline: true,
      isAvailable: true,
      documentsVerified: true,
    });
    const approvedDrivers = await Driver.countDocuments({
      isOnline: true,
      isAvailable: true,
      documentsVerified: true,
      verificationStatus: 'approved',
    });
    const withLocation = await Driver.countDocuments({
      isOnline: true,
      isAvailable: true,
      documentsVerified: true,
      verificationStatus: 'approved',
      currentLocation: { $exists: true, $ne: null },
    });

    logger.info(
      `Driver statistics: Total=${totalDrivers}, Online=${onlineDrivers}, Available=${availableDrivers}, Verified=${verifiedDrivers}, Approved=${approvedDrivers}, WithLocation=${withLocation}`
    );
  }

  // Filter by vehicle type if provided
  let matchingDrivers = nearbyDrivers;
  if (vehicleTypeId) {
    const beforeFilter = matchingDrivers.length;
    matchingDrivers = nearbyDrivers.filter(
      (driver) => driver.vehicleDetails?.vehicleType?._id?.toString() === vehicleTypeId.toString() ||
                  driver.vehicleDetails?.vehicleType?.toString() === vehicleTypeId.toString()
    );
    logger.info(`Filtered by vehicle type ${vehicleTypeId}: ${beforeFilter} -> ${matchingDrivers.length} drivers`);
  }

  // Format drivers for response
  const formattedDrivers = matchingDrivers.map((driver) => {
    const [lng, lat] = driver.currentLocation.coordinates;
    const distance = calculateDistance(latitude, longitude, lat, lng);

    return {
      driver_id: driver._id.toString(),
      user_id: driver.user?._id?.toString(),
      name: driver.user?.name || 'Driver',
      phone: driver.user?.phone || '',
      profile_image: driver.user?.profileImage || '',
      rating: driver.rating?.average || 0,
      vehicle_type: driver.vehicleDetails?.vehicleType?._id?.toString() || null,
      vehicle_type_name: driver.vehicleDetails?.vehicleType?.name || driver.vehicleDetails?.name || '',
      vehicle_image: driver.vehicleDetails?.vehicleImage || '',
      vehicle_number: driver.vehicleDetails?.plateNumber || '',
      location: {
        lat: lat,
        long: lng,
        address: driver.currentLocation.address || '',
      },
      distance: parseFloat(distance.toFixed(2)),
      is_available: driver.isAvailable,
      is_online: driver.isOnline,
    };
  });

  // Sort by distance (closest first)
  formattedDrivers.sort((a, b) => a.distance - b.distance);

  res.json({
    status: 'success',
    data: {
      drivers: formattedDrivers,
      count: formattedDrivers.length,
    },
  });
});

/**
 * Cancel ride - matches /api/booking/cancel-ride
 */
export const cancelRide = asyncHandler(async (req, res) => {
  const { rideId, reason } = req.body;
  const userId = req.user._id;

  const ride = await Ride.findById(rideId)
    .populate('rider')
    .populate('driver');

  if (!ride) {
    throw new NotFoundError('Ride');
  }

  // Check if user has permission to cancel
  if (ride.rider._id.toString() !== userId.toString() && ride.driver?.user?.toString() !== userId.toString()) {
    throw new ValidationError('You do not have permission to cancel this ride');
  }

  // Check if ride can be cancelled
  if (['completed', 'cancelled'].includes(ride.status)) {
    throw new ValidationError('Ride cannot be cancelled');
  }

  // Determine who is cancelling
  const cancelledBy = ride.rider._id.toString() === userId.toString() ? 'rider' : 'driver';

  const riderId = ride.rider?._id ?? ride.rider;
  let driverUserId = ride.driver?.user?._id ?? ride.driver?.user ?? null;
  if (!driverUserId && ride.driver) {
    const driverDoc = await Driver.findById(ride.driver._id ?? ride.driver).select('user').lean();
    driverUserId = driverDoc?.user ?? null;
  }
  const fareAmount = ride.fare?.totalFare ?? 0;
  const hasWalletHold = await UserWalletTransaction.findOne({
    idempotencyKey: `hold:${ride._id}`,
    type: 'hold',
  })
    .select('_id')
    .lean();
  const paymentStatusLower = String(ride.paymentStatus || '').toLowerCase();
  // Wallet rides: release escrow when a hold exists even if paymentStatus was not persisted correctly.
  const isEscrow =
    String(ride.paymentMethod || '').toLowerCase() === 'wallet' &&
    (['held', 'charged'].includes(paymentStatusLower) || !!hasWalletHold);
  const isChargedCard =
    String(ride.paymentMethod || '').toLowerCase() === 'card' &&
    ['held', 'charged'].includes(paymentStatusLower);
  const previousRideStatus = ride.status;

  let cancellationFee = 0;
  let cancellationScenario = null;
  let driverCompensation = 0;
  let cancellationSplit = null;
  let escrowSettled = false;

  if (cancelledBy === 'driver') {
    cancellationScenario = 'driverCancel';
  } else {
    cancellationScenario = await resolveRiderCancellationScenario(ride);
  }

  const { getCancellationPolicy } = await import('../services/settingsService.js');
  const tripProgress = cancellationScenario === 'afterArrival' && cancelledBy === 'rider'
    ? await measureCancellationDistance(ride)
    : null;
  if (tripProgress && !tripProgress.stale) {
    ride.distanceCoveredAtCancel = Math.round(tripProgress.distanceCoveredKm * 1000) / 1000;
  }
  const policy = await getCancellationPolicy(cancellationScenario, tripProgress);
  cancellationFee = policy.riderPenalty ?? 0;
  if (cancellationScenario === 'afterAccept' && cancellationFee > 0) {
    const { driverShare, platformShare } = splitCancellationPenalty(cancellationFee);
    driverCompensation = driverShare;
    cancellationSplit = { driverCompensation: driverShare, platformRetention: platformShare };
  } else {
    driverCompensation = policy.driverPayout ?? 0;
  }

  if (isEscrow && (fareAmount > 0 || !!hasWalletHold)) {
    try {
      const escrowResult = await processCancellation(
        ride._id,
        riderId,
        driverUserId,
        fareAmount,
        cancellationScenario,
        { riderPenalty: cancellationFee }
      );
      escrowSettled = !escrowResult?.skipped;
      if (escrowResult?.skipped && cancellationFee > 0) {
        // Hold missing — fall through to non-escrow collection below.
        logger.warn(
          `Escrow cancel skipped for ride ${rideId}; attempting non-escrow fee settlement`
        );
      } else if (escrowResult?.skipped) {
        cancellationFee = 0;
        driverCompensation = 0;
        cancellationSplit = null;
      }
    } catch (err) {
      logger.error(`Escrow cancellation failed for ride ${rideId}: ${err.message}`);
      throw new ValidationError(err.message || 'Cancellation failed');
    }
  }

  // Cash / card / wallet-without-hold: collect fee + credit driver when escrow did not settle.
  if (!escrowSettled && cancelledBy === 'rider' && cancellationFee > 0) {
    const method = String(ride.paymentMethod || '').toLowerCase();
    if (method === 'card' && isChargedCard) {
      // Fee is retained on the Paystack refund below; still credit the driver share.
      try {
        await creditDriverCancellationShare(driverUserId, ride._id, driverCompensation);
      } catch (err) {
        logger.error(`Card cancel driver credit failed for ride ${rideId}: ${err.message}`);
      }
    } else {
      // Cash (or unpaid): debit rider available wallet when possible.
      try {
        const debit = await debitRiderCancellationFee(riderId, ride._id, cancellationFee);
        if (!debit.success) {
          logger.warn(
            `Could not collect cancel fee ₦${cancellationFee} for ride ${rideId}: ${debit.reason}`
          );
          cancellationFee = 0;
          driverCompensation = 0;
          cancellationSplit = null;
        } else if (driverCompensation > 0) {
          await creditDriverCancellationShare(driverUserId, ride._id, driverCompensation);
        }
      } catch (err) {
        logger.error(`Non-escrow cancel settlement failed for ride ${rideId}: ${err.message}`);
        cancellationFee = 0;
        driverCompensation = 0;
        cancellationSplit = null;
      }
    }
  } else if (
    !escrowSettled &&
    cancelledBy === 'rider' &&
    cancellationFee === 0 &&
    driverCompensation > 0 &&
    (cancellationScenario === 'afterArrival')
  ) {
    // afterArrival: rider fee 0, platform-funded driver payout
    try {
      await creditDriverCancellationShare(driverUserId, ride._id, driverCompensation);
    } catch (err) {
      logger.error(`afterArrival driver credit failed for ride ${rideId}: ${err.message}`);
    }
  }

  // Prepaid card (Paystack): refund before marking cancelled (retain cancel fee when applicable).
  if (isChargedCard) {
    try {
      const { refundChargedCardRideIfNeeded } = await import('./paymentController.js');
      await refundChargedCardRideIfNeeded(ride, {
        retainFeeNaira: cancelledBy === 'rider' ? cancellationFee : 0,
      });
    } catch (refundErr) {
      logger.error(
        `Card refund failed for cancelled ride ${rideId}: ${refundErr.message}`
      );
    }
  }

  // Cancel ride
  await ride.cancelRide(cancelledBy, reason, cancellationFee, cancellationScenario, cancellationSplit);

  // Cancel any automation timers for this ride
  if (global.automationTimers && global.automationTimers.has(rideId)) {
    const timers = global.automationTimers.get(rideId);
    timers.forEach(timer => clearTimeout(timer));
    global.automationTimers.delete(rideId);
    logger.info(`🧹 Cancelled automation timers for cancelled ride ${rideId}`);
  }

  // Return driver to the matching pool when a matched trip is cancelled (rider or driver).
  // Rider cancel previously left is_available=false so the app stayed on "On a trip" until manual toggle.
  if (
    ride.driver &&
    ['accepted', 'driver_en_route', 'arrived', 'in-progress', 'searching', 'requested'].includes(
      previousRideStatus
    )
  ) {
    try {
      const driverId = ride.driver._id ?? ride.driver;
      const { restoreDriverAvailabilityAfterTrip } = await import('../services/driverAvailabilityService.js');
      const restored = await restoreDriverAvailabilityAfterTrip(driverId);
      if (restored) {
        logger.info(
          `Driver ${driverId} availability restored after ${cancelledBy} cancelled ride ${rideId}`
        );
      }
    } catch (availErr) {
      logger.error(`Failed to restore driver availability after cancel: ${availErr.message}`);
    }
  }

  // Send notifications via Socket.io
  const socketService = getSocketService();
  if (socketService) {
    await socketService.emitRideCancelled(ride, cancelledBy, reason);
  }

  // During matching, expire pending offers and tell those drivers to dismiss accept/decline UI.
  // Assigned-driver cancel is already covered by emitRideCancelled; this covers pre-accept offers.
  try {
    const pendingOffers = await RideOffer.find({
      ride_id: ride._id,
      status: 'pending',
    })
      .select('driver_id')
      .lean();

    if (pendingOffers.length > 0) {
      await RideOffer.updateMany(
        { ride_id: ride._id, status: 'pending' },
        { $set: { status: 'expired', expired_at: new Date() } }
      );

      const revokePayload = {
        ride_id: ride._id.toString(),
        rideId: ride._id.toString(),
        status: 'cancelled',
        cancelled_by: cancelledBy,
        reason: reason || null,
        subType: cancelledBy === 'driver' ? 'driver_cancelled' : 'passenger_cancelled',
        event_key:
          cancelledBy === 'driver' ? 'ride_cancelled_by_driver' : 'ride_cancelled_by_rider',
        timestamp: new Date().toISOString(),
      };

      const { restoreDriverAvailabilityAfterTrip } = await import(
        '../services/driverAvailabilityService.js'
      );

      for (const offer of pendingOffers) {
        const driverId = offer.driver_id?.toString?.() || String(offer.driver_id || '');
        if (!driverId) continue;
        try {
          void safeTrigger(
            `private-driver-${driverId}`,
            'ride_cancelled',
            revokePayload
          );
          socketService?.io?.to(`driver:${driverId}`).emit('ride-cancelled', revokePayload);
        } catch (notifyErr) {
          logger.warn(
            `Failed to notify driver ${driverId} of cancelled offer for ride ${rideId}: ${notifyErr.message}`
          );
        }
        // Defensive: offered drivers should already be available, but never leave them stuck.
        try {
          const active = await Ride.findActiveRideForDriver(driverId);
          if (!active) await restoreDriverAvailabilityAfterTrip(driverId);
        } catch (availErr) {
          logger.warn(
            `Failed to restore offered driver ${driverId} after cancel of ride ${rideId}: ${availErr.message}`
          );
        }
      }
      logger.info(
        `Expired ${pendingOffers.length} pending offer(s) and notified drivers for cancelled ride ${rideId}`
      );
    }
  } catch (offerErr) {
    logger.error(
      `Failed to expire/notify pending offers for cancelled ride ${rideId}: ${offerErr.message}`
    );
  }

  try {
    const { sendToUser } = await import('../services/notificationService.js');
    if (cancelledBy === 'driver') {
      await sendToUser(riderId, 'rider', {
        event_key: 'ride_cancelled_by_driver',
        title: 'Driver cancelled',
        message: 'Your driver cancelled the ride. We are finding you a new driver.',
        priority: 'high',
        ride_id: ride._id.toString(),
        screen: 'home',
        action_type: 'navigate',
        action_payload: { screen: 'home', rideId: ride._id.toString() },
        data: { subType: 'driver_cancelled', rideId: ride._id.toString() },
      });
    }

    if (
      cancelledBy === 'rider' &&
      driverUserId &&
      ['accepted', 'driver_en_route', 'arrived', 'in-progress'].includes(previousRideStatus)
    ) {
      await sendToUser(driverUserId, 'driver', {
        title: 'Rider cancelled',
        message: `${ride.rider?.name || 'The rider'} cancelled the ride. You will receive your ₦${Math.round(Number(driverCompensation || 0)).toLocaleString()} compensation.`,
        type: 'alert',
        priority: 'normal',
        screen: 'home',
        ride_id: ride._id,
        event_key: 'ride_cancelled_by_rider',
        data: { subType: 'passenger_cancelled', rideId: ride._id.toString() },
      });
    }
  } catch (err) {
    logger.error(`Ride cancellation notification failed for ride ${rideId}: ${err.message}`);
  }

  // Process refunds if applicable (only for rider cancellations with fees)
  if (cancelledBy === 'rider' && ride.paymentStatus === 'completed') {
    try {
      const { processRideRefund } = await import('../services/refundService.js');
      await processRideRefund(ride, cancellationFee);
      logger.info(`Refund processed for cancelled ride ${rideId} (fee: ${cancellationFee})`);
    } catch (error) {
      logger.error(`Refund processing failed for ride ${rideId}: ${error.message}`);
      // Don't fail cancellation if refund processing fails
    }
  }

  res.json({
    status: 'success',
    message: 'Ride cancelled successfully',
    data: {
      ride: await formatRideResponse(ride),
    },
  });
});

/**
 * GET /api/booking/cancel-ride/preview?rideId= — rider-only fee estimate before cancelling.
 */
export const cancelRidePreview = asyncHandler(async (req, res) => {
  const { rideId } = req.query;
  const userId = req.user._id;

  const ride = await Ride.findById(rideId).populate('rider').populate('driver');

  if (!ride) {
    throw new NotFoundError('Ride');
  }

  if (ride.rider._id.toString() !== userId.toString()) {
    throw new ValidationError('You do not have permission to preview this cancellation');
  }

  if (['completed', 'cancelled'].includes(ride.status)) {
    return res.json({
      status: 'success',
      data: {
        fee_applies: false,
        fee_amount: 0,
        fee_reason: null,
      },
    });
  }

  const fareAmount = ride.fare?.totalFare ?? 0;
  const hasWalletHold = await UserWalletTransaction.findOne({
    idempotencyKey: `hold:${ride._id}`,
    type: 'hold',
  })
    .select('_id')
    .lean();

  const paymentStatusLowerPreview = String(ride.paymentStatus || '').toLowerCase();
  const isEscrow =
    String(ride.paymentMethod || '').toLowerCase() === 'wallet' &&
    (['held', 'charged'].includes(paymentStatusLowerPreview) || !!hasWalletHold);

  let feeAmount = 0;
  let feeReason = null;

  // Same policy for wallet / card / cash so preview matches what cancel collects.
  let cancellationScenario;
  if (['requested', 'searching', 'scheduled'].includes(ride.status)) {
    cancellationScenario = 'beforeAccept';
  } else if (ride.status === 'accepted' || ride.status === 'driver_en_route') {
    const { resolveRiderCancellationScenario } = await import('../services/escrowWalletService.js');
    cancellationScenario = await resolveRiderCancellationScenario(ride);
  } else {
    cancellationScenario = 'afterArrival';
  }
  const { getCancellationPolicy } = await import('../services/settingsService.js');
  const { measureCancellationDistance } = await import('../services/escrowWalletService.js');
  const tripProgress = cancellationScenario === 'afterArrival'
    ? await measureCancellationDistance(ride)
    : null;
  const policy = await getCancellationPolicy(cancellationScenario, tripProgress);
  feeAmount = policy.riderPenalty ?? 0;
  if (feeAmount > 0) {
    if (cancellationScenario === 'afterAccept') {
      feeReason = 'Driver has already accepted and is on the way';
    } else if (policy.distanceBased) {
      feeReason = 'A large part of this trip was already driven';
    } else if (cancellationScenario === 'afterArrival') {
      feeReason = 'Driver has arrived at your pickup location';
    }
  }

  // Cash without wallet balance: preview honesty — fee may not be collectable.
  if (
    feeAmount > 0 &&
    String(ride.paymentMethod || '').toLowerCase() === 'cash' &&
    !isEscrow
  ) {
    try {
      const UserWallet = (await import('../models/UserWallet.js')).default;
      const w = await UserWallet.findOne({ userId: ride.rider._id, userType: 'rider' })
        .select('availableBalance')
        .lean();
      const available = Number(w?.availableBalance) || 0;
      if (available < feeAmount) {
        feeReason =
          available <= 0
            ? 'A cancellation fee applies after accept, but it can only be collected if you have wallet balance'
            : `Cancellation fee ₦${feeAmount.toLocaleString()} applies if your wallet has enough balance (available ₦${available.toLocaleString()})`;
      }
    } catch {
      // keep feeAmount as policy amount
    }
  }

  const feeSplit =
    feeAmount > 0
      ? splitCancellationPenalty(feeAmount)
      : { driverShare: 0, platformShare: 0, totalPenalty: 0 };

  res.json({
    status: 'success',
    data: {
      fee_applies: feeAmount > 0,
      fee_amount: feeAmount,
      fee_reason: feeReason,
      fee_driver_share: feeSplit.driverShare,
      fee_platform_share: feeSplit.platformShare,
    },
  });
});

/**
 * Get ride history - matches /api/booking/history
 * Returns rides for the current user as rider or driver based on role.
 */
export const getRideHistory = asyncHandler(async (req, res) => {
  const { page = 1, limit = 20, status } = req.query;
  const userId = req.user._id;
  const role = req.user.role;
  const skip = (page - 1) * limit;

  let filter = {};
  if (role === 'driver') {
    const driver = await Driver.findOne({ user: userId });
    if (!driver) {
      return res.json({
        status: 'success',
        data: { rides: [], pagination: { page: parseInt(page), limit: parseInt(limit), total: 0, pages: 0 } },
      });
    }
    filter.driver = driver._id;
  } else {
    filter.rider = userId;
  }

  if (status) {
    filter.status = status;
  }

  const rides = await Ride.find(filter)
    .populate({
      path: 'driver',
      select: 'user vehicleDetails currentLocation',
      populate: { path: 'user', select: 'name phone profileImage rating' },
    })
    .populate('rider', 'name phone profileImage rating')
    .populate('vehicleType')
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(parseInt(limit));

  const total = await Ride.countDocuments(filter);

  res.json({
    status: 'success',
    data: {
      rides: await Promise.all(rides.map((ride) => formatRideResponse(ride))),
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / limit),
      },
    },
  });
});

/**
 * Get ride details (user-facing) - GET /api/booking/rides/:rideId
 * Returns ride info and fare breakdown by user type (rider vs driver).
 */
export const getRideDetails = asyncHandler(async (req, res) => {
  const { rideId } = req.params;
  const userId = req.user._id;
  const userRole = req.user.role;

  const ride = await Ride.findById(rideId)
    .populate('rider', 'name phone profileImage email')
    .populate({
      path: 'driver',
      populate: { path: 'user', select: 'name phone profileImage' },
    })
    .populate('vehicleType', 'name displayName');

  if (!ride) {
    throw new NotFoundError('Ride');
  }

  const isRider = ride.rider._id.toString() === userId.toString();
  const isDriver = ride.driver && ride.driver.user?._id?.toString() === userId.toString();

  if (!isRider && !isDriver) {
    throw new NotFoundError('Ride');
  }

  const base = {
    ride_id: ride._id.toString(),
    status: ride.status,
    origin: {
      name: ride.pickupLocation.name || null,
      address: ride.pickupLocation.address || '',
      lat: ride.pickupLocation.coordinates?.[1],
      lng: ride.pickupLocation.coordinates?.[0],
    },
    destination: {
      name: ride.dropoffLocation.name || null,
      address: ride.dropoffLocation.address || '',
      lat: ride.dropoffLocation.coordinates?.[1],
      lng: ride.dropoffLocation.coordinates?.[0],
    },
    date: ride.createdAt,
    scheduled_at: ride.scheduledAt || null,
    distance_km: ride.distance?.value || 0,
    duration_min: ride.duration?.estimated || ride.duration?.actual || 0,
    payment_method: ride.paymentMethod,
    payment_status: ride.paymentStatus,
  };

  if (isRider) {
    const fare = ride.fare?.totalFare ?? 0;
    const serviceCharge = ride.fare?.riderServiceCharge ?? 0;
    const discount = Math.max(0, fare - Number(ride.fare?.riderChargeTotal ?? fare));
    base.fare_breakdown = {
      ride_fare: fare,
      service_charge: serviceCharge,
      promo_discount: discount,
      total_paid: fare - discount + serviceCharge,
      currency: normalizeRideCurrency(ride.fare?.currency),
    };
    base.driver = ride.driver
      ? {
          name: ride.driver.user?.name || null,
          phone: ride.driver.user?.phone || null,
          image: ride.driver.user?.profileImage || null,
          vehicle_name: ride.driver.vehicleDetails?.make && ride.driver.vehicleDetails?.model
            ? `${ride.driver.vehicleDetails.make} ${ride.driver.vehicleDetails.model}`
            : ride.vehicleType?.name || null,
          vehicle_plate: ride.driver.vehicleDetails?.plateNumber || null,
        }
      : null;
  } else {
    const gross = ride.fare?.totalFare ?? 0;
    const platformFee = ride.fare?.commissionAmount ?? 0;
    const net = ride.fare?.driverNetAmount ?? gross - platformFee;
    base.earnings_breakdown = {
      gross,
      platform_fee: platformFee,
      net,
      currency: normalizeRideCurrency(ride.fare?.currency),
    };
    base.rider = ride.rider
      ? { name: ride.rider.name || null, phone: ride.rider.phone || null }
      : null;
  }

  res.json({
    status: 'success',
    data: { ride: base },
  });
});

const DRIVER_LIVE_STATUSES = ['accepted', 'driver_en_route', 'arrived', 'in-progress'];

/**
 * Where the driver was last heard from and how long ago, for the rider of a running trip.
 * The age is worked out here so a wrong clock on the rider's phone cannot distort it.
 */
const lastDriverSignal = (ride) => {
  const at = ride.driver?.currentLocation?.lastUpdated;
  const [lng, lat] = ride.driver?.currentLocation?.coordinates ?? [];
  if (!DRIVER_LIVE_STATUSES.includes(ride.status) || !at || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    return { signal_age_seconds: null, last_location: null };
  }
  return {
    signal_age_seconds: Math.max(0, Math.round((Date.now() - new Date(at).getTime()) / 1000)),
    last_location: { lat, lng },
  };
};

/**
 * Format ride response for mobile app compatibility
 */
const formatRideResponse = async (ride) => {
  const internalStatus = ride.status;
  const clientStatus = mapRideStatusForClientApi(internalStatus);
  return {
    ride_id: ride._id.toString(),
    user_id: ride.rider._id?.toString() || ride.rider.toString(),
    driver_id: ride.driver?._id?.toString() || null,
    driver: ride.driver ? {
      driver_id: ride.driver._id?.toString(),
      driver_user_id: ride.driver.user?._id?.toString() || ride.driver.user?.toString(),
      user_id: ride.driver.user?._id?.toString() || ride.driver.user?.toString(),
      driver_name: ride.driver.user?.name || null,
      name: ride.driver.user?.name || null,
      phone: ride.driver.user?.phone || null,
      driver_image: ride.driver.user?.profileImage || null,
      image: ride.driver.user?.profileImage || null,
      driver_rating: ride.driver.rating?.average || ride.driver.user?.rating || 0,
      rating: ride.driver.rating?.average || ride.driver.user?.rating || 0,
      driver_review_count: ride.driver.rating?.count || 0,
      vehicle_image: ride.driver.vehicleImages?.[0]?.url || ride.driver.vehicleDetails?.vehicleImage || null,
      vehicle_name: ride.driver.vehicleDetails?.make && ride.driver.vehicleDetails?.model
        ? `${ride.driver.vehicleDetails.make} ${ride.driver.vehicleDetails.model}`
        : (ride.driver.vehicleDetails?.make || ride.driver.vehicleDetails?.model || null),
      vehicle_color: ride.driver.vehicleDetails?.color || null,
      licence_plate_number: ride.driver.vehicleDetails?.plateNumber || null,
      vehicle_type: ride.vehicleType?.name || ride.vehicleType?.displayName || null,
      // Additional vehicle details for verification
      vehicle_make: ride.driver.vehicleDetails?.make || null,
      vehicle_model: ride.driver.vehicleDetails?.model || null,
      ...lastDriverSignal(ride),
    } : null,
    vehicle_id: ride.vehicleType?._id?.toString() || ride.vehicleType?.toString(),
    status: clientStatus,
    internal_status: internalStatus,
    lifecycle_status: getLifecycleStatus(internalStatus),
    accepted_by_driver: ride.acceptedByDriver,
    is_ride_started: ride.isRideStarted,
    drop_off_completed: ride.dropOffCompleted,
    origin: {
      lat: ride.pickupLocation.coordinates[1].toString(),
      long: ride.pickupLocation.coordinates[0].toString(),
      name: ride.pickupLocation.name || null, // Return null if name is missing, don't fallback to address
      address: ride.pickupLocation.address || '', // Always return address
    },
    destination: {
      lat: ride.dropoffLocation.coordinates[1].toString(),
      long: ride.dropoffLocation.coordinates[0].toString(),
      name: ride.dropoffLocation.name || null, // Return null if name is missing, don't fallback to address
      address: ride.dropoffLocation.address || '', // Always return address
    },
    // Installed apps show `cost` as the amount to pay.
    cost: String(amountDueOf(ride)),
    service_charge: ride.fare.riderServiceCharge ?? 0,
    rider_total: riderTotalOf(ride),
    payment_type: ride.paymentMethod,
    payment_status: ride.paymentStatus,
    arrival_distance: ride.arrivalDistance?.toString() || null,
    arrival_time: ride.arrivalTime?.toString() || null,
    distance: ride.distance?.value || 0,
    duration: ride.duration?.estimated || 0,
    /** Count of drivers notified for this ride (matches initial match + later rounds). */
    drivers_notified: Array.isArray(ride.notifiedDriverIds)
      ? ride.notifiedDriverIds.length
      : 0,
    /** Geosearch radius (km) for this ride's current dispatch round. */
    search_radius_km: await resolveDispatchSearchRadiusKm(ride),
    scheduled_at: ride.scheduledAt ? ride.scheduledAt.toISOString() : null, // Include scheduled time
    is_scheduled: ride.isScheduled || false, // Include scheduled flag
    created_at: ride.createdAt,
    createdAt: ride.createdAt,
    updatedAt: ride.updatedAt,
    completed_at: ride.completedAt ? ride.completedAt.toISOString() : null,
    completedAt: ride.completedAt || null,
    cancelled_at:
      ride.cancellation?.cancelledAt
        ? new Date(ride.cancellation.cancelledAt).toISOString()
        : null,
    cancelledAt: ride.cancellation?.cancelledAt || null,
  };
};

/**
 * Get driver location for ride - GET /api/ride/driver-location
 */
export const getDriverLocation = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const { rideId } = req.query;

  if (!rideId) {
    throw new ValidationError('Ride ID is required');
  }

  const ride = await Ride.findById(rideId)
    .populate('rider')
    .populate('driver');

  if (!ride) {
    throw new NotFoundError('Ride');
  }

  // Check if user is part of this ride
  if (ride.rider._id.toString() !== userId.toString() && ride.driver?.user?.toString() !== userId.toString()) {
    throw new ValidationError('You are not authorized to view driver location for this ride');
  }

  const driver = ride.driver;
  if (driver?.currentLocation?.coordinates?.length !== 2) {
    return res.json({
      status: 'success',
      data: {
        driver_location: null,
        message: driver ? 'Driver location not available' : 'No driver assigned to this ride',
      },
    });
  }

  res.json({
    status: 'success',
    data: {
      driver_location: {
        driver_id: driver._id.toString(),
        location: {
          latitude: driver.currentLocation.coordinates[1],
          longitude: driver.currentLocation.coordinates[0],
          address: driver.currentLocation.address,
        },
        last_updated: driver.currentLocation.lastUpdated,
        is_online: driver.isOnline,
        is_available: driver.isAvailable,
      },
      ride: {
        ride_id: ride._id.toString(),
        status: ride.status,
        pickup: {
          latitude: ride.pickupLocation.coordinates[1],
          longitude: ride.pickupLocation.coordinates[0],
          address: ride.pickupLocation.address,
        },
        dropoff: {
          latitude: ride.dropoffLocation.coordinates[1],
          longitude: ride.dropoffLocation.coordinates[0],
          address: ride.dropoffLocation.address,
        },
      },
    },
  });
});

/**
 * Assign new driver - POST /api/booking/ride/assign-new-driver
 */
export const assignNewDriver = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const { rideId, reason } = req.body;

  const ride = await Ride.findById(rideId)
    .populate('rider')
    .populate('driver');

  if (!ride) {
    throw new NotFoundError('Ride');
  }

  // Only rider or admin can request new driver assignment
  if (ride.rider._id.toString() !== userId.toString()) {
    throw new ValidationError('Only the rider can request a new driver assignment');
  }

  if (ride.status === 'completed' || ride.status === 'cancelled') {
    throw new ValidationError('Cannot assign new driver to completed or cancelled ride');
  }

  // Ensure vehicleType is populated
  if (!ride.vehicleType || !ride.vehicleType._id) {
    await ride.populate('vehicleType');
  }

  // Find alternative driver
  const excludedDriverId = ride.driver?._id || ride.driver || null;
  logger.info(`Attempting to find alternative driver for ride ${rideId}, vehicle type: ${ride.vehicleType?._id || ride.vehicleType}, excluding driver: ${excludedDriverId}`);
  
  const alternativeDriver = await rideMatchingService.findAlternativeDriver(
    ride,
    excludedDriverId
  );

  if (!alternativeDriver) {
    logger.warn(`No alternative driver found for ride ${rideId} (vehicle type: ${ride.vehicleType?._id || ride.vehicleType})`);
    throw new NotFoundError('No alternative driver available at this time.');
  }

  // Release previous driver if one was assigned
  if (ride.driver) {
    const previousDriverId = ride.driver._id || ride.driver;
    const { restoreDriverAvailabilityAfterTrip } = await import('../services/driverAvailabilityService.js');
    await restoreDriverAvailabilityAfterTrip(previousDriverId);
  }

  const resetStatus = ride.isScheduled ? 'scheduled' : 'searching';
  const resetNote = `Rider requested new driver: ${reason || 'Previous driver unavailable'}`;

  await RideOffer.updateMany(
    { ride_id: ride._id, status: 'pending' },
    { $set: { status: 'expired', expired_at: new Date() } }
  );

  await Ride.findByIdAndUpdate(ride._id, {
    $set: {
      driver: null,
      acceptedByDriver: false,
      acceptedAt: null,
      status: resetStatus,
    },
    $push: {
      statusHistory: {
        status: resetStatus,
        timestamp: new Date(),
        note: resetNote,
      },
    },
  });

  const rideDoc = await Ride.findById(rideId)
    .populate('rider', 'name phone profileImage rating deviceToken')
    .populate('vehicleType');

  if (!rideDoc) {
    throw new NotFoundError('Ride');
  }

  const matchedDrivers = [{ driver: alternativeDriver, score: 100, distance: 0 }];
  await dispatchRide(rideDoc, matchedDrivers, { maxOffers: 1 });

  logger.info(
    `Ride ${rideId} reassignment offer dispatched to driver ${alternativeDriver._id} (awaiting accept)`
  );

  res.json({
    status: 'success',
    message: 'Notified a new driver — waiting for acceptance',
    data: {
      ride: await formatRideResponse(rideDoc),
    },
  });
});

/**
 * Format driver ride response
 */
const formatDriverRideResponse = (ride) => {
  return {
    ride_id: ride._id.toString(),
    driver_id: ride.driver?._id?.toString() || null,
    driver_user_id: ride.driver?.user?._id?.toString() || null,
    passenger: ride.rider ? {
      user_id: ride.rider._id?.toString(),
      name: ride.rider.name,
      phone: ride.rider.phone,
      image: ride.rider.profileImage,
      rating: ride.rider.rating || 0,
    } : null,
    vehicle_id: ride.vehicleType?._id?.toString() || null,
    status: ride.status,
    accepted_by_driver: ride.acceptedByDriver,
    is_ride_started: ride.isRideStarted,
    drop_off_completed: ride.dropOffCompleted,
    origin: {
      lat: ride.pickupLocation.coordinates[1].toString(),
      long: ride.pickupLocation.coordinates[0].toString(),
      name: ride.pickupLocation.name || null, // Return null if name is missing, don't fallback to address
      address: ride.pickupLocation.address || '', // Always return address
    },
    destination: {
      lat: ride.dropoffLocation.coordinates[1].toString(),
      long: ride.dropoffLocation.coordinates[0].toString(),
      name: ride.dropoffLocation.name || null, // Return null if name is missing, don't fallback to address
      address: ride.dropoffLocation.address || '', // Always return address
    },
    cost: String(driverCostOf(ride)),
    service_charge: ride.fare.riderServiceCharge ?? 0,
    rider_total: riderTotalOf(ride),
    payment_type: ride.paymentMethod,
    payment_status: ride.paymentStatus,
    arrival_distance: ride.arrivalDistance?.toString() || null,
    arrival_time: ride.arrivalTime?.toString() || null,
    distance: ride.distance?.value || 0,
    duration: ride.duration?.estimated || 0,
    createdAt: ride.createdAt,
  };
};

function stopRideAutomationTimers(rideId) {
  const id = rideId?.toString?.() || String(rideId || '');
  if (!id) return;
  if (global.automationTimers && global.automationTimers.has(id)) {
    const timers = global.automationTimers.get(id);
    timers.forEach((t) => clearTimeout(t));
    global.automationTimers.delete(id);
    logger.info(`🧹 Stopped automation timers for ride ${id}`);
  }
}

async function emitTripEventToRiderAndDriver(ride, event, payload) {
  const socketService = getSocketService();
  if (socketService?.io) {
    // rider room uses user:{userId}
    if (ride?.rider?._id) {
      socketService.io.to(`user:${ride.rider._id.toString()}`).emit(event, payload);
    }
    // driver room id is inconsistent across codebase; emit to both user-id and driver-doc-id rooms.
    const driverDocId = ride?.driver?._id?.toString?.() || ride?.driver?.toString?.() || null;
    if (driverDocId) socketService.io.to(`driver:${driverDocId}`).emit(event, payload);
    try {
      const driverDoc = await Driver.findById(driverDocId).select('user').lean();
      const driverUserId = driverDoc?.user?.toString?.();
      if (driverUserId) socketService.io.to(`driver:${driverUserId}`).emit(event, payload);
    } catch {
      // ignore
    }
  }

  if (ride?._id) {
    void safeTrigger(`private.ride.${ride._id.toString()}`, event, payload);
  }
}

/**
 * Rider force-complete a stuck in-progress trip.
 * POST /api/rides/:rideId/force-complete
 */
export const forceCompleteRide = asyncHandler(async (req, res) => {
  const riderId = req.user?._id;
  const { rideId } = req.params;
  const { reportIssue } = req.body || {};

  let ride = await Ride.findById(rideId).populate('rider', 'name phone profileImage rating').lean(false);
  if (!ride) throw new NotFoundError('Ride');

  if (ride.rider?._id?.toString() !== riderId.toString()) {
    throw new ValidationError('You do not have permission to force-complete this ride');
  }

  if (ride.status !== 'in-progress') {
    throw new ConflictError('Ride is not in progress');
  }

  const startedAtMs = ride.startedAt ? new Date(ride.startedAt).getTime() : null;
  if (!startedAtMs) {
    // Defensive: if trip has no startedAt, do not allow force completion.
    throw new ValidationError('Ride has no start time; cannot force-complete');
  }
  const minutesSinceStart = (Date.now() - startedAtMs) / 60000;
  if (minutesSinceStart < 3) {
    return res.status(403).json({
      status: 'error',
      message: 'Trip cannot be force-completed within the first 3 minutes',
    });
  }

  // Fare "lock": use the last known/recorded fare on the ride doc (do not recompute at request time).
  const lockedFare = Number(ride?.fare?.totalFare || 0);

  // Transition ride to completed (non-normal completion). One conditional update, so this and the driver ending the
  // trip at the same moment cannot both complete it and both run the payment step.
  const completedAt = new Date();
  const claim = await Ride.updateOne(
    { _id: ride._id, status: 'in-progress' },
    {
      $set: {
        status: 'completed',
        completed_by: 'rider',
        completion_reason: 'force',
        flag: 'driver_not_ended',
        dropOffCompleted: true,
        completedAt,
      },
      $push: {
        statusHistory: { status: 'completed', timestamp: completedAt, note: 'Ride force-completed by rider' },
      },
    }
  );
  if (claim.modifiedCount !== 1) {
    throw new ConflictError('Ride is not in progress');
  }
  ride = await Ride.findById(ride._id).populate('rider', 'name phone profileImage rating');

  // Stop any active meters/automation for this ride
  stopRideAutomationTimers(rideId);

  // Audit log (immutable)
  await logRideAudit({
    rideId: ride._id,
    action: 'force_complete',
    initiatedBy: riderId,
    initiatedByRole: 'passenger',
    details: {
      fareAtCompletion: lockedFare,
      fareLockedFrom: 'ride.fare.totalFare',
      completionReason: 'force',
    },
  });

  // Optional support ticket for "report" option
  if (reportIssue === true || reportIssue === 'true') {
    try {
      await SupportTicket.create({
        user: riderId,
        ride: ride._id,
        category: 'ride_issue',
        subject: 'Driver did not end trip',
        description: `Rider force-completed trip. Ride ${ride._id.toString()} was stuck in-progress.`,
        priority: 'high',
      });
    } catch (err) {
      logger.warn(`Support ticket create failed for ride ${rideId}: ${err.message}`);
    }
  }

  // Emit realtime events to rider + driver
  const eventPayload = { rideId: ride._id.toString(), completedBy: 'rider', fare: lockedFare };
  await emitTripEventToRiderAndDriver(ride, 'trip:force_completed', eventPayload);

  // Push notify driver
  try {
    const driverDoc = ride.driver ? await Driver.findById(ride.driver).select('user').lean() : null;
    const driverUserId = driverDoc?.user?.toString?.();
    if (driverUserId) {
      const { sendToUser } = await import('../services/notificationService.js');
      await sendToUser(driverUserId, 'driver', {
        title: 'Trip ended by rider',
        message: 'Your trip was ended by the rider.',
        type: 'alert',
        priority: 'high',
        screen: 'home',
        ride_id: ride._id,
        event_key: 'trip_force_completed',
        data: { subType: 'trip_force_completed', rideId: ride._id.toString(), fare: String(lockedFare) },
      });
    }
  } catch (err) {
    logger.warn(`Force-complete driver push failed for ride ${rideId}: ${err.message}`);
  }

  // Process payment + receipt using existing completion pipeline (best-effort; do not fail force-complete)
  try {
    const { processRidePayment, sendPaymentReceipt } = await import('../services/paymentService.js');
    const paymentResult = await processRidePayment(ride);
    if (paymentResult?.success && paymentResult?.payment?.status === 'completed') {
      await sendPaymentReceipt(ride, paymentResult.payment);
    }
  } catch (err) {
    logger.error(`Force-complete payment processing failed for ride ${rideId}: ${err.message}`);
  }

  // Also emit standard completion events (keeps existing mobile listeners working)
  try {
    const socketService = getSocketService();
    if (socketService) {
      await socketService.emitRideCompleted(ride);
      await socketService.emitRideStatusUpdate(ride, 'completed', null);
    }
  } catch (err) {
    logger.warn(`Force-complete completion emits failed for ride ${rideId}: ${err.message}`);
  }

  res.json({
    success: true,
    fare: lockedFare,
    completedBy: 'rider',
  });
});

/** Snapshot of the dropoff-confirmation state returned by confirmDropoff (also for repeat calls). */
function dropoffConfirmState(ride, extra = {}) {
  return {
    rideId: ride._id.toString(),
    rideStatus: ride.status,
    dropoff_proximity_status: ride.dropoff_proximity_status ?? null,
    dropoff_distance_from_destination: ride.dropoff_distance_from_destination ?? null,
    dropoff_rider_response: ride.dropoff_rider_response ?? null,
    flag: ride.flag ?? null,
    ...extra,
  };
}

/**
 * Rider answers a dropoff prompt.
 * POST /api/rides/:rideId/dropoff-confirm  { confirmed: boolean }
 *
 *  - ride in-progress + driver asked for confirmation (within the window) + confirmed:true
 *      -> the trip ends now (same completion path as the driver, paid once)
 *  - ride completed by the driver away from the pin (Tier 2)
 *      -> confirmed:true clears the far flag; confirmed:false disputes it and opens a support ticket
 *  - anything already answered is a no-op that returns the current state
 */
export const confirmDropoff = asyncHandler(async (req, res) => {
  const riderId = req.user?._id;
  const { rideId } = req.params;
  const confirmed = req.body?.confirmed === true;

  const ride = await Ride.findById(rideId).populate('rider', 'name phone profileImage rating');
  if (!ride) throw new NotFoundError('Ride');

  if (ride.rider?._id?.toString() !== riderId.toString()) {
    throw new ValidationError('You do not have permission to respond for this ride');
  }

  const respond = (r, extra = {}) =>
    res.json({ status: 'success', data: dropoffConfirmState(r, extra) });

  // Idempotent: already answered -> current state, nothing else happens.
  if (ride.dropoff_rider_response) {
    return respond(ride, { noop: true });
  }

  // ── Trip still running: the driver asked the rider to end it ───────────────
  if (ride.status === 'in-progress') {
    const requestedMs = ride.dropoff_confirm_requested_at
      ? new Date(ride.dropoff_confirm_requested_at).getTime()
      : null;
    if (!requestedMs) {
      throw new ConflictError('Your driver has not asked you to confirm the end of this trip.', {
        code: 'DROPOFF_CONFIRM_NOT_REQUESTED',
      });
    }
    const windowSeconds = Number((await getSettings())?.dropoff?.riderConfirmWindowSeconds ?? 120);
    if (Date.now() - requestedMs > windowSeconds * 1000) {
      throw new ConflictError('This request has expired. Ask your driver to send it again.', {
        code: 'DROPOFF_CONFIRM_EXPIRED',
      });
    }

    if (!confirmed) {
      await emitTripEvent(
        ride,
        'dropoff_confirm_declined',
        { subType: 'dropoff_confirm_declined', rideId: ride._id.toString() },
        { rider: false, driver: true }
      );
      return respond(ride, { declined: true });
    }

    const driver = await Driver.findById(ride.driver);
    if (!driver) throw new NotFoundError('Driver profile');

    const proximity = proximityFieldsForCompletion({
      tier: 'rider',
      distanceMeters: ride.dropoff_distance_from_destination,
      source: ride.dropoff_distance_source,
      accuracy: ride.dropoff_live_accuracy,
      unverified: false,
    });

    try {
      await finalizeDriverCompletion(ride, driver, {
        completedBy: 'driver',
        proximity,
        extraSet: { dropoff_rider_response: 'confirmed', dropoff_rider_responded_at: new Date() },
      });
    } catch (err) {
      // Lost a race with another completion (driver tap, second confirm): report the real state.
      if (err instanceof ValidationError) {
        const latest = await Ride.findById(rideId);
        return respond(latest || ride, { noop: true });
      }
      throw err;
    }

    const done = await Ride.findById(rideId);
    return respond(done, { completedByRiderConfirmation: true });
  }

  // ── Trip already ended by the driver away from the pin (Tier 2 review) ─────
  const reviewable =
    ride.status === 'completed' &&
    ride.dropoff_proximity_status === 'unlikely' &&
    Boolean(ride.dropoff_end_reason);
  if (!reviewable) {
    return respond(ride, { noop: true });
  }

  const noResponseYet = { _id: ride._id, $or: [{ dropoff_rider_response: null }, { dropoff_rider_response: { $exists: false } }] };
  const answeredAt = new Date();

  if (confirmed) {
    const claim = await Ride.updateOne(noResponseYet, {
      $set: { dropoff_rider_response: 'confirmed', dropoff_rider_responded_at: answeredAt },
    });
    if (claim.modifiedCount === 1) {
      await Ride.updateOne({ _id: ride._id, flag: DROPOFF_FLAG_FAR }, { $set: { flag: null } });
    }
  } else {
    const claim = await Ride.updateOne(noResponseYet, {
      $set: {
        dropoff_rider_response: 'disputed',
        dropoff_rider_responded_at: answeredAt,
        flag: DROPOFF_FLAG_DISPUTED,
      },
    });
    if (claim.modifiedCount === 1) {
      // Same channel other ride problems use to reach admins: a high-priority support ticket.
      try {
        await SupportTicket.create({
          user: riderId,
          ride: ride._id,
          category: 'ride_issue',
          subject: 'Rider disputed where the trip ended',
          description: `Rider says the driver ended ride ${ride._id.toString()} ${formatDistanceForCopy(
            ride.dropoff_distance_from_destination
          )} from the destination (driver reason: ${ride.dropoff_end_reason}).`,
          priority: 'high',
        });
      } catch (err) {
        logger.warn(`Dropoff dispute ticket create failed for ride ${rideId}: ${err.message}`);
      }
    }
  }

  const latest = await Ride.findById(rideId);
  return respond(latest || ride);
});
