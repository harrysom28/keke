import mongoose from 'mongoose';

const rideSchema = new mongoose.Schema(
  {
    rider: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'Rider is required'],
    },
    driver: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Driver',
      default: null,
    },
    vehicleType: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'VehicleType',
      required: [true, 'Vehicle type is required'],
    },
    pickupLocation: {
      type: {
        type: String,
        enum: ['Point'],
        default: 'Point',
      },
      coordinates: {
        type: [Number], // [longitude, latitude]
        required: true,
      },
      address: {
        type: String,
        required: [true, 'Pickup address is required'],
      },
      name: String,
    },
    dropoffLocation: {
      type: {
        type: String,
        enum: ['Point'],
        default: 'Point',
      },
      coordinates: {
        type: [Number], // [longitude, latitude]
        required: true,
      },
      address: {
        type: String,
        required: [true, 'Dropoff address is required'],
      },
      name: String,
    },
    status: {
      type: String,
      enum: [
        'requested',
        'searching',
        'scheduled',
        'accepted',
        'driver_en_route',
        'arrived',
        'in-progress',
        'issue_flagged',
        'completed',
        'cancelled',
        'no-driver-found',
      ],
      default: 'requested',
    },
    /**
     * Completion metadata (for stuck-trip fail-safes).
     * - completed_by: who finalized the ride lifecycle
     * - completion_reason: why it was completed/flagged (normal vs forced flows)
     */
    completed_by: {
      type: String,
      enum: ['driver', 'rider', 'admin', 'system', null],
      default: null,
    },
    completion_reason: {
      type: String,
      enum: ['normal', 'force', 'timeout', 'issue_flagged', 'admin_resolved', null],
      default: null,
    },
    adminNote: { type: String, default: null },
    /**
     * Generic operational flag for non-normal flows (e.g. driver_offline_during_trip, driver_not_ended).
     * String (not enum) so ops can evolve flags without schema churn.
     */
    flag: {
      type: String,
      default: null,
    },
    /**
     * Dispatch attempt counter (offer-based dispatch).
     * We keep this minimal and do not implement retry loops here.
     */
    attempts: { type: Number, default: 0 },
    /** Idempotency flag: ensure "no driver found" is emitted only once per ride. */
    noDriverNotified: { type: Boolean, default: false },
    /** Idempotency flag: ensure "approaching destination" is pushed to rider only once per ride. */
    approachingDestinationNotified: { type: Boolean, default: false },
    acceptedByDriver: {
      type: Boolean,
      default: false,
    },
    isRideStarted: {
      type: Boolean,
      default: false,
    },
    dropOffCompleted: {
      type: Boolean,
      default: false,
    },
    fare: {
      baseFare: Number,
      distanceFare: Number,
      timeFare: Number,
      surgeMultiplier: {
        type: Number,
        default: 1.0,
      },
      totalFare: {
        type: Number,
        required: true,
      },
      /** What the rider pays for the fare after a promo. Equals totalFare when there is no discount. */
      riderChargeTotal: {
        type: Number,
        default: null,
      },
      riderServiceCharge: { type: Number, default: null },
      currency: {
        type: String,
        default: 'NGN',
      },
      commissionRate: Number,
      commissionAmount: Number,
      driverNetAmount: Number,
      platformRevenue: Number,
    },
    distance: {
      value: Number, // in kilometers
      unit: {
        type: String,
        default: 'km',
      },
    },
    duration: {
      estimated: Number, // in minutes
      actual: Number, // in minutes (after completion)
      unit: {
        type: String,
        default: 'minutes',
      },
    },
    route: {
      polyline: String, // Encoded polyline string
      overviewPolyline: String,
    },
    paymentMethod: {
      type: String,
      enum: ['cash', 'wallet', 'card', 'bank_transfer'],
      required: [true, 'Payment method is required'],
    },
    paymentStatus: {
      type: String,
      enum: ['pending', 'completed', 'failed', 'refunded', 'held', 'charged', 'settled', 'partial', 'cash_collected'],
      default: 'pending',
    },
    /** Paystack reference of the card charge that paid for this ride. */
    cardPaymentReference: { type: String, default: null },
    promoCode: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Promocode',
      default: null,
    },
    discountAmount: {
      type: Number,
      default: 0,
    },
    rating: {
      riderRating: {
        type: Number,
        min: 1,
        max: 5,
        default: null,
      },
      driverRating: {
        type: Number,
        min: 1,
        max: 5,
        default: null,
      },
      riderReview: String,
      driverReview: String,
      createdAt: Date,
    },
    cancellation: {
      cancelledBy: {
        type: String,
        enum: ['rider', 'driver', 'system'],
      },
      reason: String,
      cancelledAt: Date,
      cancellationFee: {
        type: Number,
        default: 0,
      },
      cancellationScenario: {
        type: String,
        enum: ['beforeAccept', 'afterAccept', 'afterArrival', 'driverCancel'],
        default: undefined,
      },
      /** Amount credited to driver from rider cancellation penalty (afterAccept). */
      driverCompensation: {
        type: Number,
        default: null,
      },
      /** Penalty retained by platform (penalty minus driver compensation). */
      platformRetention: {
        type: Number,
        default: null,
      },
    },
    // Scheduled ride
    isScheduled: {
      type: Boolean,
      default: false,
    },
    scheduledAt: {
      type: Date,
      default: null,
    },
    // Status timestamps
    acceptedAt: {
      type: Date,
      default: null,
    },
    arrivedAt: {
      type: Date,
      default: null,
    },
    startedAt: {
      type: Date,
      default: null,
    },
    completedAt: {
      type: Date,
      default: null,
    },
    statusHistory: [
      {
        status: String,
        timestamp: {
          type: Date,
          default: Date.now,
        },
        note: String,
      },
    ],
    // Driver arrival
    arrivalDistance: {
      type: Number, // in meters
      default: null,
    },
    arrivalTime: {
      type: Number, // in minutes
      default: null,
    },
    /** Geofence validation audit for "driver arrived at pickup" (dispute resolution). */
    arrival_coordinates: {
      lat: { type: Number, default: null },
      lng: { type: Number, default: null },
    },
    arrival_distance_from_pickup: { type: Number, default: null }, // meters
    /** Kilometers from pickup to the driver's last fresh GPS point at rider cancel. */
    distanceCoveredAtCancel: { type: Number, default: null },
    arrival_proximity_status: {
      type: String,
      enum: ['confirmed', 'probable', 'unlikely', 'unverifiable', 'blocked', null],
      default: null,
    },
    arrival_flagged: { type: Boolean, default: false },
    arrival_flag_reason: { type: String, default: null },
    arrived_at: { type: Date, default: null },
    dropoff_proximity_status: {
      type: String,
      enum: ['confirmed', 'probable', 'unlikely', 'unverifiable', 'blocked', null],
      default: null,
    },
    dropoff_distance_from_destination: { type: Number, default: null },
    /** Why the driver ended the trip away from the pin (Tier 2). */
    dropoff_end_reason: { type: String, default: null },
    /** Which position the server judged the dropoff by. */
    dropoff_distance_source: { type: String, enum: ['live', 'saved', null], default: null },
    /** GPS accuracy (m) of the live fix used, when source is 'live'. */
    dropoff_live_accuracy: { type: Number, default: null },
    /** Rider's answer to a dropoff confirm request / review prompt. */
    dropoff_rider_response: { type: String, enum: ['confirmed', 'disputed', null], default: null },
    dropoff_rider_responded_at: { type: Date, default: null },
    /** When the driver asked the rider to confirm ending the trip (Tier 3). */
    dropoff_confirm_requested_at: { type: Date, default: null },
    // Real-time tracking
    tracking: {
      currentLocation: {
        type: {
          type: String,
          enum: ['Point'],
        },
        coordinates: [Number],
      },
      lastUpdated: Date,
    },
    // Change/refund
    changeAmount: {
      type: Number,
      default: 0,
    },
    refundAmount: {
      type: Number,
      default: 0,
    },
    // Driver movement tracking (abuse guard: rider free cancel if driver not approaching)
    driverLocationHistory: [
      {
        coords: { lat: Number, lng: Number },
        distance: Number,
        timestamp: Date,
      },
    ],
    driverMovementFlag: { type: String, default: null },
    // Last time a driver GPS ping was received for this ride during the active
    // trip (in-progress and earlier). Used by staleTripService to detect
    // genuine connectivity loss instead of flagging every long trip.
    // See Nov 2026: the old updatedAt-based check flagged every ride > 8 min
    // because nothing touches the Ride doc during in-progress unless the
    // driver pings in. This field is bumped by
    // rideMovementService.updateDriverLocationForAcceptedRide.
    lastDriverLocationAt: { type: Date, default: null },
    /** Drivers who have already been notified (socket) for this ride — used to rotate to the next match */
    notifiedDriverIds: {
      type: [
        {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'Driver',
        },
      ],
      default: [],
    },
    /**
     * Driver hand-picked by the rider in the picker. We try them exclusively
     * in dispatch round 1; if they let the offer expire/decline, the existing
     * fallback in `dispatchRide` rolls forward to nearby drivers (excluded via
     * `notifiedDriverIds`).
     */
    preferredDriver: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Driver',
      default: null,
    },
    /** Per-offer ACK tracking (sent → delivered → accept) */
    offerTracking: [
      {
        driver: {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'Driver',
        },
        sentAt: { type: Date, default: null },
        deliveredAt: { type: Date, default: null },
        acceptedAt: { type: Date, default: null },
      },
    ],
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

// Indexes
rideSchema.index({ rider: 1, createdAt: -1 });
rideSchema.index({ driver: 1, createdAt: -1 });
rideSchema.index({ rider: 1, status: 1 }); // findActiveRideForRider
rideSchema.index({ driver: 1, status: 1 }); // findActiveRideForDriver
rideSchema.index({ status: 1 });
rideSchema.index({ arrival_flagged: 1, createdAt: -1 });
rideSchema.index({ 'pickupLocation': '2dsphere' });
rideSchema.index({ 'dropoffLocation': '2dsphere' });
rideSchema.index({ paymentStatus: 1 });
rideSchema.index({ scheduledAt: 1 });
rideSchema.index({ createdAt: -1 });

// Virtual for ride ID (for compatibility with mobile app)
rideSchema.virtual('ride_id').get(function () {
  return this._id.toString();
});

// Virtual for cost (alias for fare.totalFare for mobile app compatibility)
rideSchema.virtual('cost').get(function () {
  return this.fare.totalFare;
});

// Update status and add to history
rideSchema.methods.updateStatus = async function (newStatus, note = null) {
  this.status = newStatus;
  this.statusHistory.push({
    status: newStatus,
    timestamp: new Date(),
    note,
  });
  await this.save();
};

// Mark ride as started
rideSchema.methods.startRide = async function () {
  this.status = 'in-progress';
  this.isRideStarted = true;
  this.startedAt = new Date();
  this.statusHistory.push({
    status: 'in-progress',
    timestamp: new Date(),
    note: 'Ride started',
  });
  await this.save();
};

// Complete ride
rideSchema.methods.completeRide = async function () {
  this.status = 'completed';
  this.dropOffCompleted = true;
  this.completedAt = new Date();
  this.paymentStatus = 'completed';
  this.statusHistory.push({
    status: 'completed',
    timestamp: new Date(),
    note: 'Ride completed',
  });
  await this.save();
};

// Cancel ride
rideSchema.methods.cancelRide = async function (
  cancelledBy,
  reason = null,
  fee = 0,
  cancellationScenario = null,
  split = null
) {
  this.status = 'cancelled';
  // Cancellation is not a completion; ensure completion metadata never blocks save (older docs may contain invalid enums).
  this.completed_by = null;
  this.completion_reason = null;
  this.cancellation = {
    cancelledBy,
    reason,
    cancelledAt: new Date(),
    cancellationFee: fee,
    ...(cancellationScenario && { cancellationScenario }),
    ...(split &&
      typeof split.driverCompensation === 'number' && {
        driverCompensation: split.driverCompensation,
      }),
    ...(split &&
      typeof split.platformRetention === 'number' && {
        platformRetention: split.platformRetention,
      }),
  };
  if (cancellationScenario) {
    this.paymentStatus =
      cancellationScenario === 'beforeAccept' || cancellationScenario === 'driverCancel' ? 'refunded' : 'partial';
  }
  this.statusHistory.push({
    status: 'cancelled',
    timestamp: new Date(),
    note: `Cancelled by ${cancelledBy}: ${reason || 'No reason provided'}`,
  });
  await this.save({ validateBeforeSave: false });
};

// Static method to find active ride for rider
rideSchema.statics.findActiveRideForRider = async function (riderId) {
  const now = new Date();
  return this.findOne({
    rider: riderId,
    status: {
      $in: [
        'requested',
        'searching',
        'scheduled',
        'accepted',
        'driver_en_route',
        'arrived',
        'in-progress',
      ],
    },
    // Mirror driver-side semantics: future scheduled pickups should not block map/hydration quirks,
    // but trips whose pickup window has arrived behave like active rides.
    $or: [
      { status: { $ne: 'scheduled' } },
      {
        status: 'scheduled',
        $or: [{ scheduledAt: { $lte: now } }, { scheduledAt: null }, { scheduledAt: { $exists: false } }],
      },
    ],
  })
    .populate({
      path: 'driver',
      select: 'user vehicleDetails currentLocation',
      populate: { path: 'user', select: 'name phone profileImage rating' },
    })
    .populate('vehicleType')
    .sort({ createdAt: -1 });
};

/**
 * Driver "active" ride: excludes scheduled pickups whose time has not arrived yet,
 * so accepting a future booking does not block the dashboard / map as ongoing.
 */
rideSchema.statics.findActiveRideForDriver = async function (driverId) {
  const now = new Date();
  return this.findOne({
    driver: driverId,
    status: { $in: ['accepted', 'driver_en_route', 'arrived', 'in-progress'] },
    $or: [
      { isScheduled: { $ne: true } },
      {
        isScheduled: true,
        $or: [{ scheduledAt: { $lte: now } }, { scheduledAt: null }, { scheduledAt: { $exists: false } }],
      },
    ],
  })
    .populate('rider', 'name phone profileImage rating')
    .populate('vehicleType')
    .sort({ createdAt: -1 });
};

rideSchema.pre('validate', function (next) {
  const validCompletedBy = ['driver', 'rider', 'admin', 'system'];
  const validCompletionReason = ['normal', 'force', 'timeout', 'issue_flagged', 'admin_resolved'];
  const validArrivalProximityStatus = ['confirmed', 'probable', 'unlikely', 'unverifiable', 'blocked'];

  if (this.completed_by !== null && !validCompletedBy.includes(this.completed_by)) {
    this.completed_by = null;
  }
  if (this.completion_reason !== null && !validCompletionReason.includes(this.completion_reason)) {
    this.completion_reason = null;
  }
  if (this.arrival_proximity_status !== null && !validArrivalProximityStatus.includes(this.arrival_proximity_status)) {
    this.arrival_proximity_status = null;
  }
  const validDropoffProximityStatus = ['confirmed', 'probable', 'unlikely', 'unverifiable', 'blocked'];
  if (this.dropoff_proximity_status !== null && !validDropoffProximityStatus.includes(this.dropoff_proximity_status)) {
    this.dropoff_proximity_status = null;
  }
  next();
});

const Ride = mongoose.model('Ride', rideSchema);

export default Ride;
