import path from 'path';
import { fileURLToPath } from 'url';
import { existsSync, mkdirSync, createReadStream } from 'fs';
import { writeFile, unlink } from 'fs/promises';
import { v4 as uuidv4 } from 'uuid';
import Driver from '../models/Driver.js';
import DriverWallet from '../models/DriverWallet.js';
import Transaction from '../models/Transaction.js';
import DriverKyc from '../models/DriverKyc.js';
import DriverVehicle from '../models/DriverVehicle.js';
import User from '../models/User.js';
import Ride from '../models/Ride.js';
import Payment from '../models/Payment.js';
import UserWalletTransaction from '../models/UserWalletTransaction.js';
import VehicleType from '../models/VehicleType.js';
import { AppError, NotFoundError, ValidationError, ConflictError, AuthorizationError, RateLimitError } from '../utils/errors.js';
import { asyncHandler } from '../utils/errors.js';
import logger from '../utils/logger.js';
import { calculateDistance } from '../utils/geolocation.js';
import {
  dropoffErrorNumbers,
  proximityFieldsForCompletion,
  measureLegacyDropoff,
  usesCurrentDropoffFlow,
  DROPOFF_FLAG_UNVERIFIED,
} from '../utils/dropoffProximity.js';
import {
  finalizeDriverCompletion,
  measureDriverDropoff,
  notifyRiderDropoffReview,
  emitTripEvent,
  formatDistanceForCopy,
} from '../services/rideCompletionService.js';
import { getSettings } from '../services/settingsService.js';
import { getFileUrl, uploadToCloudinary, uploadStreamToCloudinary } from '../services/fileUploadService.js';
import { cache } from '../config/redis.js';
import { logRideLifecycle, mapRideStatusForClientApi } from '../utils/rideStatus.js';
import rideMatchingService from '../services/rideMatchingService.js';
import {
  ensureWalletDayStats,
  getOrCreateWallet,
  getWithdrawableBalance,
  isDriverOverCommissionCeiling,
  releasePendingForDriver,
  COMMISSION_DEBT_CEILING,
} from '../services/walletService.js';
import { formatOnlineDurationMs } from '../utils/driverOnlineTime.js';
import { resolveReferralCode } from '../services/agentReferralService.js';
import {
  dispatchRide,
  notifyNoDriverFound,
  cancelUnacceptedRide,
} from '../services/driverNotificationService.js';
import RideOffer from '../models/RideOffer.js';
import { isRideParticipant } from '../utils/rideParticipants.js';
import { amountDueOf, driverCostOf } from '../utils/riderTotal.js';
import { getNearbyDemand } from '../services/demandService.js';
import mongoose from 'mongoose';
import { offerUnassignedScheduledRide } from '../services/scheduledRideService.js';
import {
  isScheduledRideInDispatchWindow,
  isScheduledRideOverdue,
} from '../utils/scheduledRide.js';
import { getLocationMaxAgeMs } from '../utils/driverSearchRadius.js';
import {
  LOCATION_REQUIRED_CODE,
  LOCATION_REQUIRED_MESSAGE,
  isZeroOrMissingCoordinates,
  readGoOnlineBody,
  realFixFreshnessClause,
  realFixIsFresh,
} from '../utils/driverGpsFix.js';
import { safeTrigger } from '../services/pusherService.js';

/**
 * Map multipart field name from mobile / driver create to upload category.
 */
function categorizeDriverCreateUploadField(fieldname) {
  if (!fieldname || typeof fieldname !== 'string') return null;
  const f = fieldname.toLowerCase();

  if (['selfie', 'selfieimage', 'selfie_image', 'image_name'].includes(f)) return 'selfie';

  const idExact = new Set([
    'licenceimage',
    'licence_image',
    'licence_image_name',
    'idimage',
    'id_image',
    'id_card_image_name',
    'driverlicence',
    'driver_licence',
    'driverlicense',
    'driver_license',
  ]);
  if (idExact.has(f)) return 'id_image';
  if (f.includes('licence') && f.includes('image')) return 'id_image';
  if (f.includes('license') && f.includes('image') && !f.includes('vehicle')) return 'id_image';
  if (f.includes('id_card')) return 'id_image';

  const vehicleImg = new Set(['vehicleimage', 'vehicle_image', 'vehiclephoto', 'vehicle_image_name']);
  if (vehicleImg.has(f)) return 'vehicle_image';
  if (f.includes('vehicle') && f.includes('image') && !f.includes('document')) return 'vehicle_image';

  if (['insurancedocument', 'insurance_document', 'insurance'].includes(f) || f.includes('insurance')) {
    return 'insurance';
  }

  if (['vehicledocument', 'vehicle_document', 'registration'].includes(f)) return 'vehicle_document';

  return null;
}

function mapVehicleDocumentType(fieldname) {
  const f = (fieldname || '').toLowerCase();
  if (f === 'registration') return 'registration';
  if (f.includes('road')) return 'roadworthiness';
  return 'other';
}

/**
 * Resolve public URL for a file from driver /create (multer memory or disk).
 *
 * For the cloudinary provider the route writes the multipart body to a temp
 * file on disk (see driverRoutes.js). We stream that temp file straight into
 * cloudinary.uploader.upload_stream so the full image never lives in Node's
 * heap, then unlink the temp file regardless of upload outcome. This is the
 * memory-pressure fix for the driver /create endpoint — holding 4 image
 * buffers concurrently was OOM-killing the container.
 */
async function persistDriverCreateFileAndGetUrl(file) {
  const provider = process.env.UPLOAD_PROVIDER || 'local';

  if (provider === 'cloudinary' && file.path) {
    const tempPath = file.path;
    // Create the readable inside the try so a synchronous throw from
    // createReadStream (extremely unlikely, but e.g. an invalid path string)
    // still lands in the catch + finally below instead of escaping back to
    // the per-file try/catch in the controller as an uncaughtException.
    let readable = null;
    try {
      readable = createReadStream(tempPath);
      // Attach a no-op listener immediately so that if the stream emits an
      // error event between createReadStream() and the pipeline() call
      // inside uploadStreamToCloudinary, Node's "unhandled 'error' event"
      // contract doesn't escalate it to uncaughtException. pipeline() will
      // also attach its own listener and consume the same event.
      readable.on('error', (err) => {
        logger.warn(
          `Read stream error for driver-create temp ${tempPath}: ${err?.message || err}`
        );
      });
      const result = await uploadStreamToCloudinary(readable, 'driver-documents', {
        resource_type: file.mimetype === 'application/pdf' ? 'raw' : 'auto',
      });
      return result.url;
    } finally {
      // Make sure we never leak an open fd, even if the upload rejected
      // before pipeline ran (e.g. cloudinary sync-throw branch). destroy()
      // is idempotent so it's safe to call after a successful upload too.
      try {
        readable?.destroy();
      } catch (_) {
        /* ignored */
      }
      // Best-effort temp cleanup. The OS will reap os.tmpdir() eventually,
      // and failing to unlink should not turn a successful upload into a
      // request failure (or mask a real upload error during rejection).
      unlink(tempPath).catch((err) =>
        logger.warn(`Failed to unlink driver-create temp ${tempPath}: ${err.message}`)
      );
    }
  }

  // Defensive fallback: if some other caller ever invokes this helper with
  // a memory-backed multer file under the cloudinary provider, keep the
  // original buffer-upload behavior so we never silently drop the file.
  if (provider === 'cloudinary' && file.buffer) {
    const result = await uploadToCloudinary(file.buffer, 'driver-documents', {
      resource_type: file.mimetype === 'application/pdf' ? 'raw' : 'auto',
    });
    return result.url;
  }

  if (file.path) {
    return getFileUrl(file);
  }

  if (file.buffer) {
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = path.dirname(__filename);
    const uploadsDir = path.join(__dirname, '../../uploads');
    const sub = file.fieldname || 'general';
    const destDir = path.join(uploadsDir, sub);
    if (!existsSync(destDir)) mkdirSync(destDir, { recursive: true });
    const ext = path.extname(file.originalname || '') || '.bin';
    const uniqueName = `${uuidv4()}${ext}`;
    const fullPath = path.join(destDir, uniqueName);
    await writeFile(fullPath, file.buffer);
    return getFileUrl({ path: fullPath });
  }

  return getFileUrl(file);
}

/**
 * Create driver profile - POST /api/driver/create
 */

/**
 * Persist KYC / vehicle images after POST /driver/create has already returned 201.
 * Safe to run in the background — never throws to the HTTP layer.
 */
async function finalizeDriverCreateUploads({ driverId, kycUserId, licenseNumber, files, userId }) {
  let licenseImageUrl = null;
  let idCardImageUrl = null;
  let selfieUrl = null;
  const vehicleImagePush = [];
  let insuranceDocumentUrl = null;
  const vehicleDocPush = [];

  const uploadResults = await Promise.all(
    files.map(async (file) => {
      try {
        const url = await persistDriverCreateFileAndGetUrl(file);
        return { file, url, ok: true };
      } catch (err) {
        return {
          file,
          url: null,
          ok: false,
          error: err?.message || 'Upload rejected',
        };
      }
    })
  );

  const successfulUploads = [];
  const failedUploads = [];
  for (const result of uploadResults) {
    if (result.ok && result.url) {
      successfulUploads.push({ file: result.file, url: result.url });
    } else {
      failedUploads.push({
        reason: result.ok ? 'No URL returned from upload' : result.error,
        fieldname: result.file?.fieldname || 'unknown',
      });
    }
  }

  if (failedUploads.length > 0) {
    logger.error('Driver document uploads partially or fully failed (background)', {
      failedUploads,
      userId,
      successCount: successfulUploads.length,
      failCount: failedUploads.length,
    });
  }

  for (const { file, url } of successfulUploads) {
    const cat = categorizeDriverCreateUploadField(file.fieldname);
    if (!cat) continue;

    const fn = (file.fieldname || '').toLowerCase();
    if (cat === 'id_image') {
      if (
        fn.includes('licence') ||
        fn.includes('license') ||
        fn.includes('driver')
      ) {
        licenseImageUrl = url;
      } else {
        idCardImageUrl = url;
      }
    } else if (cat === 'selfie') {
      selfieUrl = url;
    } else if (cat === 'vehicle_image') {
      vehicleImagePush.push({
        type: 'front',
        url,
        createdAt: new Date(),
      });
    } else if (cat === 'insurance') {
      insuranceDocumentUrl = url;
    } else if (cat === 'vehicle_document') {
      vehicleDocPush.push({
        type: mapVehicleDocumentType(file.fieldname),
        url,
        uploadedAt: new Date(),
      });
    }
  }

  if (vehicleImagePush.length > 0) {
    await Driver.findByIdAndUpdate(driverId, {
      $push: { vehicleImages: { $each: vehicleImagePush } },
    });
  }

  const kycSet = { updatedAt: new Date() };
  if (licenseImageUrl != null) kycSet.licenseImageUrl = licenseImageUrl;
  if (idCardImageUrl != null) kycSet.idImageUrl = idCardImageUrl;
  if (selfieUrl != null) kycSet.selfieUrl = selfieUrl;

  if (licenseImageUrl != null || idCardImageUrl != null || selfieUrl != null) {
    const kycSetOnInsert = {
      userId: kycUserId,
      idType: 'drivers_license',
      idNumber: licenseNumber || 'pending',
      verificationStatus: 'pending',
    };
    if (idCardImageUrl == null) kycSetOnInsert.idImageUrl = 'pending';
    if (selfieUrl == null) kycSetOnInsert.selfieUrl = 'pending';

    await DriverKyc.findOneAndUpdate(
      { userId: kycUserId },
      {
        $set: kycSet,
        $setOnInsert: kycSetOnInsert,
      },
      { upsert: true, new: true }
    );
  }

  if (insuranceDocumentUrl != null || vehicleDocPush.length > 0) {
    const driverDoc = await Driver.findById(driverId).select('vehicleDetails');
    const vd = driverDoc?.vehicleDetails || {};
    const vehicleTypeId = vd.vehicleType?._id || vd.vehicleType;
    const updateOps = {
      $setOnInsert: {
        userId: kycUserId,
        vehicleType: vehicleTypeId,
        plateNumber: String(vd.plateNumber || '').toUpperCase(),
        make: vd.make || null,
        model: vd.model || null,
        year: vd.year || null,
        color: vd.color || null,
        verificationStatus: 'pending',
      },
    };
    if (insuranceDocumentUrl != null) {
      updateOps.$set = { insuranceDocumentUrl: insuranceDocumentUrl };
    }
    if (vehicleDocPush.length > 0) {
      updateOps.$push = { vehicleDocuments: { $each: vehicleDocPush } };
    }
    await DriverVehicle.findOneAndUpdate({ userId: kycUserId }, updateOps, {
      upsert: true,
      new: true,
    });
  }

  logger.info(`Background driver-create uploads finished for user ${userId}`, {
    driverId: String(driverId),
    successCount: successfulUploads.length,
    failCount: failedUploads.length,
  });
}

export const createDriverProfile = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const {
    licenseNumber,
    licenseExpiry,
    vehicleDetails,
    bankAccount,
    insurance,
    city,
    state,
  } = req.body;

  // Uniqueness key is Driver.user (1:1 with User). Phone lives on User, not
  // Driver — idempotency is keyed by userId. licenseNumber / plateNumber are
  // separate uniqueness constraints (field collisions across drivers).
  //
  // Complete profiles → 200 idempotent success (covers server-succeeded /
  // client-missed-response retries). Partial / pending drafts → update in place.
  let existingDriver = await Driver.findOne({ user: userId });
  if (
    existingDriver &&
    (existingDriver.verificationStatus === 'approved' || existingDriver.documentsVerified)
  ) {
    await existingDriver.populate('user', 'name email phone profileImage role');
    await existingDriver.populate('vehicleDetails.vehicleType');
    logger.info(`Driver create idempotent hit (already complete) for user ${userId}`);
    return res.status(200).json({
      status: 'success',
      message: 'Driver profile already exists',
      data: {
        driver: formatDriverResponse(existingDriver),
      },
    });
  }

  // Check if user role is driver
  const user = await User.findById(userId);
  if (!user) {
    throw new NotFoundError('User');
  }

  // Validate vehicle type
  if (vehicleDetails?.vehicleType) {
    const vehicleType = await VehicleType.findById(vehicleDetails.vehicleType);
    if (!vehicleType || !vehicleType.isActive) {
      throw new NotFoundError('Vehicle type');
    }
  }

  // Create driver profile (coerce year to number for schema)
  const vehicleYear = typeof vehicleDetails.year === 'number'
    ? vehicleDetails.year
    : parseInt(String(vehicleDetails.year), 10) || new Date().getFullYear();

  const driverData = {
    user: userId,
    licenseNumber: String(licenseNumber).trim(),
    licenseExpiry: new Date(licenseExpiry),
    vehicleDetails: {
      make: String(vehicleDetails.make || '').trim(),
      model: String(vehicleDetails.model || '').trim(),
      year: vehicleYear,
      plateNumber: String(vehicleDetails.plateNumber || '').trim().toUpperCase(),
      color: String(vehicleDetails.color || '').trim(),
      vehicleType: vehicleDetails.vehicleType,
    },
    documentsVerified: false,
    verificationStatus: 'pending',
    isOnline: false,
    isAvailable: false,
  };

  if (bankAccount) {
    driverData.bankAccount = bankAccount;
  }

  if (insurance) {
    driverData.insurance = {
      provider: insurance.provider,
      policyNumber: insurance.policyNumber,
      expiryDate: insurance.expiryDate ? new Date(insurance.expiryDate) : null,
      documentUrl: insurance.documentUrl || null,
    };
  }

  const existingAgentId = existingDriver?.referredByAgentId || null;
  let referredByAgentId = existingAgentId || user.referredByAgentId || null;
  const rawReferral = String(req.body.referral_code || req.body.referralCode || '').trim();
  if (!referredByAgentId && rawReferral) {
    const { agent } = await resolveReferralCode(rawReferral);
    referredByAgentId = agent?._id || null;
  }
  if (referredByAgentId && !existingAgentId) {
    driverData.referredByAgentId = referredByAgentId;
  }

  let driver;
  try {
    if (existingDriver) {
      // Idempotent in-place update for an existing draft profile.
      // `Object.assign` overwrites only the keys we re-submit. Admin-owned
      // state fields are stripped first — this endpoint must never silently
      // change a driver's approval status or toggle their online/available
      // state. Those fields move only via adminController (verifyDriver,
      // rejectDriver, updateUser, syncDriverVerificationStatus) and via
      // toggleAvailability. Leaving them in driverData previously demoted
      // legacy approved drivers to pending on any retry.
      // See Nov 2026 incident: 14 drivers silently demoted, 10 in a single
      // 3-second batch on 2026-11-04 07:19 UTC.
      const {
        verificationStatus: _vs,
        documentsVerified: _dv,
        isOnline: _io,
        isAvailable: _ia,
        ...updatableFields
      } = driverData;
      Object.assign(existingDriver, updatableFields);
      driver = await existingDriver.save();
    } else {
      driver = await Driver.create(driverData);
    }
  } catch (createErr) {
    if (createErr.code === 11000) {
      // Concurrent retry may have created Driver.user first — reuse that row.
      const raced = await Driver.findOne({ user: userId });
      if (raced) {
        if (raced.verificationStatus === 'approved' || raced.documentsVerified) {
          await raced.populate('user', 'name email phone profileImage role');
          await raced.populate('vehicleDetails.vehicleType');
          logger.info(`Driver create race resolved to complete profile for user ${userId}`);
          return res.status(200).json({
            status: 'success',
            message: 'Driver profile already exists',
            data: { driver: formatDriverResponse(raced) },
          });
        }
        // Same protection as the main update path: strip admin-owned fields
        // so the race-loser cannot demote the race-winner.
        const {
          verificationStatus: _vs2,
          documentsVerified: _dv2,
          isOnline: _io2,
          isAvailable: _ia2,
          ...racedUpdatable
        } = driverData;
        Object.assign(raced, racedUpdatable);
        try {
          driver = await raced.save();
          existingDriver = raced;
        } catch (saveErr) {
          if (saveErr.code === 11000) {
            const field = saveErr.message?.includes('licenseNumber')
              ? 'License number'
              : saveErr.message?.includes('plateNumber')
                ? 'Plate number'
                : 'Driver';
            throw new ConflictError(
              `${field} is already registered. Please use different details.`
            );
          }
          throw saveErr;
        }
      } else {
        const field = createErr.message?.includes('licenseNumber')
          ? 'License number'
          : createErr.message?.includes('plateNumber')
            ? 'Plate number'
            : 'Driver';
        throw new ConflictError(
          `${field} is already registered. Please use different details.`
        );
      }
    } else {
      throw createErr;
    }
  }
  await driver.populate('user', 'name email phone profileImage role');
  await driver.populate('vehicleDetails.vehicleType');

  // Flip role before responding so the shipped app can navigate home as a driver
  // even if Cloudinary is slow or the proxy would have cut a long request.
  user.role = 'driver';
  // Driver signup collects these on its location step. There is no
  // onboarding/driver/stage1 call in that flow, so this is the only place they
  // land — without it the driver has no city and city-targeted notifications
  // (evaluateTargetingRules) skip them. Only overwrite when actually sent.
  const cityValue = typeof city === 'string' ? city.trim() : '';
  const stateValue = typeof state === 'string' ? state.trim() : '';
  if (cityValue) user.city = cityValue;
  if (stateValue) user.state = stateValue;
  await user.save();

  const files = Array.isArray(req.files) ? req.files : [];
  const driverId = driver._id;
  const kycUserId = driver.user?._id || driver.user;
  const licenseNumberForKyc = String(licenseNumber || '').trim();
  // Snapshot multer file descriptors for background work — do not touch req.files
  // after the response is sent.
  const filesSnapshot = files.map((f) => ({
    fieldname: f.fieldname,
    originalname: f.originalname,
    mimetype: f.mimetype,
    size: f.size,
    path: f.path,
    buffer: f.buffer,
  }));

  logger.info(`Driver profile created for user ${userId}`, {
    driverId: String(driverId),
    fileCount: filesSnapshot.length,
    fileFields: filesSnapshot.map((f) => f.fieldname),
    auth: req.driverCreateAuth || null,
  });

  res.status(201).json({
    status: 'success',
    message: 'Driver profile created successfully',
    data: {
      driver: formatDriverResponse(driver),
    },
  });

  // Upload KYC / vehicle images AFTER the response. Holding the HTTP
  // connection open through parallel Cloudinary uploads was still getting
  // cut by Dokploy/Traefik defaults (~60s), which the shipped app surfaces
  // as axios "Network Error" with no response. Images are not required by
  // the createDriver validator; admins can re-request docs if uploads fail.
  if (filesSnapshot.length > 0) {
    setImmediate(() => {
      finalizeDriverCreateUploads({
        driverId,
        kycUserId,
        licenseNumber: licenseNumberForKyc,
        files: filesSnapshot,
        userId,
      }).catch((err) => {
        logger.error(`Background driver-create uploads failed for user ${userId}: ${err?.message || err}`);
      });
    });
  }
});


/**
 * Get driver profile - GET /api/driver/profile
 */
export const getDriverProfile = asyncHandler(async (req, res) => {
  const userId = req.user._id;

  const driver = await Driver.findOne({ user: userId })
    .populate('user', 'name email phone profileImage role rating')
    .populate('vehicleDetails.vehicleType');

  if (!driver) {
    throw new NotFoundError('Driver profile');
  }

  res.json({
    status: 'success',
    data: {
      driver: formatDriverResponse(driver),
    },
  });
});

/**
 * Update driver profile - PATCH /api/driver/profile
 */
export const updateDriverProfile = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const updateData = req.body;

  const driver = await Driver.findOne({ user: userId });
  if (!driver) {
    throw new NotFoundError('Driver profile');
  }

  // Handle vehicle details update
  if (updateData.vehicleDetails) {
    if (updateData.vehicleDetails.vehicleType) {
      const vehicleType = await VehicleType.findById(updateData.vehicleDetails.vehicleType);
      if (!vehicleType || !vehicleType.isActive) {
        throw new NotFoundError('Vehicle type');
      }
    }

    driver.vehicleDetails = {
      ...driver.vehicleDetails.toObject(),
      ...updateData.vehicleDetails,
    };
  }

  // Handle license update
  if (updateData.licenseNumber) {
    driver.licenseNumber = updateData.licenseNumber;
  }
  if (updateData.licenseExpiry) {
    driver.licenseExpiry = new Date(updateData.licenseExpiry);
  }

  // Handle bank account update
  if (updateData.bankAccount) {
    driver.bankAccount = {
      ...driver.bankAccount?.toObject(),
      ...updateData.bankAccount,
      verified: false, // Reset verification on update
    };
  }

  // Handle insurance update
  if (updateData.insurance) {
    driver.insurance = {
      ...driver.insurance?.toObject(),
      ...updateData.insurance,
      expiryDate: updateData.insurance.expiryDate
        ? new Date(updateData.insurance.expiryDate)
        : driver.insurance?.expiryDate,
    };
  }

  // Handle vehicle images
  if (updateData.vehicleImages && Array.isArray(updateData.vehicleImages)) {
    driver.vehicleImages = updateData.vehicleImages.map((img) => ({
      type: img.type,
      url: img.url,
      createdAt: new Date(),
    }));
  }

  // Handle availability schedule
  if (updateData.availability) {
    driver.availability = {
      ...driver.availability?.toObject(),
      ...updateData.availability,
    };
  }

  await driver.save();
  await driver.populate('user', 'name email phone profileImage role rating');
  await driver.populate('vehicleDetails.vehicleType');

  logger.info(`Driver profile updated for user ${userId}`);

  res.json({
    status: 'success',
    message: 'Driver profile updated successfully',
    data: {
      driver: formatDriverResponse(driver),
    },
  });
});

/**
 * Update driver/passenger location - PATCH /api/update/locations/drivers-passengers
 */
export const updateLocation = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const { latitude, longitude, address, heading, accuracy, capturedAt, ageMs } = req.body;

  if (!latitude || !longitude) {
    throw new ValidationError('Latitude and longitude are required');
  }

  // This is the busiest endpoint (every online driver, every few seconds), so keep its database work small.
  const user = req.user;

  // Update user location. Always ensure type: 'Point' is set for valid GeoJSON
  const saveUserLocation = () =>
    User.updateOne(
      { _id: userId },
      {
        $set: {
          currentLocation: {
            type: 'Point',
            coordinates: [longitude, latitude],
            address: address || user.currentLocation?.address || null,
            lastUpdated: new Date(),
          },
        },
      }
    );

  const driver =
    user.role === 'driver'
      ? await Driver.findOne({ user: userId }).select('user currentLocation').lean()
      : null;

  if (!driver) {
    await saveUserLocation();
  } else {
    const { updateDriverLocation, persistDriverLocationMongo } = await import('../services/locationService.js');
    // Never save a loaded driver document here: it holds the previous point and would write it back.
    const [, , , onTrip] = await Promise.all([
      saveUserLocation(),
      updateDriverLocation(driver._id, longitude, latitude, address || ''),
      persistDriverLocationMongo(driver._id, longitude, latitude, address || '', {
        accuracy,
        capturedAt,
        ageMs,
      }),
      Ride.exists({
        driver: driver._id,
        status: { $in: ['accepted', 'driver_en_route', 'arrived', 'in-progress'] },
      }),
    ]);

    // Everything below is about the current trip. Most drivers sending GPS are waiting for one.
    if (onTrip) {
      driver.currentLocation = {
        ...driver.currentLocation,
        coordinates: [Number(longitude), Number(latitude)],
        lastUpdated: new Date(),
      };

      const { updateDriverLocationForAcceptedRide } = await import('../services/rideMovementService.js');
      await updateDriverLocationForAcceptedRide(driver._id, { lat: latitude, lng: longitude });

      const { getSocketService } = await import('../services/socketService.js');
      const socketService = getSocketService();
      const activeRide = await Ride.findActiveRideForDriver(driver._id);
      if (socketService && activeRide) {
        await socketService.emitDriverLocationUpdate(activeRide, driver);
      }

      // ── Notify rider when approaching dropoff ────────────────────────────
      try {
        if (
          activeRide &&
          activeRide.status === 'in-progress' &&
          activeRide.dropoffLocation &&
          !activeRide.approachingDestinationNotified
        ) {
          const dropoffCoords =
            activeRide.dropoffLocation?.coordinates ||
            (activeRide.dropoffLocation?.long && activeRide.dropoffLocation?.lat
              ? [
                  parseFloat(activeRide.dropoffLocation.long),
                  parseFloat(activeRide.dropoffLocation.lat),
                ]
              : null);

          if (dropoffCoords) {
            const toRad = (deg) => (deg * Math.PI) / 180;
            const R = 6371000;
            const dLng = Number(longitude);
            const dLat = Number(latitude);
            const [pLng, pLat] = dropoffCoords;
            const dLatR = toRad(pLat - dLat);
            const dLngR = toRad(pLng - dLng);
            const a =
              Math.sin(dLatR / 2) ** 2 +
              Math.cos(toRad(dLat)) * Math.cos(toRad(pLat)) * Math.sin(dLngR / 2) ** 2;
            const distanceMeters = Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));

            if (distanceMeters <= 300) {
              activeRide.approachingDestinationNotified = true;
              await activeRide.save({ validateBeforeSave: false });

              const riderId = activeRide.rider?._id ?? activeRide.rider;
              void safeTrigger(`private-user-${String(riderId)}`, 'ride:approaching_destination', {
                rideId: activeRide._id.toString(),
                distanceMeters,
                message: "You're almost at your destination!",
              });
              void safeTrigger(`private.ride.${activeRide._id.toString()}`, 'ride:approaching_destination', {
                rideId: activeRide._id.toString(),
                distanceMeters,
                message: "You're almost at your destination!",
              });
            }
          }
        }
      } catch (err) {
        logger.warn(`approaching_destination notify skipped: ${err.message}`);
      }
      // ── End approaching dropoff notification ─────────────────────────────

      try {
        const { getPusherService } = await import('../services/pusherService.js');
        const pusherSvc = getPusherService();
        const headingNum =
          heading != null && heading !== '' && !Number.isNaN(Number(heading))
            ? Number(heading)
            : null;
        await pusherSvc.emitDriverLiveLocationToRider(
          driver._id,
          Number(latitude),
          Number(longitude),
          headingNum
        );
      } catch (err) {
        logger.warn(`Pusher driver-location-update skipped: ${err.message}`);
      }

      logger.debug(`Driver location updated for driver ${driver._id}`);
    }
  }

  res.json({
    status: 'success',
    message: 'Location updated successfully',
    data: {
      location: {
        latitude,
        longitude,
        address: address || null,
      },
    },
  });
});

/** GeoJSON-style [lng, lat]; both must be finite numbers. */
function hasValidLngLatCoordinates(coordinates) {
  return (
    Array.isArray(coordinates) &&
    coordinates.length === 2 &&
    Number.isFinite(Number(coordinates[0])) &&
    Number.isFinite(Number(coordinates[1]))
  );
}

function isDriverLocationRecordValid(driver) {
  return (
    driver &&
    driver.user &&
    driver.user._id &&
    driver.currentLocation &&
    hasValidLngLatCoordinates(driver.currentLocation.coordinates)
  );
}

function mapDriverToLocation(driver) {
  const coords = driver.currentLocation.coordinates;
  return {
    id: driver._id.toString(),
    type: 'driver',
    userId: driver.user._id.toString(),
    name: driver.user.name,
    phone: driver.user.phone,
    image: driver.user.profileImage,
    location: {
      latitude: Number(coords[1]),
      longitude: Number(coords[0]),
      address: driver.currentLocation.address,
      lastUpdated: driver.currentLocation.lastUpdated,
    },
    vehicle: driver.vehicleDetails,
  };
}

/**
 * Get driver/passenger locations - GET /api/locations/drivers-passengers
 */
export const getLocations = asyncHandler(async (req, res) => {
  const { type, rideId } = req.query;

  let locations = [];

  if (type === 'drivers' || !type) {
    const MAX_DRIVERS = 500;
    const locationFreshSince = new Date(Date.now() - (await getLocationMaxAgeMs()));
    const drivers = await Driver.find({
      isOnline: true,
      isAvailable: true,
      documentsVerified: true,
      verificationStatus: 'approved',
      'currentLocation.coordinates.0': { $ne: 0 },
      'currentLocation.coordinates.1': { $ne: 0 },
      ...realFixFreshnessClause(locationFreshSince),
    })
      .limit(MAX_DRIVERS)
      .populate('user', 'name phone profileImage')
      .select('currentLocation user vehicleDetails');

    const validDrivers = drivers.filter((driver) => {
      const ok = isDriverLocationRecordValid(driver);
      if (!ok) {
        logger.warn('getLocations: skipped driver with incomplete user or location data', {
          driverId: driver?._id != null ? String(driver._id) : 'unknown',
        });
      }
      return ok;
    });

    for (const driver of validDrivers) {
      const driverId = driver?._id != null ? String(driver._id) : 'unknown';
      try {
        locations.push(mapDriverToLocation(driver));
      } catch (err) {
        logger.warn('getLocations: skipped driver mapping error', {
          driverId,
          message: err?.message,
        });
      }
    }
  }

  if (type === 'passengers' && rideId) {
    // Name, phone and live position of a rider: only for the two people on the ride, and admins.
    if (!mongoose.isValidObjectId(rideId)) throw new ValidationError('Invalid ride ID');
    const ride = await Ride.findById(rideId).populate('rider', 'name phone profileImage currentLocation');
    if (!ride) throw new NotFoundError('Ride');
    if (!(await isRideParticipant(ride, req.user))) {
      throw new AuthorizationError('You are not part of this ride');
    }
    if (ride && ride.rider) {
      const rider = ride.rider;
      const riderId = rider?._id != null ? String(rider._id) : 'unknown';
      const loc = rider.currentLocation;
      const coords = loc?.coordinates;

      const passengerLocationValid =
        rider._id &&
        loc &&
        hasValidLngLatCoordinates(coords);

      if (!passengerLocationValid) {
        logger.warn('getLocations: skipped passenger with incomplete location data', {
          riderId,
          rideId: String(rideId),
        });
        locations = [];
      } else {
        try {
          locations = [
            {
              id: rider._id.toString(),
              type: 'passenger',
              name: rider.name,
              phone: rider.phone,
              image: rider.profileImage,
              location: {
                latitude: Number(coords[1]),
                longitude: Number(coords[0]),
                address: loc.address,
                lastUpdated: loc.lastUpdated,
              },
            },
          ];
        } catch (err) {
          logger.warn('getLocations: skipped passenger mapping error', {
            riderId,
            rideId: String(rideId),
            message: err?.message,
          });
          locations = [];
        }
      }
    }
  }

  res.json({
    status: 'success',
    data: {
      locations,
    },
  });
});

/**
 * Nearby driver count - GET /api/drivers/nearby-count?lat=&lng=&radiusKm=3
 */
export const getNearbyDriverCount = asyncHandler(async (req, res) => {
  const { lat, lng, radiusKm = 3 } = req.query;
  const latitude = parseFloat(lat);
  const longitude = parseFloat(lng);
  const radius = parseFloat(radiusKm) || 3;

  let count = 0;
  try {
    count = await Driver.countDocuments({
      isOnline: true,
      currentLocation: {
        $near: {
          $geometry: { type: 'Point', coordinates: [longitude, latitude] },
          $maxDistance: radius * 1000,
        },
      },
    });
  } catch (err) {
    // Geospatial query can fail if 2dsphere index is missing or data is invalid
    logger.warn(`Nearby count geo query failed, using fallback: ${err.message}`);
    count = await Driver.countDocuments({
      isOnline: true,
      currentLocation: { $exists: true, $ne: null },
    });
  }

  const capped = count > 10 ? '10+' : String(count);
  const label =
    count === 0
      ? 'No drivers nearby'
      : count === 1
        ? '1 driver nearby'
        : `${capped} drivers nearby`;

  return res.json({ count, label });
});

const utcDayKey = (d = new Date()) => d.toISOString().slice(0, 10);

function resetDriverDayStatsIfNeeded(driver) {
  const today = utcDayKey();
  if (!driver.statsDate) {
    driver.statsDate = today;
    return true;
  }
  if (driver.statsDate !== today) {
    driver.todayOnlineMs = 0;
    driver.statsDate = today;
    if (driver.onlineSessionStartedAt) {
      driver.onlineSessionStartedAt = new Date();
    }
    return true;
  }
  return false;
}

function startOfUtcWeek() {
  const d = new Date();
  const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = x.getUTCDay() || 7;
  if (day !== 1) x.setUTCDate(x.getUTCDate() - (day - 1));
  x.setUTCHours(0, 0, 0, 0);
  return x;
}

function startOfUtcMonth() {
  const d = new Date();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

async function sumRideEarningsSince(driverId, since) {
  const r = await Transaction.aggregate([
    { $match: { driverId, type: 'ride_earning', createdAt: { $gte: since } } },
    { $group: { _id: null, total: { $sum: '$amount' } } },
  ]);
  return Math.round(r[0]?.total || 0);
}

/**
 * Toggle driver availability - PATCH /api/driver/availability
 */
export const toggleAvailability = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const { isAvailable } = req.body;

  const driver = await Driver.findOne({ user: userId });
  if (!driver) {
    throw new NotFoundError('Driver profile');
  }

  // Check if driver is verified
  if (!driver.documentsVerified || driver.verificationStatus !== 'approved') {
    throw new ValidationError('Driver must be verified to go online');
  }

  // Commission-debt ceiling gate (disabled while DRIVER_COMMISSION_DEBT_CEILING
  // is 0). When enabled, a driver owing more than the ceiling cannot go online
  // until they settle their outstanding commission. Wired here so enabling is a
  // config change only.
  const goingOnline = isAvailable === true || isAvailable === 'true';
  if (goingOnline && COMMISSION_DEBT_CEILING > 0) {
    await getOrCreateWallet(driver._id);
    const walletForGate = await DriverWallet.findOne({ driverId: driver._id }).lean();
    if (isDriverOverCommissionCeiling(walletForGate?.commissionOwed)) {
      throw new ValidationError(
        `You owe ₦${Math.round(Number(walletForGate?.commissionOwed) || 0).toLocaleString()} in platform commission. Settle it to go back online.`
      );
    }
  }

  // Check if driver has active ride
  const activeRide = await Ride.findActiveRideForDriver(driver._id);
  if (activeRide && isAvailable === false) {
    // Can't go offline if there's an active ride
    throw new ConflictError('Cannot go offline with an active ride');
  }

  // Reject before any in-memory change so a 409 cannot flip isOnline.
  let goOnlineFix = null;
  if (goingOnline) {
    const attempt = readGoOnlineBody(req.body);
    if (attempt.rejected) {
      throw new ConflictError(LOCATION_REQUIRED_MESSAGE, { code: LOCATION_REQUIRED_CODE });
    }
    goOnlineFix = attempt.fix;
    if (!goOnlineFix) {
      const storedOk =
        !isZeroOrMissingCoordinates(driver.currentLocation?.coordinates) &&
        realFixIsFresh(driver.currentLocation?.lastRealFixAt);
      if (!storedOk) {
        throw new ConflictError(LOCATION_REQUIRED_MESSAGE, { code: LOCATION_REQUIRED_CODE });
      }
    }
  }

  const dayRolled = resetDriverDayStatsIfNeeded(driver);

  driver.isAvailable = isAvailable === true || isAvailable === 'true';

  if (driver.isAvailable) {
    driver.isOnline = true;
    driver.lastActiveAt = new Date();
    driver.todayOnlineMs = driver.todayOnlineMs || 0;
    if (!driver.onlineSessionStartedAt) {
      driver.onlineSessionStartedAt = new Date();
    }
    // A real client fix is stored with the online flag. Do not refresh
    // lastUpdated just because the toggle was tapped.
    if (goOnlineFix) {
      driver.currentLocation = {
        type: 'Point',
        coordinates: [goOnlineFix.lng, goOnlineFix.lat],
        address: driver.currentLocation?.address ?? null,
        lastUpdated: new Date(),
        lastRealFixAt: goOnlineFix.capturedAt,
      };
    }
  } else {
    if (driver.onlineSessionStartedAt) {
      const started = new Date(driver.onlineSessionStartedAt).getTime();
      driver.todayOnlineMs = (driver.todayOnlineMs || 0) + (Date.now() - started);
      driver.onlineSessionStartedAt = null;
    }
    if (!activeRide) {
      driver.isOnline = false;
    }
  }

  await driver.save();

  if (dayRolled) {
    logger.debug(`Driver ${driver._id} stats rolled to new UTC day`);
  }

  logger.info(`Driver availability toggled: ${driver.isAvailable} for driver ${driver._id}`);

  res.json({
    status: 'success',
    message: `Driver is now ${driver.isAvailable ? 'available' : 'unavailable'}`,
    data: {
      driver: {
        driver_id: driver._id.toString(),
        is_online: driver.isOnline,
        is_available: driver.isAvailable,
      },
    },
  });
});

/**
 * Get driver earnings - GET /api/driver/earnings
 */
export const getDriverEarnings = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const { period = 'all' } = req.query; // all, today, week, month

  const driver = await Driver.findOne({ user: userId });
  if (!driver) {
    // Return empty data instead of error if driver profile doesn't exist
    return res.json({
      status: 'success',
      data: {
        is_online: false,
        is_available: false,
        verification_status: 'pending',
        documents_verified: false,
        earned_today: 0,
        total_earnings: 0,
        time_online: formatOnlineDurationMs(0),
        wallet: {
          todayEarnings: 0,
          totalBalance: 0,
          availableBalance: 0,
          pendingBalance: 0,
          totalEarned: 0,
        },
        in_app_payment: 0,
        total_balance: '0',
        earnings: {
          total: 0,
          today: 0,
          thisWeek: 0,
          thisMonth: 0,
          period: 0,
          totalEarnedLifetime: 0,
          currency: 'NGN',
        },
        statistics: {
          totalRides: 0,
          rating: 0,
          acceptanceRate: 0,
          cancellationRate: 0,
        },
        recentRides: [],
        bank_account: null,
      },
    });
  }

  const rolled = resetDriverDayStatsIfNeeded(driver);
  if (rolled) {
    await driver.save();
  }

  await getOrCreateWallet(driver._id);
  await ensureWalletDayStats(driver._id);
  // Lazy safety net alongside the release cron: clear any overdue pending
  // credits so the dashboard always shows current balances. Best-effort —
  // a release failure must not break the earnings read.
  try {
    await releasePendingForDriver(driver._id);
  } catch (err) {
    logger.error(`releasePendingForDriver failed in earnings read for driver ${driver._id}: ${err.message}`);
  }
  const walletDoc = await DriverWallet.findOne({ driverId: driver._id }).lean();

  const earnedToday = Math.round(Number(walletDoc?.todayEarnings) || 0);
  const totalWalletBalance = Math.round(
    (Number(walletDoc?.availableBalance) || 0) + (Number(walletDoc?.pendingBalance) || 0)
  );
  const lifetimeEarned = Math.round(Number(walletDoc?.totalEarned) || 0);

  const [earningsWeek, earningsMonth] = await Promise.all([
    sumRideEarningsSince(driver._id, startOfUtcWeek()),
    sumRideEarningsSince(driver._id, startOfUtcMonth()),
  ]);

  let periodEarnings = lifetimeEarned;
  if (period === 'today') {
    periodEarnings = earnedToday;
  } else if (period === 'week') {
    periodEarnings = earningsWeek;
  } else if (period === 'month') {
    periodEarnings = earningsMonth;
  }

  let onlineMs = driver.todayOnlineMs || 0;
  if (driver.onlineSessionStartedAt) {
    onlineMs += Date.now() - new Date(driver.onlineSessionStartedAt).getTime();
  }
  const timeOnlineLabel = formatOnlineDurationMs(onlineMs);

  // Get recent transactions
  const recentRides = await Ride.find({
    driver: driver._id,
    status: 'completed',
    paymentStatus: 'completed',
  })
    .sort({ completedAt: -1 })
    .limit(10)
    .select('fare paymentStatus completedAt');

  res.json({
    status: 'success',
    data: {
      is_online: driver.isOnline,
      is_available: driver.isAvailable,
      verification_status: driver.verificationStatus || 'pending',
      documents_verified: !!driver.documentsVerified,
      earned_today: earnedToday,
      total_earnings: totalWalletBalance,
      time_online: timeOnlineLabel,
      wallet: {
        todayEarnings: earnedToday,
        totalBalance: totalWalletBalance,
        availableBalance: walletDoc?.availableBalance ?? 0,
        pendingBalance: walletDoc?.pendingBalance ?? 0,
        totalEarned: lifetimeEarned,
        commissionOwed: Math.round(Number(walletDoc?.commissionOwed) || 0),
        clawbackOwed: Math.round(Number(walletDoc?.clawbackOwed) || 0),
        withdrawableBalance: Math.round(getWithdrawableBalance(walletDoc)),
      },
      in_app_payment: earnedToday,
      total_balance: String(totalWalletBalance),
      commission_owed: Math.round(Number(walletDoc?.commissionOwed) || 0),
      clawback_owed: Math.round(Number(walletDoc?.clawbackOwed) || 0),
      withdrawable_balance: Math.round(getWithdrawableBalance(walletDoc)),
      earnings: {
        total: totalWalletBalance,
        today: earnedToday,
        thisWeek: earningsWeek,
        thisMonth: earningsMonth,
        period: periodEarnings,
        totalEarnedLifetime: lifetimeEarned,
        currency: 'NGN',
      },
      statistics: {
        totalRides: driver.totalRides,
        rating: driver.rating,
        acceptanceRate: driver.acceptanceRate,
        cancellationRate: driver.cancellationRate,
      },
      recentRides: recentRides.map((ride) => ({
        ride_id: ride._id.toString(),
        fare: ride.fare.totalFare,
        payment_status: ride.paymentStatus,
        completed_at: ride.completedAt,
      })),
      // Bank details for withdrawal UI (mobile expects driver_* keys)
      driver_bank_name: driver.bankAccount?.bankName || null,
      driver_account_number: driver.bankAccount?.accountNumber || null,
      driver_account_name: driver.bankAccount?.accountName || null,
      bank_account: driver.bankAccount || null,
    },
  });
});

/**
 * List my withdrawals - GET /api/driver/withdrawals
 */
export const getMyWithdrawals = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const { page = 1, limit = 20 } = req.query;
  const skip = (parseInt(page, 10) - 1) * parseInt(limit, 10);

  const filter = {
    user: userId,
    amount: { $lt: 0 },
    'metadata.type': 'withdrawal',
  };

  const [withdrawals, total] = await Promise.all([
    Payment.find(filter).sort({ createdAt: -1 }).skip(skip).limit(parseInt(limit, 10)).lean(),
    Payment.countDocuments(filter),
  ]);

  res.json({
    status: 'success',
    data: {
      withdrawals: withdrawals.map((p) => ({
        withdrawal_id: p._id.toString(),
        amount: Math.abs(p.amount),
        status: p.status,
        created_at: p.createdAt,
        completed_at: p.paidAt || null,
        bank_name: (p.metadata && typeof p.metadata.get === 'function' ? p.metadata.get('bankName') : p.metadata?.bankName) || null,
        account_number: (p.metadata && typeof p.metadata.get === 'function' ? p.metadata.get('accountNumber') : p.metadata?.accountNumber) || null,
      })),
      pagination: {
        page: parseInt(page, 10),
        limit: parseInt(limit, 10),
        total,
        pages: Math.ceil(total / parseInt(limit, 10)) || 1,
      },
    },
  });
});

/**
 * Get driver account setup status - GET /api/driver/setup-status
 * Returns completeness %, verification status, rejection reason, and steps to complete.
 */
export const getDriverSetupStatus = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const driver = await Driver.findOne({ user: userId })
    .populate('user', 'name phone')
    .populate('vehicleDetails.vehicleType');

  if (!driver) {
    return res.json({
      status: 'success',
      data: {
        has_driver_profile: false,
        completeness_percent: 0,
        verification_status: 'pending',
        rejection_reason: null,
        steps: [],
        action_message: null,
      },
    });
  }

  // The mobile onboarding form captures exactly four images per driver:
  //   1. Driver's license photo  → DriverKyc.licenseImageUrl
  //   2. Government ID card       → DriverKyc.idImageUrl
  //   3. Driver selfie/portrait   → DriverKyc.selfieUrl
  //   4. Vehicle photo            → Driver.vehicleImages[] (any entry)
  // Setup completeness is now measured against these four images instead
  // of the previous five-angle vehicle requirement (front/back/side/
  // interior/license), which the registration flow never collected and
  // which therefore left every newly-registered driver stuck below 100%.
  const driverKyc = await DriverKyc.findOne({ userId });
  const isRealUrl = (v) => typeof v === 'string' && v.trim() !== '' && v !== 'pending';

  const vehicleImages = Array.isArray(driver.vehicleImages) ? driver.vehicleImages : [];
  const hasAnyVehicleImage = vehicleImages.some((img) => isRealUrl(img?.url));

  const licenseOk = !!(driver.licenseNumber && driver.licenseExpiry);
  const vehicleDetailsOk = !!(
    driver.vehicleDetails?.make &&
    driver.vehicleDetails?.model &&
    driver.vehicleDetails?.plateNumber &&
    driver.vehicleDetails?.vehicleType
  );
  const hasLicenseImage = isRealUrl(driverKyc?.licenseImageUrl);
  const hasIdCardImage = isRealUrl(driverKyc?.idImageUrl);
  const hasSelfie = isRealUrl(driverKyc?.selfieUrl);
  const onboardingPhotosOk =
    hasLicenseImage && hasIdCardImage && hasSelfie && hasAnyVehicleImage;

  const missingPhotos = [];
  if (!hasLicenseImage) missingPhotos.push('driver license photo');
  if (!hasIdCardImage) missingPhotos.push('ID card photo');
  if (!hasSelfie) missingPhotos.push('driver photo');
  if (!hasAnyVehicleImage) missingPhotos.push('vehicle photo');

  const bankOk = !!(
    driver.bankAccount?.accountNumber &&
    driver.bankAccount?.bankName
  );

  const steps = [
    {
      id: 'license',
      label: 'Driver license',
      description: 'Valid license number and expiry date',
      completed: licenseOk,
      action_required: licenseOk ? null : 'Add or update your driver license number and expiry in your driver profile.',
    },
    {
      id: 'vehicle_details',
      label: 'Vehicle details',
      description: 'Make, model, plate number, and vehicle type',
      completed: vehicleDetailsOk,
      action_required: vehicleDetailsOk ? null : 'Complete vehicle details (make, model, plate number, vehicle type) in your driver profile.',
    },
    {
      id: 'onboarding_photos',
      label: 'Verification photos',
      description: 'Driver license, ID card, driver photo, and vehicle photo',
      completed: onboardingPhotosOk,
      action_required: onboardingPhotosOk
        ? null
        : `Upload your ${missingPhotos.join(', ')} so an admin can verify your account.`,
    },
    {
      id: 'bank_account',
      label: 'Bank account',
      description: 'For receiving withdrawals',
      completed: bankOk,
      action_required: bankOk ? null : 'Add your bank account (account number and bank name) in your driver profile to receive withdrawals.',
    },
  ];

  const completedCount = steps.filter((s) => s.completed).length;
  const completenessPercent = steps.length ? Math.round((completedCount / steps.length) * 100) : 0;

  let actionMessage = null;
  if (driver.verificationStatus === 'rejected' && driver.rejectionReason) {
    actionMessage = 'Your account was not approved. Please address the reason below and update your profile. You may need to re-upload documents or correct details. After updating, contact support or wait for re-review.';
  } else if (completenessPercent < 100) {
    actionMessage = 'Complete all steps below to submit your account for verification.';
  } else if (driver.verificationStatus === 'pending') {
    actionMessage = 'Your profile is complete and under review. You will be notified once approved.';
  }

  res.json({
    status: 'success',
    data: {
      has_driver_profile: true,
      completeness_percent: completenessPercent,
      verification_status: driver.verificationStatus,
      rejection_reason: driver.rejectionReason || null,
      steps,
      action_message: actionMessage,
    },
  });
});

/**
 * Get driver challenges (gamified tasks) - GET /api/driver/challenges
 */
export const getDriverChallenges = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const driver = await Driver.findOne({ user: userId });
  if (!driver) {
    return res.json({
      status: 'success',
      data: { challenges: [] },
    });
  }
  const { getChallengesForDriver } = await import('../services/driverTaskService.js');
  const challenges = await getChallengesForDriver(driver._id);
  res.json({
    status: 'success',
    data: { challenges },
  });
});

/**
 * Get pending rides for driver - GET /api/driver/rides/pending
 */
export const getPendingRides = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const { page = 1, limit = 20 } = req.query;

  const driver = await Driver.findOne({ user: userId });
  if (!driver) {
    // Return empty data instead of error if driver profile doesn't exist
    return res.json({
      status: 'success',
      data: {
        rides: [],
        pagination: {
          page: parseInt(page),
          limit: parseInt(limit),
          total: 0,
          pages: 0,
        },
      },
    });
  }

  const skip = (page - 1) * limit;

  // Only rides this driver has an active offer for (Bolt-style sequential dispatch).
  const now = new Date();
  const pendingOffers = await RideOffer.find({
    driver_id: driver._id,
    status: 'pending',
    expires_at: { $gt: now },
  })
    .select('ride_id')
    .sort({ created_at: -1 })
    .skip(skip)
    .limit(parseInt(limit))
    .lean();

  const offerRideIds = pendingOffers.map((o) => o.ride_id).filter(Boolean);
  const total = await RideOffer.countDocuments({
    driver_id: driver._id,
    status: 'pending',
    expires_at: { $gt: now },
  });

  const rides =
    offerRideIds.length === 0
      ? []
      : await Ride.find({
          _id: { $in: offerRideIds },
          status: { $in: ['searching', 'requested'] },
          driver: null,
        })
          .populate('rider', 'name phone profileImage rating')
          .populate('vehicleType');

  res.json({
    status: 'success',
    data: {
      rides: rides.map((ride) => formatRideForDriver(ride)),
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
 * Get this driver's active pending offer (Bolt-style sequential dispatch).
 * GET /api/driver/rides/current-offer
 */
export const getCurrentRideOffer = asyncHandler(async (req, res) => {
  const userId = req.user._id;

  const driver = await Driver.findOne({ user: userId }).select('_id').lean();
  if (!driver) {
    return res.json({ status: 'success', data: { ride: null } });
  }

  const activeRide = await Ride.findActiveRideForDriver(driver._id);
  if (activeRide) {
    return res.json({ status: 'success', data: { ride: null } });
  }

  const offer = await RideOffer.findOne({
    driver_id: driver._id,
    status: 'pending',
    expires_at: { $gt: new Date() },
  }).sort({ created_at: -1 });

  if (!offer) {
    return res.json({ status: 'success', data: { ride: null } });
  }

  const ride = await Ride.findById(offer.ride_id)
    .populate('rider', 'name phone profileImage rating')
    .populate('vehicleType');

  if (!ride || ride.driver || !['searching', 'requested'].includes(ride.status)) {
    return res.json({ status: 'success', data: { ride: null } });
  }

  const expiresSec = Math.max(
    1,
    Math.ceil((offer.expires_at.getTime() - Date.now()) / 1000)
  );

  return res.json({
    status: 'success',
    data: {
      ride: {
        ...formatRideForDriver(ride),
        offer_id: offer._id.toString(),
        accepted_by_driver: false,
        is_ride_started: false,
        drop_off_completed: false,
        offer_expires_in: expiresSec,
      },
    },
  });
});

/**
 * ACK ride offer received (client confirms socket/push delivery) — POST /api/driver/rides/ack-request
 */
export const ackRideOffer = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const { rideId } = req.body;
  const driver = await Driver.findOne({ user: userId });
  if (!driver) {
    throw new NotFoundError('Driver profile');
  }
  const deliveredAt = new Date();
  const result = await Ride.updateOne(
    {
      _id: rideId,
      offerTracking: { $elemMatch: { driver: driver._id } },
    },
    { $set: { 'offerTracking.$[elem].deliveredAt': deliveredAt } },
    { arrayFilters: [{ 'elem.driver': driver._id }] }
  );
  if (result.matchedCount === 0) {
    return res.json({
      status: 'success',
      data: { acknowledged: false, reason: 'no_matching_offer' },
    });
  }
  logger.info(`Ride offer ACK: ride ${rideId} driver ${driver._id} delivered_at=${deliveredAt.toISOString()}`);
  res.json({
    status: 'success',
    data: { acknowledged: true, delivered_at: deliveredAt.toISOString() },
  });
});

/**
 * Accept ride - POST /api/driver/rides/accept
 */
export const acceptRide = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const { offerId, rideId: bodyRideId } = req.body;

  if (!offerId && !bodyRideId) {
    throw new ValidationError('offerId or rideId is required');
  }

  const driver = await Driver.findOne({ user: userId });
  if (!driver) {
    throw new NotFoundError('Driver profile');
  }

  // Check if driver is available
  if (!driver.isAvailable || !driver.isOnline) {
    throw new ValidationError('Driver must be online and available to accept rides');
  }

  // Check if driver has active ride
  const activeRide = await Ride.findActiveRideForDriver(driver._id);
  if (activeRide) {
    // Idempotency: if this is a retry for the same ride (already accepted), return success.
    const targetRideId = bodyRideId ?? null;
    if (targetRideId && activeRide._id.toString() === targetRideId) {
      logger.info(`acceptRide idempotent (active ride match): driver=${driver._id} ride=${activeRide._id}`);
      return res.json({
        status: 'success',
        message: 'Ride accepted',
        data: { ride: formatDriverRideResponse(activeRide) },
      });
    }
    throw new ConflictError('Driver already has an active ride');
  }

  const acceptedAt = new Date();

  // Offer-based lock: atomic accept using a DB transaction to ensure only one driver wins.
  const session = await mongoose.startSession();
  session.startTransaction();
  let ride;
  try {
    // Prefer offerId for direct lookup; fall back to rideId+driverId when client
    // doesn't have the offer_id (e.g. push notification opened stale ride data).
    const offer = offerId
      ? await RideOffer.findById(offerId).session(session)
      : await RideOffer.findOne({
          ride_id: bodyRideId,
          driver_id: driver._id,
          status: 'pending',
        }).session(session);

    if (!offer) {
      await session.abortTransaction();
      session.endSession();
      throw new NotFoundError('Offer');
    }

    if (offer.driver_id.toString() !== driver._id.toString()) {
      await session.abortTransaction();
      session.endSession();
      throw new ConflictError('You are not authorized to accept this offer');
    }

    if (offer.status !== 'pending') {
      await session.abortTransaction();
      session.endSession();
      // Idempotency: if this driver's offer was already accepted, find their ride and return success.
      if (offer.status === 'accepted') {
        const existingRide = await Ride.findOne({ _id: offer.ride_id, driver: driver._id })
          .populate('rider', 'name phone profileImage rating')
          .populate('vehicleType');
        if (existingRide) {
          logger.info(`acceptRide idempotent (offer accepted): driver=${driver._id} ride=${existingRide._id}`);
          return res.json({
            status: 'success',
            message: 'Ride accepted',
            data: { ride: formatDriverRideResponse(existingRide) },
          });
        }
      }
      throw new ConflictError('Offer already used');
    }

    if (Date.now() > new Date(offer.expires_at).getTime()) {
      offer.status = 'expired';
      offer.expired_at = new Date();
      await offer.save({ session });
      await session.commitTransaction();
      session.endSession();
      throw new ConflictError('Offer expired');
    }

    // Lock the ride (only if still in matching and unassigned).
    ride = await Ride.findOneAndUpdate(
      { _id: offer.ride_id, status: { $in: ['searching', 'requested', 'scheduled'] }, driver: null },
      {
        $set: {
          driver: driver._id,
          status: 'accepted',
          acceptedAt,
          acceptedByDriver: true,
        },
        $push: {
          statusHistory: {
            status: 'accepted',
            timestamp: acceptedAt,
            note: `Accepted by driver ${driver._id} via offer ${offer._id}`,
          },
        },
      },
      { new: true, session }
    );

    if (!ride) {
      offer.status = 'expired';
      offer.expired_at = new Date();
      await offer.save({ session });
      await session.commitTransaction();
      session.endSession();
      // Idempotency: ride might already be assigned to this driver from a previous request.
      const takenRide = await Ride.findOne({ _id: offer.ride_id, driver: driver._id })
        .populate('rider', 'name phone profileImage rating')
        .populate('vehicleType');
      if (takenRide) {
        logger.info(`acceptRide idempotent (ride already taken by self): driver=${driver._id} ride=${takenRide._id}`);
        return res.json({
          status: 'success',
          message: 'Ride accepted',
          data: { ride: formatDriverRideResponse(takenRide) },
        });
      }
      throw new ConflictError('Ride already taken');
    }

    // Mark winning offer accepted.
    offer.status = 'accepted';
    offer.accepted_at = acceptedAt;
    await offer.save({ session });

    // Expire all other pending offers for this ride.
    await RideOffer.updateMany(
      { ride_id: ride._id, status: 'pending', _id: { $ne: offer._id } },
      { $set: { status: 'expired', expired_at: new Date() } },
      { session }
    );

    await session.commitTransaction();
    session.endSession();
  } catch (e) {
    try {
      await session.abortTransaction();
    } catch {}
    session.endSession();
    throw e;
  }

  logger.info(`offer_accepted: offer=${offerId ?? bodyRideId + '(by_rideId)'} ride=${ride._id} driver=${driver._id}`);

  logRideLifecycle(logger, ride, { event: 'driver_accept', driverUserId: userId.toString() });

  await ride.populate('rider', 'name phone profileImage rating deviceToken');
  await ride.populate('vehicleType');

  // Rider notifications: driver accepted + locked fare
  try {
    const { sendToUser } = await import('../services/notificationService.js');
    const driverUser = await User.findById(userId).select('name').lean();
    const driverName = driverUser?.name || 'Your driver';
    const fareAmount = Math.round(amountDueOf(ride));
    const fareLabel = fareAmount.toLocaleString();

    await sendToUser(ride.rider._id, 'rider', {
      title: 'Driver on the way!',
      message: `${driverName} has accepted your ride and is heading to you.`,
      type: 'alert',
      priority: 'high',
      screen: 'ride',
      ride_id: ride._id,
      action_type: 'navigate',
      action_payload: { screen: 'ActiveRide', rideId: ride._id.toString() },
      event_key: 'ride_accepted',
      data: { subType: 'ride_accepted', rideId: ride._id.toString() },
    });

    await sendToUser(ride.rider._id, 'rider', {
      title: 'Your fare is locked',
      message: `Your total of ₦${fareLabel} is fixed in the app. No cash needed at pickup.`,
      type: 'banner',
      priority: 'normal',
      screen: 'ride',
      duration_ms: 8000,
      ride_id: ride._id,
      event_key: 'fare_locked',
      data: { subType: 'fare_locked', rideId: ride._id.toString() },
    });
  } catch (err) {
    logger.error(`Ride accepted notification failed: ${err.message}`);
  }

  // Make driver unavailable temporarily. The ride is already theirs, so (as in startRide) no whole-profile save().
  driver.isAvailable = false;
  await Driver.updateOne({ _id: driver._id }, { $set: { isAvailable: false } });

  await driver.populate('user', 'name phone profileImage rating');
  await ride.populate({
    path: 'driver',
    populate: { path: 'user', select: 'name phone profileImage rating' },
  });

  // Send real-time notification to rider via Socket.io
  const { getSocketService } = await import('../services/socketService.js');
  const socketService = getSocketService();
  if (socketService) {
    socketService.emitRideAccepted(ride, driver);
    socketService.emitRideStatusUpdate(ride, 'accepted', driver);
  }

  // Also emit Pusher ride status so rider apps (that rely on Pusher) update immediately.
  try {
    const { getPusherService } = await import('../services/pusherService.js');
    const pusherSvc = getPusherService();
    if (pusherSvc) {
      pusherSvc.emitRideStatusUpdate(ride, 'accepted', driver);
    }
  } catch (err) {
    logger.warn(`Pusher ride.status emit failed (accepted): ${err?.message || err}`);
  }

  // Update driver acceptance rate
  try {
    const { updateDriverAcceptanceRate } = await import('../services/driverStatisticsService.js');
    await updateDriverAcceptanceRate(driver._id);
  } catch (error) {
    logger.error(`Failed to update driver acceptance rate: ${error.message}`);
    // Don't fail ride acceptance if statistics update fails
  }

  logger.info(`Ride ${ride._id} accepted by driver ${driver._id}`);

  res.json({
    status: 'success',
    message: 'Ride accepted successfully',
    data: {
      ride: formatRideForDriver(ride),
    },
  });
});

/**
 * Reject/Cancel ride by driver - POST /api/driver/rides/cancel
 */
export const rejectRide = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const { rideId, reason } = req.body;

  const driver = await Driver.findOne({ user: userId });
  if (!driver) {
    throw new NotFoundError('Driver profile');
  }

  const ride = await Ride.findById(rideId);
  if (!ride) {
    throw new NotFoundError('Ride');
  }

  // Pre-acceptance branch (Bolt/Uber-style "Decline" on a pending offer):
  // the ride has not been assigned yet but this driver has an active offer.
  // Mark the offer rejected and, if no other drivers are still considering,
  // immediately roll the ride forward to the next batch instead of waiting
  // out the 60s offer window.
  if (!ride.driver) {
    const pendingOffer = await RideOffer.findOne({
      ride_id: ride._id,
      driver_id: driver._id,
      status: 'pending',
    });

    if (!pendingOffer) {
      // No active offer for this driver — nothing for them to reject.
      throw new ValidationError('You have no pending offer for this ride');
    }

    pendingOffer.status = 'rejected';
    pendingOffer.rejected_at = new Date();
    await pendingOffer.save();

    logger.info(
      `offer_rejected: ride=${ride._id} driver=${driver._id} offer=${pendingOffer._id}`
    );

    // Update driver cancellation rate (declining counts toward it).
    try {
      const { updateDriverCancellationRate } = await import(
        '../services/driverStatisticsService.js'
      );
      await updateDriverCancellationRate(driver._id);
    } catch (statErr) {
      logger.error(
        `Failed to update driver cancellation rate: ${statErr.message}`
      );
    }

    // If any other drivers still have pending offers, let the existing
    // dispatchRide timeout play out — we don't want to undercut a parallel
    // accept that's mid-flight.
    const remainingPending = await RideOffer.countDocuments({
      ride_id: ride._id,
      status: 'pending',
    });

    if (
      remainingPending === 0 &&
      ['searching', 'requested'].includes(ride.status) &&
      !ride.isScheduled
    ) {
      // Fast-path: reach the next driver immediately. We exclude everyone
      // who's already been offered (preferred driver included) via
      // notifiedDriverIds so we don't loop back to the same person.
      setImmediate(() => {
        (async () => {
          try {
            const fresh = await Ride.findById(ride._id)
              .populate('rider', 'name phone profileImage rating deviceToken')
              .populate('vehicleType');
            if (!fresh || fresh.driver) return;
            if (!['searching', 'requested'].includes(fresh.status)) return;

            const excludeIds = (fresh.notifiedDriverIds || []).map((id) =>
              id.toString()
            );
            const next = await rideMatchingService.findAndMatchDrivers(
              fresh,
              10,
              5,
              excludeIds
            );
            if (next.length > 0) {
              logger.info(
                `rejectRide fast-path: rolling ride ${fresh._id} to ${next.length} fresh driver(s) ` +
                  `after decline by ${driver._id}`
              );
              await dispatchRide(fresh, next);
            } else {
              logger.info(
                `rejectRide fast-path: no fresh drivers after decline for ride ${fresh._id}`
              );
              await cancelUnacceptedRide(fresh._id);
            }
          } catch (e) {
            logger.error(
              `rejectRide fast-path failed for ride ${ride._id}: ${e.message}`
            );
          }
        })();
      });
    }

    return res.json({
      status: 'success',
      message: 'Ride declined',
      data: { rideId: ride._id.toString(), offerId: pendingOffer._id.toString() },
    });
  }

  // Check if driver is assigned to this ride
  if (String(ride.driver) !== String(driver._id)) {
    throw new ValidationError('You are not assigned to this ride');
  }

  // Check if ride can be cancelled
  if (['completed', 'cancelled'].includes(ride.status)) {
    throw new ValidationError('Ride cannot be cancelled');
  }

  // After the driver has arrived, a scheduled bail is a real cancellation.
  if (ride.isScheduled && ride.status === 'arrived') {
    const riderId = ride.rider?._id ?? ride.rider;
    const fareAmount = ride.fare?.totalFare ?? 0;
    const hasWalletHold = await UserWalletTransaction.findOne({
      idempotencyKey: `hold:${ride._id}`,
      type: 'hold',
    })
      .select('_id')
      .lean();
    const ps = String(ride.paymentStatus || '').toLowerCase();
    const isEscrow =
      String(ride.paymentMethod || '').toLowerCase() === 'wallet' &&
      (['held', 'charged'].includes(ps) || !!hasWalletHold);
    if (isEscrow && (fareAmount > 0 || !!hasWalletHold)) {
      try {
        const { processCancellation } = await import('../services/escrowWalletService.js');
        await processCancellation(ride._id, riderId, null, fareAmount, 'driverCancel');
        logger.info(`Escrow released for driver-cancelled scheduled ride ${ride._id}`);
      } catch (escrowErr) {
        logger.error(
          `Escrow release failed for scheduled driver-cancelled ride ${ride._id}: ${escrowErr.message}`
        );
      }
    }
    await ride.cancelRide('driver', reason || 'Driver cancelled scheduled booking', 0, 'driverCancel');
    await ride.populate('rider', 'name phone profileImage rating deviceToken');
    const { restoreDriverAvailabilityAfterTrip } = await import('../services/driverAvailabilityService.js');
    await restoreDriverAvailabilityAfterTrip(driver);

    try {
      const { sendToUser } = await import('../services/notificationService.js');
      await sendToUser(ride.rider, 'rider', {
        title: 'Scheduled ride cancelled',
        message: 'Your driver cancelled this scheduled booking.',
        type: 'alert',
        priority: 'high',
        screen: 'home',
        ride_id: ride._id,
        event_key: 'ride_cancelled_by_driver',
        data: { subType: 'driver_cancelled', rideId: ride._id.toString() },
      });
    } catch (err) {
      logger.error(`Scheduled driver cancel notification failed: ${err.message}`);
    }

    try {
      const { getSocketService } = await import('../services/socketService.js');
      const socketService = getSocketService();
      if (socketService) {
        await socketService.emitRideCancelled(
          ride,
          'driver',
          reason || 'Driver cancelled scheduled booking'
        );
      }
    } catch (emitErr) {
      logger.warn(`Scheduled cancel realtime emit failed: ${emitErr.message}`);
    }

    try {
      const { updateDriverCancellationRate } = await import('../services/driverStatisticsService.js');
      await updateDriverCancellationRate(driver._id);
    } catch (error) {
      logger.error(`Failed to update driver cancellation rate: ${error.message}`);
    }

    logger.info(`Scheduled ride ${rideId} cancelled by driver ${driver._id} after arrival`);

    return res.json({
      status: 'success',
      message: 'Scheduled booking cancelled successfully',
      data: {
        ride: formatRideForDriver(ride),
      },
    });
  }

  // Assigned scheduled booking before arrival: unassign and rematch. Keep any
  // wallet hold — processCancellation is per-ride and would block later settle.
  if (
    ride.isScheduled &&
    ['accepted', 'driver_en_route', 'scheduled'].includes(ride.status)
  ) {
    const inDispatchWindow = isScheduledRideInDispatchWindow(ride.scheduledAt);
    const overdue = isScheduledRideOverdue(ride.scheduledAt);
    const resetStatus = inDispatchWindow ? 'searching' : 'scheduled';
    const preferredIsCancellingDriver =
      ride.preferredDriver && String(ride.preferredDriver) === String(driver._id);

    await RideOffer.deleteMany({
      ride_id: ride._id,
      driver_id: { $ne: driver._id },
    });
    await RideOffer.updateMany(
      { ride_id: ride._id, driver_id: driver._id, status: { $ne: 'rejected' } },
      { $set: { status: 'rejected', rejected_at: new Date() } }
    );

    ride.driver = null;
    ride.status = resetStatus;
    ride.acceptedByDriver = false;
    ride.acceptedAt = null;
    ride.attempts = 0;
    ride.notifiedDriverIds = [driver._id];
    if (preferredIsCancellingDriver) {
      ride.preferredDriver = null;
    }
    ride.statusHistory.push({
      status: resetStatus,
      timestamp: new Date(),
      note: `Driver ${driver._id} cancelled scheduled booking: ${reason || 'No reason provided'}`,
    });
    await ride.save();

    const { releaseDriverFromBooking } = await import('../services/driverAvailabilityService.js');
    await releaseDriverFromBooking(driver._id, ride);

    await ride.populate('rider', 'name phone profileImage rating deviceToken');
    await ride.populate('vehicleType');

    if (inDispatchWindow) {
      const excludeIds = [driver._id.toString()];
      setImmediate(() => {
        offerUnassignedScheduledRide(ride._id, {
          excludeDriverIds: excludeIds,
          overdue,
        }).catch((err) =>
          logger.error(
            `Scheduled rematch after driver cancel failed for ${ride._id}: ${err.message}`
          )
        );
      });
    }

    try {
      const { sendToUser } = await import('../services/notificationService.js');
      await sendToUser(ride.rider, 'rider', {
        title: 'Finding you another driver',
        message:
          'Your driver cancelled — we\'re finding you another driver.',
        type: 'alert',
        priority: 'high',
        screen: 'home',
        ride_id: ride._id,
        event_key: 'scheduled_finding_driver',
        data: { subType: 'finding_new_driver', rideId: ride._id.toString() },
      });
    } catch (err) {
      logger.error(`Scheduled rematch notification failed: ${err.message}`);
    }

    try {
      const { getSocketService } = await import('../services/socketService.js');
      const socketService = getSocketService();
      if (socketService) {
        await socketService.emitRideStatusUpdate(ride, resetStatus, null);
        // In-window rematch uses searching so the rider app's existing
        // driver-cancel handler keeps the booking and shows "finding another driver".
        // Far-out stays `scheduled` — do not emit a terminal cancel.
        if (inDispatchWindow) {
          await socketService.emitRideCancelled(
            ride,
            'driver',
            reason || 'Driver cancelled'
          );
        }
      }
    } catch (emitErr) {
      logger.warn(`Scheduled rematch realtime emit failed: ${emitErr.message}`);
    }

    try {
      const { updateDriverCancellationRate } = await import('../services/driverStatisticsService.js');
      await updateDriverCancellationRate(driver._id);
    } catch (error) {
      logger.error(`Failed to update driver cancellation rate: ${error.message}`);
    }

    logger.info(
      `Scheduled ride ${rideId} unassigned after driver ${driver._id} cancel ` +
        `(status=${resetStatus}, inWindow=${inDispatchWindow})`
    );

    return res.json({
      status: 'success',
      message: inDispatchWindow
        ? 'Booking released. Finding another driver.'
        : 'Booking released. We will assign another driver before pickup.',
      data: {
        ride: formatRideForDriver(ride),
      },
    });
  }

  // If ride is assigned but trip not started, driver can bail — return ride to matching pool
  if (ride.status === 'accepted' || ride.status === 'driver_en_route') {
    try {
      const riderId = ride.rider?._id ?? ride.rider;
      const fareAmount = ride.fare?.totalFare ?? 0;
      if (riderId && String(ride.paymentMethod || '').toLowerCase() === 'wallet') {
        const hasHold = await UserWalletTransaction.findOne({
          idempotencyKey: `hold:${ride._id}`,
          type: 'hold',
        }).lean();
        if (hasHold) {
          const { processCancellation } = await import('../services/escrowWalletService.js');
          await processCancellation(ride._id, riderId, null, fareAmount, 'driverCancel');
          logger.info(`Escrow released for driver-rejected ride ${ride._id}`);
        }
      }
    } catch (escrowErr) {
      logger.error(`Escrow release failed for driver-rejected ride ${ride._id}: ${escrowErr.message}`);
    }
    ride.paymentStatus = 'pending';
    ride.driver = null;
    ride.status = 'searching';
    ride.acceptedByDriver = false;
    ride.acceptedAt = null;
    ride.statusHistory.push({
      status: 'searching',
      timestamp: new Date(),
      note: `Rejected by driver: ${reason || 'No reason provided'}`,
    });

    const { restoreDriverAvailabilityAfterTrip } = await import('../services/driverAvailabilityService.js');
    await restoreDriverAvailabilityAfterTrip(driver);
  } else {
    // If ride is in progress, cancel it
    await ride.cancelRide('driver', reason, 0);
    const { restoreDriverAvailabilityAfterTrip } = await import('../services/driverAvailabilityService.js');
    await restoreDriverAvailabilityAfterTrip(driver);
  }

  await ride.save();

  if (ride.status === 'searching') {
    setImmediate(() => {
      (async () => {
        try {
          const rideDoc = await Ride.findById(ride._id)
            .populate('rider', 'name phone profileImage rating deviceToken')
            .populate('vehicleType');
          if (!rideDoc) return;
          // Drivers already asked cannot be offered this ride again, so look past them.
          const matchedDrivers = await rideMatchingService.findAndMatchDrivers(
            rideDoc,
            10,
            5,
            rideDoc.notifiedDriverIds
          );
          if (matchedDrivers.length > 0) {
          await dispatchRide(rideDoc, matchedDrivers);
          } else {
            await cancelUnacceptedRide(rideDoc._id);
            const after = await Ride.findById(ride._id).populate('rider');
            if (after) await notifyNoDriverFound(after);
          }
        } catch (error) {
          logger.error(`Re-offer after driver reject failed: ${error.message}`);
        }
      })();
    });
  }

  try {
    const { sendToUser } = await import('../services/notificationService.js');
    const rematching = ride.status === 'searching';
    await sendToUser(ride.rider, 'rider', {
      title: 'Driver cancelled',
      message: rematching
        ? 'Your driver cancelled the ride. We are finding you a new driver.'
        : 'Your driver cancelled the ride.',
      type: 'alert',
      priority: 'high',
      screen: 'home',
      ride_id: ride._id,
      event_key: 'ride_cancelled_by_driver',
      data: { subType: 'driver_cancelled', rideId: ride._id.toString() },
    });
  } catch (err) {
    logger.error(`Ride rejected notification failed: ${err.message}`);
  }

  try {
    await ride.populate('rider', 'name phone profileImage rating deviceToken');
    const { getSocketService } = await import('../services/socketService.js');
    const socketService = getSocketService();
    if (socketService) {
      await socketService.emitRideCancelled(
        ride,
        'driver',
        reason || 'Driver cancelled'
      );
    }
  } catch (emitErr) {
    logger.warn(`Realtime cancel emit failed for ride ${rideId}: ${emitErr.message}`);
  }

  // Update driver cancellation rate
  try {
    const { updateDriverCancellationRate } = await import('../services/driverStatisticsService.js');
    await updateDriverCancellationRate(driver._id);
  } catch (error) {
    logger.error(`Failed to update driver cancellation rate: ${error.message}`);
    // Don't fail ride rejection if statistics update fails
  }

  logger.info(`Ride ${rideId} rejected by driver ${driver._id}`);

  res.json({
    status: 'success',
    message: 'Ride rejected successfully',
    data: {
      ride: formatRideForDriver(ride),
    },
  });
});

/**
 * Mark arrived at pickup - POST /api/driver/rides/arrived
 * Validates driver is within 150m of pickup; for wallet payments charges ₦100 service fee.
 */
export const markArrived = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const { rideId } = req.body;

  const calculateDistanceMeters = (lat1, lng1, lat2, lng2) => {
    const R = 6371000;
    const toRad = (x) => (x * Math.PI) / 180;
    const dLat = toRad(parseFloat(lat2) - parseFloat(lat1));
    const dLng = toRad(parseFloat(lng2) - parseFloat(lng1));
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toRad(parseFloat(lat1))) *
        Math.cos(toRad(parseFloat(lat2))) *
        Math.sin(dLng / 2) *
        Math.sin(dLng / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  };

  const driver = await Driver.findOne({ user: userId });
  if (!driver) {
    throw new NotFoundError('Driver profile');
  }

  const ride = await Ride.findById(rideId);
  if (!ride) {
    throw new NotFoundError('Ride');
  }

  // CHECK 1: Prevent duplicate arrived calls (idempotent)
  if (ride.status === 'arrived' || ride.arrivedAt || ride.arrived_at) {
    throw new ConflictError('Arrival was already marked for this ride');
  }

  if (ride.driver?.toString() !== driver._id.toString()) {
    throw new ValidationError('You are not assigned to this ride');
  }

  if (ride.status !== 'accepted' && ride.status !== 'driver_en_route') {
    throw new ValidationError('Ride must be accepted or en route to mark arrived');
  }

  const { chargeServiceFee } = await import('../services/escrowWalletService.js');

  // CHECK 2: Get most recent stored driver location ping (Mongo last-known)
  const driverLoc = await Driver.findById(driver._id)
    .select('currentLocation')
    .lean();
  const coords = driverLoc?.currentLocation?.coordinates ?? null; // [lng, lat]
  const pingAt = driverLoc?.currentLocation?.lastUpdated ?? null;
  const hasLocationData =
    Array.isArray(coords) &&
    coords.length === 2 &&
    coords[0] != null &&
    coords[1] != null;

  // CHECK 4: Stale ping threshold (5 minutes)
  const FIVE_MINUTES_AGO = new Date(Date.now() - 5 * 60 * 1000);
  const locationIsFresh = !!(hasLocationData && pingAt && new Date(pingAt) > FIVE_MINUTES_AGO);

  // CHECK 5: Calculate distance with GPS drift tolerance
  const STRICT_THRESHOLD_METERS = 150;
  const LENIENT_THRESHOLD_METERS = 400;
  const BLOCK_THRESHOLD_METERS = 800;

  let distanceMeters = null;
  let proximityStatus = 'unknown'; // 'confirmed' | 'probable' | 'unlikely' | 'blocked' | 'unverifiable'

  const [pickupLng, pickupLat] = ride.pickupLocation?.coordinates ?? [];
  if (pickupLat == null || pickupLng == null) {
    // Can't validate without pickup coords; allow but flag for ops visibility.
    proximityStatus = 'unverifiable';
    ride.arrival_flagged = true;
    ride.arrival_flag_reason = 'Pickup coordinates missing at time of arrival mark';
  } else if (hasLocationData && locationIsFresh) {
    const driverLat = coords[1];
    const driverLng = coords[0];
    distanceMeters = calculateDistanceMeters(driverLat, driverLng, pickupLat, pickupLng);

    if (distanceMeters <= STRICT_THRESHOLD_METERS) {
      proximityStatus = 'confirmed';
    } else if (distanceMeters <= LENIENT_THRESHOLD_METERS) {
      proximityStatus = 'probable';
    } else if (distanceMeters <= BLOCK_THRESHOLD_METERS) {
      proximityStatus = 'unlikely';
    } else {
      proximityStatus = 'blocked';
    }
  } else {
    proximityStatus = 'unverifiable';
  }

  // CHECK 6: Decision logic with contingencies
  if (proximityStatus === 'blocked') {
    throw new AuthorizationError(
      `You're about ${Math.round(distanceMeters)}m from the pickup. Please get closer before marking arrival.`,
      {
        code: 'TOO_FAR_FROM_PICKUP',
        data: {
          distance_meters: Math.round(distanceMeters),
          threshold_meters: STRICT_THRESHOLD_METERS,
        },
      }
    );
  }

  if (proximityStatus === 'unlikely') {
    ride.arrival_flagged = true;
    ride.arrival_flag_reason = `Driver was ${Math.round(distanceMeters)}m from pickup on arrival`;
  }

  if (proximityStatus === 'unverifiable') {
    ride.arrival_flagged = true;
    ride.arrival_flag_reason = hasLocationData
      ? 'Location ping was stale at time of arrival mark'
      : 'No location data found for driver at time of arrival mark';
  }

  // Safety: ensure enum-safe value even if upstream logic changes.
  const ALLOWED_PROXIMITY = new Set(['confirmed', 'probable', 'unlikely', 'unverifiable', 'blocked']);
  if (!ALLOWED_PROXIMITY.has(proximityStatus)) {
    ride.arrival_flagged = true;
    ride.arrival_flag_reason = `Invalid proximity status "${String(proximityStatus)}" on arrival; coerced to unverifiable`;
    proximityStatus = 'unverifiable';
  }

  // CHECK 7: Log everything for dispute resolution
  ride.arrival_coordinates = hasLocationData
    ? { lat: coords[1], lng: coords[0] }
    : null;
  ride.arrival_distance_from_pickup =
    distanceMeters != null ? Math.round(distanceMeters) : null;
  ride.arrival_proximity_status = proximityStatus;
  ride.arrived_at = new Date();

  if (ride.paymentMethod === 'wallet' && ride.paymentStatus === 'held') {
    const riderId = ride.rider?._id ?? ride.rider;
    await chargeServiceFee(riderId, ride._id);
  }

  ride.status = 'arrived';
  ride.arrivedAt = new Date();
  if (ride.paymentMethod === 'wallet' && ride.paymentStatus === 'held') {
    ride.paymentStatus = 'charged';
  }
  ride.statusHistory.push({
    status: 'arrived',
    timestamp: new Date(),
    note: 'Driver arrived at pickup',
  });
  await ride.save();
  await ride.populate('rider', 'name phone profileImage rating deviceToken');
  await ride.populate('vehicleType');

  const { getSocketService } = await import('../services/socketService.js');
  const socketService = getSocketService();
  if (socketService) {
    socketService.emitRideStatusUpdate(ride, 'arrived', driver);
  }

  // Best-effort Pusher parity for newer clients (do not fail the request if it errors)
  try {
    const { getPusherService } = await import('../services/pusherService.js');
    const ps = getPusherService();
    if (ps) {
      await ps.emitRideStatusUpdate?.(ride, 'driver_arrived', driver);
    }
  } catch (err) {
    logger.warn(`Pusher emitRideStatusUpdate (driver_arrived) failed: ${err.message}`);
  }

  const driverUserForArrived = await User.findById(userId).select('name').lean();
  const driverName = driverUserForArrived?.name || 'Your driver';

  try {
    const { sendToUser } = await import('../services/notificationService.js');
    await sendToUser(ride.rider._id, 'rider', {
      title: 'Driver arrived!',
      message: `${driverName} is at your pickup point. Please come out now.`,
      type: 'alert',
      priority: 'critical',
      screen: 'ride',
      ride_id: ride._id,
      action_type: 'navigate',
      action_payload: { screen: 'ActiveRide', rideId: ride._id.toString() },
      event_key: 'driver_arrived',
      data: { subType: 'driver_arrived', rideId: ride._id.toString() },
    });
  } catch (err) {
    logger.error(`Ride arrived notification failed: ${err.message}`);
  }

  try {
    const riderId = ride.rider?._id?.toString?.() ?? ride.rider?.toString?.();
    if (riderId) {
      const vd = driver.vehicleDetails;
      const vehicleInfo =
        vd?.color && vd?.make
          ? `${vd.color} ${vd.make}`
          : vd?.make || vd?.model || '';
      await safeTrigger(`private-user-${riderId}`, 'driver-arrived', {
        rideId: ride._id.toString(),
        driverName,
        vehicleInfo,
        plateNumber: vd?.plateNumber ?? '',
      });
    }
  } catch (err) {
    logger.warn(`Pusher driver-arrived failed: ${err.message}`);
  }

  logger.info(`Ride ${rideId} marked arrived by driver ${driver._id}`);

  res.json({
    status: 'success',
    message: 'Marked as arrived at pickup',
    data: {
      ride: formatRideForDriver(ride),
    },
  });
});

/**
 * Start ride - POST /api/driver/rides/start
 */
export const startRide = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const { rideId } = req.body;

  const driver = await Driver.findOne({ user: userId });
  if (!driver) {
    throw new NotFoundError('Driver profile');
  }

  const ride = await Ride.findById(rideId);
  if (!ride) {
    throw new NotFoundError('Ride');
  }

  // Check if driver is assigned to this ride
  if (String(ride.driver) !== String(driver._id)) {
    throw new ValidationError('You are not assigned to this ride');
  }

  const canStart =
    ['accepted', 'driver_en_route', 'arrived'].includes(ride.status) ||
    (ride.isScheduled &&
      ride.status === 'scheduled' &&
      String(ride.driver) === String(driver._id));
  if (!canStart) {
    throw new ValidationError('Ride cannot be started in current status');
  }

  ride.status = 'in-progress';
  ride.isRideStarted = true;
  ride.startedAt = new Date();
  ride.statusHistory.push({
    status: 'in-progress',
    timestamp: new Date(),
    note: 'Ride started',
  });

  await ride.save();

  // The ride has started: an incomplete driver profile must not turn that into an error (save() validates all of it).
  driver.isAvailable = false;
  await Driver.updateOne({ _id: driver._id }, { $set: { isAvailable: false } });
  await ride.populate('rider', 'name phone profileImage rating deviceToken');
  await ride.populate('vehicleType');

  // Rider notification: ride started
  try {
    const { sendToUser } = await import('../services/notificationService.js');
    const dropoffName =
      ride.dropoffLocation?.name ||
      ride.dropoffLocation?.address ||
      'your destination';
    await sendToUser(ride.rider._id, 'rider', {
      title: 'Ride started',
      message: `You are on your way to ${dropoffName}. Enjoy your ride!`,
      type: 'alert',
      priority: 'normal',
      screen: 'ride',
      duration_ms: 4000,
      ride_id: ride._id,
      action_type: 'navigate',
      action_payload: { screen: 'ActiveRide', rideId: ride._id.toString() },
      event_key: 'ride_started',
      data: { subType: 'ride_started', rideId: ride._id.toString() },
    });
  } catch (err) {
    logger.error(`Ride started notification failed: ${err.message}`);
  }

  // Send real-time notification to rider
  const { getSocketService } = await import('../services/socketService.js');
  const socketService = getSocketService();
  if (socketService) {
    socketService.emitRideStarted(ride, driver);
    socketService.emitRideStatusUpdate(ride, 'in-progress', driver);
  }

  // Start location tracking (driver should update location periodically)
  // Location updates will be emitted via updateLocation endpoint

  logger.info(`Ride ${rideId} started by driver ${driver._id}`);

  res.json({
    status: 'success',
    message: 'Ride started successfully',
    data: {
      ride: formatRideForDriver(ride),
    },
  });
});

/**
 * Complete ride - POST /api/driver/rides/complete
 */
export const completeRide = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const { rideId, location, reason, dropoff_flow: dropoffFlow } = req.body;

  const driver = await Driver.findOne({ user: userId });
  if (!driver) {
    throw new NotFoundError('Driver profile');
  }

  const ride = await Ride.findById(rideId);
  if (!ride) {
    throw new NotFoundError('Ride');
  }

  // Check if driver is assigned to this ride
  if (ride.driver?.toString() !== driver._id.toString()) {
    throw new ValidationError('You are not assigned to this ride');
  }

  const respondCompleted = async (completedRide) => {
    res.json({
      status: 'success',
      message: 'Ride completed successfully',
      data: {
        ride: formatRideForDriver(completedRide),
        fareBreakdown: {
          baseFare: completedRide.fare?.totalFare ?? 0,
          serviceCharge: completedRide.fare?.riderServiceCharge ?? 0,
          total: amountDueOf(completedRide),
        },
      },
    });
  };
  const findCompletedRide = () =>
    Ride.findOne({ _id: ride._id, status: 'completed' })
      .populate('rider', 'name phone profileImage rating')
      .populate('vehicleType');

  // Already ended (lost reply, double tap, rider confirmed first): that is what the driver asked for, so say so.
  // An error here left the driver stuck on a finished trip. Nothing is charged or sent again.
  if (ride.status === 'completed') {
    return respondCompleted(await findCompletedRide());
  }

  if (ride.status !== 'in-progress') {
    throw new ValidationError('Ride is not in progress');
  }

  // Of two simultaneous requests one completes the trip; the other gets the same answer.
  const finalize = async (options) => {
    try {
      return { ...(await finalizeDriverCompletion(ride, driver, options)), won: true };
    } catch (err) {
      const done = err instanceof ValidationError ? await findCompletedRide() : null;
      if (!done) throw err;
      return { ride: done, won: false };
    }
  };

  let completedRide;

  if (!usesCurrentDropoffFlow(dropoffFlow)) {
    // ── Old app builds (no dropoff_flow): the previous rule, unchanged ─────────
    // They cannot render the reason / ask-rider sheets, so they never get DROPOFF_* codes.
    const driverDoc = await Driver.findById(ride.driver).select('currentLocation').lean();
    const legacy = measureLegacyDropoff({ ride, savedLocation: driverDoc?.currentLocation });
    if (legacy.refused) {
      const distanceKm = (legacy.distanceMeters / 1000).toFixed(1);
      throw new ValidationError(
        `You are ${distanceKm}km from the destination. Please get closer before ending the trip.`
      );
    }
    ({ ride: completedRide } = await finalize({
      completedBy: 'driver',
      proximity: {
        fields: {
          dropoff_proximity_status: legacy.status,
          dropoff_distance_from_destination: legacy.distanceMeters,
        },
        flag: legacy.flag,
      },
    }));
  } else {
    // ── Dropoff proximity check (server decides; see utils/dropoffProximity.js) ──
    const { measure } = await measureDriverDropoff(ride, ride.driver, location);

    if (measure.tier === 'rider') {
      return res.status(409).json({
        status: 'fail',
        code: 'DROPOFF_TOO_FAR',
        message: `You are ${formatDistanceForCopy(measure.distanceMeters)} from the destination. Ask the rider to confirm to end the trip here.`,
        ...dropoffErrorNumbers(measure),
        data: dropoffErrorNumbers(measure),
      });
    }

    if (measure.tier === 'reason' && !reason) {
      return res.status(409).json({
        status: 'fail',
        code: 'DROPOFF_REASON_REQUIRED',
        message: `You are ${formatDistanceForCopy(measure.distanceMeters)} from the destination. Tell us why you are ending the trip here.`,
        ...dropoffErrorNumbers(measure),
        data: dropoffErrorNumbers(measure),
      });
    }

    const proximity = proximityFieldsForCompletion(measure, { reason: measure.tier === 'reason' ? reason : null });
    // ── End proximity check ──────────────────────────────────────────────────

    const result = await finalize({ completedBy: 'driver', proximity });
    completedRide = result.ride;

    if (result.won && measure.tier === 'reason') {
      await notifyRiderDropoffReview(completedRide, measure.distanceMeters);
    }
  }

  await respondCompleted(completedRide);
});

/**
 * Driver asks the rider to confirm ending the trip here - POST /api/driver/rides/request-dropoff-confirm
 * Only valid after the server itself measures the driver as outside the free radius
 * (Tier 2 or Tier 3), so it cannot be used to skip the proximity rules.
 */
export const requestDropoffConfirm = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const { rideId, location } = req.body;

  const driver = await Driver.findOne({ user: userId });
  if (!driver) throw new NotFoundError('Driver profile');

  const ride = await Ride.findById(rideId).populate('rider', 'name phone profileImage rating');
  if (!ride) throw new NotFoundError('Ride');

  if (ride.driver?.toString() !== driver._id.toString()) {
    throw new ValidationError('You are not assigned to this ride');
  }
  if (ride.status !== 'in-progress') {
    throw new ValidationError('Ride is not in progress');
  }

  // One request per 60 s per ride
  const lastRequestMs = ride.dropoff_confirm_requested_at
    ? new Date(ride.dropoff_confirm_requested_at).getTime()
    : null;
  if (lastRequestMs && Date.now() - lastRequestMs < 60 * 1000) {
    throw new RateLimitError('You already asked the rider. Please wait a moment before asking again.');
  }

  const { measure } = await measureDriverDropoff(ride, ride.driver, location);
  if (measure.tier === 'free' || measure.tier === 'unverifiable') {
    throw new ConflictError(
      measure.tier === 'free'
        ? 'You are close enough to the destination to end the trip yourself.'
        : 'Your location could not be verified. You can end the trip without rider confirmation.',
      { code: 'DROPOFF_CONFIRM_NOT_NEEDED' }
    );
  }

  const now = new Date();
  const proximity = proximityFieldsForCompletion(measure);
  // Record what the server measured now so the later confirmation completes against it.
  const set = {
    dropoff_confirm_requested_at: now,
    dropoff_distance_from_destination: measure.distanceMeters,
    dropoff_distance_source: measure.source,
    dropoff_live_accuracy: proximity.fields.dropoff_live_accuracy,
  };
  if (measure.unverified) set.flag = DROPOFF_FLAG_UNVERIFIED;
  await Ride.updateOne({ _id: ride._id, status: 'in-progress' }, { $set: set });

  const distance = formatDistanceForCopy(measure.distanceMeters);
  const message = "Your driver says you've arrived. End the trip here?";
  const payload = {
    subType: 'dropoff_confirm_request',
    rideId: ride._id.toString(),
    distanceMeters: measure.distanceMeters,
    expiresAt: new Date(
      now.getTime() + Number((await getSettings())?.dropoff?.riderConfirmWindowSeconds ?? 120) * 1000
    ).toISOString(),
    message,
  };

  await emitTripEvent(ride, 'dropoff_confirm_request', payload, { rider: true, driver: false });

  try {
    const { sendToUser } = await import('../services/notificationService.js');
    await sendToUser(ride.rider._id, 'rider', {
      title: 'Have you arrived?',
      message: `${message} (Driver is about ${distance} from the destination)`,
      type: 'alert',
      priority: 'high',
      screen: 'ride',
      ride_id: ride._id,
      action_type: 'navigate',
      action_payload: { screen: 'ActiveRide', rideId: ride._id.toString() },
      event_key: 'dropoff_confirm_request',
      data: {
        subType: 'dropoff_confirm_request',
        rideId: ride._id.toString(),
        distanceMeters: String(measure.distanceMeters),
        expiresAt: payload.expiresAt,
      },
    });
  } catch (err) {
    logger.warn(`dropoff_confirm_request push failed for ride ${rideId}: ${err.message}`);
  }

  res.json({
    status: 'success',
    message: 'Rider asked to confirm',
    data: {
      rideId: ride._id.toString(),
      requestedAt: now.toISOString(),
      expiresAt: payload.expiresAt,
      distance_meters: measure.distanceMeters,
    },
  });
});

/**
 * Confirm payment - POST /api/driver/ride/confirm-payment
 */
export const confirmPayment = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const { rideId } = req.body;

  const driver = await Driver.findOne({ user: userId });
  if (!driver) {
    throw new NotFoundError('Driver profile');
  }

  const ride = await Ride.findById(rideId);
  if (!ride) {
    throw new NotFoundError('Ride');
  }

  if (ride.driver?.toString() !== driver._id.toString()) {
    throw new ValidationError('You are not assigned to this ride');
  }

  if (ride.status !== 'completed') {
    throw new ValidationError('Ride must be completed first');
  }

  if (ride.paymentStatus === 'completed') {
    throw new ConflictError('Payment already confirmed');
  }

  // A driver can vouch for cash in their own hand, never for money the platform should have received: confirming
  // credits their withdrawable wallet, so a non-cash ride needs a completed payment on record.
  const isCashRide = String(ride.paymentMethod || '').toLowerCase() === 'cash';
  if (!isCashRide && !(await Payment.exists({ ride: ride._id, status: 'completed' }))) {
    throw new ConflictError('This ride has not been paid in the app yet, so it cannot be confirmed.');
  }

  const previousPaymentStatus = ride.paymentStatus;
  const claim = await Ride.updateOne(
    { _id: ride._id, paymentStatus: previousPaymentStatus },
    { $set: { paymentStatus: 'completed' } }
  );
  if (claim.modifiedCount !== 1) {
    throw new ConflictError('Payment already confirmed');
  }
  ride.paymentStatus = 'completed';

  // Cash is paid directly to the driver and must never hit the withdrawable
  // wallet. Only credit the wallet for non-cash (online/wallet/card) payments.
  try {
    const { applyRideEarningToWallet, accrueCashCommissionDebt } = await import('../services/paymentService.js');
    if (isCashRide) {
      // Usually done at completion already; this covers a ride whose payment step failed. Idempotent per ride.
      await accrueCashCommissionDebt(ride);
    } else {
      await applyRideEarningToWallet(ride);
    }
    // processRidePayment counted the ride when it recorded the cash.
    if (previousPaymentStatus !== 'cash_collected') {
      driver.totalRides += 1;
      await driver.save();
    }
  } catch (err) {
    logger.error(`Ride earning/commission failed for ride ${rideId}: ${err.message}`);
  }

  // Check and award driver challenges (in case payment was confirmed after ride complete)
  try {
    const { checkAndAwardTasks } = await import('../services/driverTaskService.js');
    await checkAndAwardTasks(driver._id, ride);
  } catch (error) {
    logger.error(`Driver task check failed for ride ${rideId}: ${error.message}`);
  }

  // Process payment transaction (if Stripe)
  if (ride.paymentMethod === 'card' || ride.paymentMethod === 'stripe') {
    try {
      const { confirmStripePayment } = await import('../services/paymentService.js');
      const payment = await Payment.findOne({ ride: rideId });
      if (payment && payment.stripePaymentIntentId) {
        await confirmStripePayment(payment.stripePaymentIntentId);
      }
    } catch (error) {
      logger.error(`Stripe payment confirmation failed: ${error.message}`);
      // Don't fail payment confirmation if Stripe processing fails
    }
  }

  // Send receipt
  try {
    const { sendPaymentReceipt } = await import('../services/paymentService.js');
    const payment = await Payment.findOne({ ride: rideId });
    if (payment) {
      await sendPaymentReceipt(ride, payment);
    }
  } catch (error) {
    logger.error(`Receipt sending failed: ${error.message}`);
    // Don't fail payment confirmation if receipt sending fails
  }

  logger.info(`Payment confirmed for ride ${rideId}`);

  try {
    const method = String(ride.paymentMethod || '').toLowerCase();
    if (method === 'cash') {
      const riderRef = ride.rider;
      const riderId = riderRef?._id?.toString?.() ?? riderRef?.toString?.();
      if (riderId) {
        const amount = amountDueOf(ride);
        await safeTrigger(`private-user-${riderId}`, 'payment-confirmed', {
          rideId: ride._id.toString(),
          amount,
          method: 'cash',
        });
      }
    }
  } catch (err) {
    logger.warn(`Pusher payment-confirmed failed: ${err.message}`);
  }

  res.json({
    status: 'success',
    message: 'Payment confirmed successfully',
    data: {
      ride: {
        ride_id: ride._id.toString(),
        payment_status: ride.paymentStatus,
        fare: ride.fare.totalFare,
      },
    },
  });
});

/**
 * Riders waiting near the driver right now - GET /api/driver/demand
 */
export const getDriverDemand = asyncHandler(async (req, res) => {
  const driver = await Driver.findOne({ user: req.user._id }).select('currentLocation vehicleDetails.vehicleType').lean();
  if (!driver) throw new NotFoundError('Driver profile');
  res.json({ status: 'success', data: await getNearbyDemand(driver) });
});

/**
 * Change payment method - POST /api/driver/ride/change-payment
 */
/** Sanity limit against typos. The change is paid from the driver's own wallet (paymentController.retrieveChange). */
const MAX_CASH_CHANGE_NAIRA = 20000;

export const changePaymentMethod = asyncHandler(async (req, res) => {
  const userId = req.user._id;
  const { rideId, paymentMethod, amount } = req.body;

  const driver = await Driver.findOne({ user: userId });
  if (!driver) {
    throw new NotFoundError('Driver profile');
  }

  const ride = await Ride.findById(rideId);
  if (!ride) {
    throw new NotFoundError('Ride');
  }

  if (ride.driver?.toString() !== driver._id.toString()) {
    throw new ValidationError('You are not assigned to this ride');
  }

  if (ride.status === 'completed' || ride.status === 'cancelled') {
    throw new ValidationError('Cannot change payment method for completed or cancelled rides');
  }

  if (paymentMethod) {
    const validMethods = ['cash', 'wallet', 'card', 'bank_transfer'];
    if (!validMethods.includes(paymentMethod)) {
      throw new ValidationError('Invalid payment method');
    }
    if (paymentMethod !== ride.paymentMethod) {
      // A driver may only fall back to cash, and only while nothing has been taken from the rider: switching a ride
      // with a wallet hold or a card charge would strand that money.
      const hasHold = await UserWalletTransaction.exists({ idempotencyKey: `hold:${ride._id}`, type: 'hold' });
      if (paymentMethod !== 'cash' || hasHold || !['pending', 'failed'].includes(ride.paymentStatus)) {
        throw new ValidationError('The payment method for this ride cannot be changed');
      }
      ride.paymentMethod = 'cash';
    }
  }
  if (amount != null && amount !== '') {
    const change = Math.round(Number(amount) * 100) / 100;
    if (!Number.isFinite(change) || change < 0 || change > MAX_CASH_CHANGE_NAIRA) {
      throw new ValidationError(`Change must be between ₦0 and ₦${MAX_CASH_CHANGE_NAIRA.toLocaleString()}`);
    }
    if (ride.paymentMethod !== 'cash') {
      throw new ValidationError('Change can only be recorded for cash rides');
    }
    ride.changeAmount = change;
  }
  await ride.save();

  logger.info(
    `Ride ${rideId} updated` +
    (paymentMethod ? ` payment method ${paymentMethod}` : '') +
    (amount != null && amount !== '' ? ` change amount ${amount}` : '')
  );

  res.json({
    status: 'success',
    message: 'Payment method changed successfully',
    data: {
      ride: {
        ride_id: ride._id.toString(),
        payment_method: ride.paymentMethod,
      },
    },
  });
});

/**
 * Get daily tasks - GET /api/tasks/daily/
 */
export const getDailyTasks = asyncHandler(async (req, res) => {
  const userId = req.user._id;

  const driver = await Driver.findOne({ user: userId });
  if (!driver) {
    // Return empty data instead of error if driver profile doesn't exist
    // This happens when user has driver role but hasn't completed registration
    return res.json({
      status: 'success',
      data: {
        tasks: [],
        completed_tasks: [],
        total_earnings: 0,
        total_distance: 0,
        total_rides: 0,
      },
    });
  }

  // Get today's rides
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const tomorrow = new Date(today);
  tomorrow.setDate(tomorrow.getDate() + 1);

  const todayRides = await Ride.find({
    driver: driver._id,
    createdAt: { $gte: today, $lt: tomorrow },
  }).sort({ createdAt: -1 });

  // Calculate today's stats
  const completedRides = todayRides.filter((r) => r.status === 'completed').length;
  const cancelledRides = todayRides.filter((r) => r.status === 'cancelled').length;
  const totalEarnings = todayRides
    .filter((r) => r.status === 'completed' && r.paymentStatus === 'completed')
    .reduce((sum, r) => sum + (r.fare?.totalFare || 0), 0);

  res.json({
    status: 'success',
    data: {
      tasks: {
        total_rides: todayRides.length,
        completed_rides: completedRides,
        cancelled_rides: cancelledRides,
        total_earnings: totalEarnings,
        active_ride: await Ride.findActiveRideForDriver(driver._id) ? true : false,
      },
      rides: todayRides.map((ride) => ({
        ride_id: ride._id.toString(),
        status: ride.status,
        fare: ride.fare?.totalFare || 0,
        created_at: ride.createdAt,
      })),
    },
  });
});

/**
 * Format driver response for mobile app compatibility
 */
const formatDriverResponse = (driver) => {
  return {
    driver_id: driver._id.toString(),
    user_id: driver.user._id.toString(),
    user: {
      user_id: driver.user._id.toString(),
      name: driver.user.name,
      email: driver.user.email,
      phone: driver.user.phone,
      image: driver.user.profileImage,
      role: driver.user.role,
      rating: driver.user.rating || 0,
    },
    license_number: driver.licenseNumber,
    license_expiry: driver.licenseExpiry,
    vehicle_details: {
      make: driver.vehicleDetails.make,
      model: driver.vehicleDetails.model,
      year: driver.vehicleDetails.year,
      plate_number: driver.vehicleDetails.plateNumber,
      color: driver.vehicleDetails.color,
      vehicle_type: driver.vehicleDetails.vehicleType?._id?.toString(),
      vehicle_type_name: driver.vehicleDetails.vehicleType?.name,
    },
    vehicle_images: driver.vehicleImages || [],
    documents_verified: driver.documentsVerified,
    verification_status: driver.verificationStatus,
    is_online: driver.isOnline,
    is_available: driver.isAvailable,
    earnings: driver.earnings,
    total_rides: driver.totalRides,
    rating: driver.rating,
    acceptance_rate: driver.acceptanceRate,
    cancellation_rate: driver.cancellationRate,
    bank_account: driver.bankAccount || null,
    insurance: driver.insurance || null,
    current_location: driver.currentLocation?.coordinates?.length === 2 ? {
      latitude: driver.currentLocation.coordinates[1],
      longitude: driver.currentLocation.coordinates[0],
      address: driver.currentLocation.address,
    } : null,
  };
};

/**
 * Format ride response for driver
 */
const formatRideForDriver = (ride) => {
  const clientStatus = mapRideStatusForClientApi(ride.status);
  return {
    ride_id: ride._id.toString(),
    passenger: ride.rider ? {
      user_id: ride.rider._id.toString(),
      name: ride.rider.name,
      phone: ride.rider.phone,
      passenger_phone_number: ride.rider.phone,
      passenger_name: ride.rider.name,
      passenger_image: ride.rider.profileImage,
      passenger_id: ride.rider._id.toString(),
      image: ride.rider.profileImage,
      rating: ride.rider.rating || 0,
    } : null,
    origin: {
      lat: ride.pickupLocation.coordinates[1].toString(),
      long: ride.pickupLocation.coordinates[0].toString(),
      name: ride.pickupLocation.name || ride.pickupLocation.address,
      address: ride.pickupLocation.address,
    },
    destination: {
      lat: ride.dropoffLocation.coordinates[1].toString(),
      long: ride.dropoffLocation.coordinates[0].toString(),
      name: ride.dropoffLocation.name || ride.dropoffLocation.address,
      address: ride.dropoffLocation.address,
    },
    status: clientStatus,
    internal_status: ride.status,
    fare: ride.fare?.totalFare || 0,
    cost: String(driverCostOf(ride)),
    service_charge: ride.fare?.riderServiceCharge ?? 0,
    payment_method: ride.paymentMethod,
    payment_status: ride.paymentStatus,
    distance: ride.distance?.value || 0,
    duration: ride.duration?.estimated || 0,
    accepted_by_driver: ride.acceptedByDriver,
    is_ride_started: ride.isRideStarted,
    drop_off_completed: ride.dropOffCompleted,
    created_at: ride.createdAt,
  };
};
