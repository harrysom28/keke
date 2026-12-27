import User from '../models/User.js';
import Driver from '../models/Driver.js';
import Ride from '../models/Ride.js';
import Payment from '../models/Payment.js';
import Promocode from '../models/Promocode.js';
import SupportTicket from '../models/SupportTicket.js';
import Notification from '../models/Notification.js';
import Review from '../models/Review.js';
import VehicleType from '../models/VehicleType.js';
import AdminSettings from '../models/AdminSettings.js';
import AuditLog from '../models/AuditLog.js';
import Transaction from '../models/Transaction.js';
import DriverWallet from '../models/DriverWallet.js';
import PayoutRequest from '../models/PayoutRequest.js';
import DriverKyc from '../models/DriverKyc.js';
import DriverVehicle from '../models/DriverVehicle.js';
import DriverSecurity from '../models/DriverSecurity.js';
import UserDevice from '../models/UserDevice.js';
import UserSession from '../models/UserSession.js';
import UserWallet from '../models/UserWallet.js';
import RideAuditLog from '../models/RideAuditLog.js';
import { provisionDvaAsync } from '../services/dvaProvisioningService.js';
import { getOrCreateWallet } from '../services/walletService.js';
import { creditRiderBalance, adjustRiderBalance, getRiderBalance } from '../services/riderBalanceService.js';
import { validateDropoffUpdate, validateDispatchUpdate, getSettings as readAppSettings } from '../services/settingsService.js';
import { gpsDotStatus, lastRealFixIso } from '../utils/driverGpsFix.js';
import WalletFundingTransaction from '../models/WalletFundingTransaction.js';
import PaystackUnmatchedPayment from '../models/PaystackUnmatchedPayment.js';
import { generateTokenPair, generateAccessToken } from '../utils/jwt.js';
import { addToBlacklist } from '../services/tokenBlacklist.js';
import { extractTokenFromRequest } from '../middleware/auth.js';
import { logAdminAction } from '../services/auditLogService.js';
import { decideDriverVerification } from '../services/driverVerificationSync.js';
import { AuthenticationError, NotFoundError, ValidationError, ConflictError } from '../utils/errors.js';
import { asyncHandler } from '../utils/errors.js';
import logger from '../utils/logger.js';
import { safeTrigger } from '../services/pusherService.js';
import { invalidateAdminSettingsCache } from '../utils/adminSettingsCache.js';
import {
  getPaymentMethodSettings,
  getActiveRideCountsByPaymentMethod,
  updatePaymentMethodSettings,
  getPublicPaymentMethodsConfig,
  PAYMENT_METHOD_LABELS,
} from '../services/paymentMethodsService.js';
import { getSocketService } from '../services/socketService.js';
import { processRidePayment, sendPaymentReceipt } from '../services/paymentService.js';
import mongoose from 'mongoose';

/** Escape user input for safe use in MongoDB $regex (prevents ReDoS and injection). */
function escapeRegex(str) {
  if (typeof str !== 'string') return '';
  return str.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&').slice(0, 200);
}

function formatAdminPaymentUser(user) {
  if (!user) return null;
  if (typeof user === 'object' && user._id) {
    return {
      user_id: user._id.toString(),
      name: user.name ?? null,
      email: user.email ?? null,
    };
  }
  return { user_id: String(user), name: null, email: null };
}

function formatAdminResponseUser(user) {
  if (!user) return null;
  if (typeof user === 'object' && user._id) {
    return {
      user_id: user._id.toString(),
      name: user.name ?? null,
      email: user.email ?? null,
      role: user.role ?? null,
    };
  }
  return { user_id: String(user), name: null, email: null, role: null };
}

function parseAdminPagination(query) {
  const pageNum = Math.max(1, parseInt(query.page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 20));
  return { pageNum, limitNum, skip: (pageNum - 1) * limitNum };
}

/** Allowed admin ride status transitions. Prevents invalid state (e.g. completed -> accepted). */
const RIDE_STATUS_TRANSITIONS = {
  requested: ['accepted', 'cancelled', 'no-driver-found'],
  searching: ['accepted', 'cancelled', 'no-driver-found'],
  scheduled: ['requested', 'searching', 'cancelled'],
  accepted: ['arrived', 'cancelled', 'driver_en_route'],
  driver_en_route: ['arrived', 'cancelled'],
  arrived: ['in-progress', 'cancelled'],
  'in-progress': ['completed', 'cancelled'],
  completed: [],
  cancelled: [],
  'no-driver-found': ['requested', 'searching'],
};
function canTransitionRideStatus(fromStatus, toStatus) {
  const allowed = RIDE_STATUS_TRANSITIONS[fromStatus];
  return Array.isArray(allowed) && allowed.includes(toStatus);
}

/**
 * Admin login - POST /api/admin/login
 */
export const adminLogin = asyncHandler(async (req, res) => {
  const { email, password } = req.body;

  logger.info(`Admin login attempt for: ${email}`);

  if (!email || !password) {
    throw new ValidationError('Email and password are required');
  }

  // Find admin user
  const admin = await User.findOne({
    email: email.toLowerCase(),
    role: { $in: ['admin', 'agents_manager', 'drivers_manager'] },
  }).select('+password');
  logger.info(`Admin found: ${!!admin}`);
  if (!admin) {
    throw new AuthenticationError('Invalid credentials');
  }

  // Verify password
  const isPasswordCorrect = await admin.comparePassword(password);
  logger.info(`Password correct: ${isPasswordCorrect}`);
  if (!isPasswordCorrect) {
    throw new AuthenticationError('Invalid credentials');
  }

  if (!admin.isActive) {
    throw new AuthenticationError('Account is deactivated');
  }

  // Generate tokens
  const tokens = generateTokenPair({ id: admin._id, role: admin.role });

  logger.info(`Admin logged in: ${admin.email}`);

  res.json({
    status: 'success',
    message: 'Login successful',
    authorisation: {
      token: tokens.token,
      refresh_token: tokens.refreshToken,
      type: 'bearer',
    },
    data: {
      admin: {
        admin_id: admin._id.toString(),
        name: admin.name,
        email: admin.email,
        role: admin.role,
      },
    },
  });
});

/**
 * Admin logout - POST /api/admin/logout
 */
export const adminLogout = asyncHandler(async (req, res) => {
  const token = extractTokenFromRequest(req);
  if (token) {
    await addToBlacklist(token);
  }

  logger.info(`Admin logged out: ${req.user.email}`);

  res.json({
    status: 'success',
    message: 'Logout successful',
  });
});

/**
 * Get admin profile - GET /api/admin/me
 */
export const getAdminProfile = asyncHandler(async (req, res) => {
  const admin = await User.findById(req.user._id);
  if (!admin || !['admin', 'agents_manager', 'drivers_manager'].includes(admin.role)) {
    throw new NotFoundError('Admin');
  }

  res.json({
    status: 'success',
    data: {
      admin: {
        admin_id: admin._id.toString(),
        name: admin.name,
        email: admin.email,
        role: admin.role,
        created_at: admin.createdAt,
      },
    },
  });
});

/**
 * Get audit logs - GET /api/admin/audit-logs
 */
export const getAuditLogs = asyncHandler(async (req, res) => {
  const { page = 1, limit = 50, action, resourceType, adminId } = req.query;
  const skip = (parseInt(page, 10) - 1) * parseInt(limit, 10);
  const filter = {};

  if (action) filter.action = action;
  if (resourceType) filter.resourceType = resourceType;
  if (adminId) filter.adminId = adminId;

  const [logs, total] = await Promise.all([
    AuditLog.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit, 10))
      .lean(),
    AuditLog.countDocuments(filter),
  ]);

  res.json({
    status: 'success',
    data: {
      audit_logs: logs,
      pagination: {
        page: parseInt(page, 10),
        limit: parseInt(limit, 10),
        total,
        pages: Math.ceil(total / parseInt(limit, 10)),
      },
    },
  });
});

/**
 * Dashboard statistics - GET /api/admin/dashboard/stats
 */
export const getDashboardStats = asyncHandler(async (req, res) => {
  const now = new Date();
  const today = new Date(now.setHours(0, 0, 0, 0));
  const thisWeek = new Date(today);
  thisWeek.setDate(thisWeek.getDate() - 7);
  const thisMonth = new Date(today);
  thisMonth.setMonth(thisMonth.getMonth() - 1);

  // Get statistics
  const [
    totalUsers,
    totalDrivers,
    totalRides,
    totalPayments,
    totalRevenue,
    todayRides,
    todayRevenue,
    weekRides,
    weekRevenue,
    monthRides,
    monthRevenue,
    activeRides,
    pendingDrivers,
    openTickets,
  ] = await Promise.all([
    User.countDocuments({ role: 'passenger' }),
    User.countDocuments({ role: 'driver' }),
    Ride.countDocuments(),
    Payment.countDocuments({ status: 'completed' }),
    Payment.aggregate([
      { $match: { status: 'completed', amount: { $gt: 0 } } },
      { $group: { _id: null, total: { $sum: '$amount' } } },
    ]),
    Ride.countDocuments({ createdAt: { $gte: today } }),
    Payment.aggregate([
      { $match: { status: 'completed', amount: { $gt: 0 }, createdAt: { $gte: today } } },
      { $group: { _id: null, total: { $sum: '$amount' } } },
    ]),
    Ride.countDocuments({ createdAt: { $gte: thisWeek } }),
    Payment.aggregate([
      { $match: { status: 'completed', amount: { $gt: 0 }, createdAt: { $gte: thisWeek } } },
      { $group: { _id: null, total: { $sum: '$amount' } } },
    ]),
    Ride.countDocuments({ createdAt: { $gte: thisMonth } }),
    Payment.aggregate([
      { $match: { status: 'completed', amount: { $gt: 0 }, createdAt: { $gte: thisMonth } } },
      { $group: { _id: null, total: { $sum: '$amount' } } },
    ]),
    Ride.countDocuments({
      status: { $in: ['requested', 'searching', 'accepted', 'driver_en_route', 'in-progress'] },
    }),
    Driver.countDocuments({ verificationStatus: 'pending' }),
    SupportTicket.countDocuments({ status: { $in: ['open', 'in_progress'] } }),
  ]);

  res.json({
    status: 'success',
    data: {
      overview: {
        total_users: totalUsers,
        total_drivers: totalDrivers,
        total_rides: totalRides,
        total_payments: totalPayments,
        total_revenue: totalRevenue[0]?.total || 0,
        active_rides: activeRides,
        pending_drivers: pendingDrivers,
        open_tickets: openTickets,
      },
      today: {
        rides: todayRides,
        revenue: todayRevenue[0]?.total || 0,
      },
      this_week: {
        rides: weekRides,
        revenue: weekRevenue[0]?.total || 0,
      },
      this_month: {
        rides: monthRides,
        revenue: monthRevenue[0]?.total || 0,
      },
    },
  });
});

/**
 * Dashboard live data - GET /api/admin/dashboard/live
 * Pending rides (requested), active rides for map, recent activity.
 */
export const getDashboardLive = asyncHandler(async (req, res) => {
  const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);

  const [pendingRides, activeRides, recentRides, newUsers, newDrivers, newTickets] = await Promise.all([
    Ride.find({ status: { $in: ['requested', 'searching'] } })
      .populate('rider', 'name phone')
      .populate('vehicleType', 'displayName')
      .sort({ createdAt: 1 })
      .limit(50)
      .lean(),
    Ride.find({ status: { $in: ['accepted', 'driver_en_route', 'arrived', 'in-progress'] } })
      .populate('rider', 'name phone')
      .populate({ path: 'driver', select: 'currentLocation', populate: { path: 'user', select: 'name phone' } })
      .populate('vehicleType', 'displayName')
      .sort({ createdAt: -1 })
      .limit(50)
      .lean(),
    Ride.find({ status: 'completed' })
      .populate('rider', 'name')
      .populate({ path: 'driver', populate: { path: 'user', select: 'name' } })
      .sort({ completedAt: -1 })
      .limit(10)
      .lean(),
    User.find({ role: 'passenger' }).sort({ createdAt: -1 }).limit(5).select('name createdAt').lean(),
    Driver.find().populate('user', 'name').sort({ createdAt: -1 }).limit(5).lean(),
    SupportTicket.find().sort({ createdAt: -1 }).limit(5).populate('user', 'name').lean(),
  ]);

  const pendingWithWait = pendingRides.map((r) => ({
    ride_id: r._id.toString(),
    rider_name: r.rider?.name,
    rider_phone: r.rider?.phone,
    pickup_address: r.pickupLocation?.address,
    vehicle_type: r.vehicleType?.displayName || r.vehicleType?.name,
    created_at: r.createdAt,
    waiting_mins: Math.floor((Date.now() - new Date(r.createdAt).getTime()) / 60000),
  }));

  const activeForMap = activeRides.map((r) => ({
    ride_id: r._id.toString(),
    status: r.status,
    pickup: r.pickupLocation?.coordinates ? { lng: r.pickupLocation.coordinates[0], lat: r.pickupLocation.coordinates[1], address: r.pickupLocation?.address } : null,
    dropoff: r.dropoffLocation?.coordinates ? { lng: r.dropoffLocation.coordinates[0], lat: r.dropoffLocation.coordinates[1], address: r.dropoffLocation?.address } : null,
    driver_location: r.driver?.currentLocation?.coordinates ? { lng: r.driver.currentLocation.coordinates[0], lat: r.driver.currentLocation.coordinates[1] } : null,
    rider_name: r.rider?.name,
    driver_name: r.driver?.user?.name,
  }));

  const activity = [];
  recentRides.forEach((r) => {
    if (r.completedAt)
      activity.push({
        type: 'ride_completed',
        id: r._id.toString(),
        message: `Driver ${r.driver?.user?.name || 'Unknown'} completed ride`,
        sub: r.fare?.totalFare ? `NGN ${Number(r.fare.totalFare).toFixed(2)}` : '',
        at: r.completedAt,
      });
  });
  newUsers.forEach((u) => {
    activity.push({ type: 'user_signup', id: u._id.toString(), message: 'New user signup', sub: u.name, at: u.createdAt });
  });
  newDrivers.forEach((d) => {
    activity.push({ type: 'driver_signup', id: d._id.toString(), message: 'New driver signup', sub: d.user?.name, at: d.createdAt });
  });
  newTickets.forEach((t) => {
    activity.push({ type: 'ticket_opened', id: t._id.toString(), message: 'Support ticket opened', sub: t.subject, at: t.createdAt });
  });
  activity.sort((a, b) => new Date(b.at) - new Date(a.at));
  const recent_activity = activity.slice(0, 20);

  res.json({
    status: 'success',
    data: {
      pending_rides: pendingWithWait,
      active_rides: activeForMap,
      rides_waiting_over_5min: pendingWithWait.filter((r) => r.waiting_mins >= 5).length,
      recent_activity: recent_activity.map((a) => ({ ...a, at: a.at })),
    },
  });
});

/**
 * Get admin settings (alerts etc.) - GET /api/admin/settings
 */
export const getSettings = asyncHandler(async (req, res) => {
  let doc = await AdminSettings.findOne({ key: 'default' });
  if (!doc) {
    doc = await AdminSettings.create({ key: 'default' });
  }
  const paymentMethods = await getPaymentMethodSettings();
  const defaultReferral = {
    enabled: true,
    rewardType: 'free_ride',
    successfulInvitesRequired: 3,
    cashAmount: 500,
    freeRideAmount: 1000,
    description: "Invite friends! When they complete signup and their first ride, you both get a reward.",
    updatedAt: null,
  };
  const defaultDriverTasks = {
    first_ride_today: 200,
    rides_3_today: 500,
    rides_5_today: 1000,
    rides_10_today: 2500,
    early_bird: 300,
    night_owl: 300,
    weekend_warrior: 1500,
  };
  const defaultDriverChallengeDefs = [
    { id: 'first_ride_today', enabled: true, title: 'First ride of the day', description: 'Complete your first ride today', target: 1, unit: 'ride' },
    { id: 'rides_3_today', enabled: true, title: 'Triple threat', description: 'Complete 3 rides in a day', target: 3, unit: 'rides' },
    { id: 'rides_5_today', enabled: true, title: 'High five', description: 'Complete 5 rides in a day', target: 5, unit: 'rides' },
    { id: 'rides_10_today', enabled: true, title: 'Ten for the win', description: 'Complete 10 rides in a day', target: 10, unit: 'rides' },
    { id: 'early_bird', enabled: true, title: 'Early bird', description: 'Complete a ride before 8:00 AM', target: 1, unit: 'ride' },
    { id: 'night_owl', enabled: true, title: 'Night owl', description: 'Complete a ride after 10:00 PM', target: 1, unit: 'ride' },
    { id: 'weekend_warrior', enabled: true, title: 'Weekend warrior', description: 'Complete 5 rides on Saturday or Sunday', target: 5, unit: 'rides' },
  ];
  const defaultPricing = {
    baseFare: 500,
    perKmRate: 150,
    minimumFare: 800,
    currency: 'NGN',
  };
  const defaultFees = {
    riderServiceCharge: 100,
    driverPlatformRate: 0.08,
  };
  const defaultCancellation = {
    afterAcceptPenalty: 200,
    afterAcceptPayout: 200,
    afterArrivalPayout: 150,
    gracePeriodSeconds: 60,
    maxDriverPayoutsPerDay: 3,
  };
  const defaultArrival = { maxRadiusMeters: 150 };
  const defaultDropoff = { freeRadiusMeters: 500, confirmRadiusMeters: 3000, liveFixMaxAgeSeconds: 30, riderConfirmWindowSeconds: 120 };
  const defaultDispatch = {
    previewRadiusKm: 10,
    round1RadiusKm: 10,
    round2RadiusKm: 12,
    round3RadiusKm: 15,
    assignRadiusKm: 10,
    locationFreshnessSeconds: 300,
  };
  const defaultWallet = {
    minTopupAmount: 500,
    minWithdrawAmount: 1000,
    maxDailyWithdrawal: 500000,
  };
  res.json({
    status: 'success',
    data: {
      pricing: doc.pricing ? { ...defaultPricing, ...doc.pricing.toObject?.() || doc.pricing } : defaultPricing,
      fees: doc.fees ? { ...defaultFees, ...doc.fees.toObject?.() || doc.fees } : defaultFees,
      cancellation: doc.cancellation ? { ...defaultCancellation, ...doc.cancellation.toObject?.() || doc.cancellation } : defaultCancellation,
      arrival: doc.arrival ? { ...defaultArrival, ...doc.arrival.toObject?.() || doc.arrival } : defaultArrival,
      dropoff: doc.dropoff ? { ...defaultDropoff, ...doc.dropoff.toObject?.() || doc.dropoff } : defaultDropoff,
      dispatch: doc.dispatch ? { ...defaultDispatch, ...doc.dispatch.toObject?.() || doc.dispatch } : defaultDispatch,
      wallet: doc.wallet ? { ...defaultWallet, ...doc.wallet.toObject?.() || doc.wallet } : defaultWallet,
      feesLastUpdatedAt: doc.feesLastUpdatedAt || null,
      alerts: doc.alerts || {
        rideWaitingThresholdMinutes: 5,
        emailOnRideWaiting: false,
        emailOnNewDriverSignup: false,
        emailOnNewTicket: false,
        smsOnRideWaiting: false,
      },
      referral: doc.referral || defaultReferral,
      topup: doc.topup || { bankName: null, accountName: null, accountNumber: null },
      dvaPreferredBank: doc.dvaPreferredBank || 'wema-bank',
      driverTasks: doc.driverTasks ? { ...defaultDriverTasks, ...doc.driverTasks.toObject?.() || doc.driverTasks } : defaultDriverTasks,
      driverChallengeDefs: Array.isArray(doc.driverChallengeDefs) && doc.driverChallengeDefs.length
        ? doc.driverChallengeDefs
        : defaultDriverChallengeDefs,
      paymentMethods,
    },
  });
});

/**
 * Get payment method settings - GET /api/admin/settings/payment-methods
 */
export const getPaymentMethodSettingsHandler = asyncHandler(async (req, res) => {
  const paymentMethods = await getPaymentMethodSettings();
  const activeRideCounts = await getActiveRideCountsByPaymentMethod();
  res.json({
    status: 'success',
    data: {
      paymentMethods,
      labels: PAYMENT_METHOD_LABELS,
      activeRideCounts,
    },
  });
});

/**
 * Update payment method settings - PUT /api/admin/settings/payment-methods
 */
export const updatePaymentMethodSettingsHandler = asyncHandler(async (req, res) => {
  const { paymentMethods } = req.body;
  const result = await updatePaymentMethodSettings(paymentMethods);
  res.json({
    status: 'success',
    message: 'Payment method settings saved',
    data: {
      paymentMethods: result.paymentMethods,
      activeRideCounts: result.activeRideCounts,
      warnings: result.warnings,
    },
  });
});

/**
 * Update admin settings - PATCH /api/admin/settings
 */
export const updateSettings = asyncHandler(async (req, res) => {
  const { alerts, referral, topup, dvaPreferredBank, driverTasks, driverChallengeDefs, pricing, fees, cancellation, arrival, dropoff, dispatch, wallet } = req.body;
  let doc = await AdminSettings.findOne({ key: 'default' });
  if (!doc) {
    doc = await AdminSettings.create({ key: 'default' });
  }
  const adminId = req.user?._id || null;
  if (alerts) {
    if (!doc.alerts) doc.alerts = {};
    if (alerts.rideWaitingThresholdMinutes !== undefined) doc.alerts.rideWaitingThresholdMinutes = alerts.rideWaitingThresholdMinutes;
    if (alerts.emailOnRideWaiting !== undefined) doc.alerts.emailOnRideWaiting = alerts.emailOnRideWaiting;
    if (alerts.emailOnNewDriverSignup !== undefined) doc.alerts.emailOnNewDriverSignup = alerts.emailOnNewDriverSignup;
    if (alerts.emailOnNewTicket !== undefined) doc.alerts.emailOnNewTicket = alerts.emailOnNewTicket;
    if (alerts.smsOnRideWaiting !== undefined) doc.alerts.smsOnRideWaiting = alerts.smsOnRideWaiting;
    doc.markModified('alerts');
  }
  if (referral) {
    if (!doc.referral) doc.referral = {};
    if (referral.enabled !== undefined) doc.referral.enabled = !!referral.enabled;
    if (referral.rewardType && ['cash', 'free_ride'].includes(referral.rewardType)) doc.referral.rewardType = referral.rewardType;
    if (referral.successfulInvitesRequired != null) doc.referral.successfulInvitesRequired = Math.max(1, parseInt(referral.successfulInvitesRequired, 10) || 1);
    if (referral.cashAmount != null) doc.referral.cashAmount = Math.max(0, parseFloat(referral.cashAmount) || 0);
    if (referral.freeRideAmount != null) doc.referral.freeRideAmount = Math.max(0, parseFloat(referral.freeRideAmount) || 0);
    if (referral.description != null) doc.referral.description = String(referral.description).trim() || doc.referral.description;
    doc.referral.updatedAt = new Date();
    doc.markModified('referral');
  }
  if (topup) {
    if (!doc.topup) doc.topup = {};
    if (topup.bankName !== undefined) doc.topup.bankName = topup.bankName ? String(topup.bankName).trim() : null;
    if (topup.accountName !== undefined) doc.topup.accountName = topup.accountName ? String(topup.accountName).trim() : null;
    if (topup.accountNumber !== undefined) doc.topup.accountNumber = topup.accountNumber ? String(topup.accountNumber).trim() : null;
    doc.markModified('topup');
  }
  if (dvaPreferredBank !== undefined) {
    doc.dvaPreferredBank = dvaPreferredBank ? String(dvaPreferredBank).trim() : 'wema-bank';
  }
  if (driverTasks && typeof driverTasks === 'object') {
    if (!doc.driverTasks) doc.driverTasks = {};
    const taskKeys = ['first_ride_today', 'rides_3_today', 'rides_5_today', 'rides_10_today', 'early_bird', 'night_owl', 'weekend_warrior'];
    for (const key of taskKeys) {
      if (driverTasks[key] !== undefined) {
        const val = parseFloat(driverTasks[key]);
        if (!Number.isNaN(val) && val >= 0) doc.driverTasks[key] = val;
      }
    }
    doc.markModified('driverTasks');
  }
  if (Array.isArray(driverChallengeDefs)) {
    const allowedIds = new Set(['first_ride_today', 'rides_3_today', 'rides_5_today', 'rides_10_today', 'early_bird', 'night_owl', 'weekend_warrior']);
    const next = driverChallengeDefs
      .filter((d) => d && allowedIds.has(String(d.id)))
      .map((d) => ({
        id: String(d.id),
        enabled: d.enabled !== undefined ? !!d.enabled : true,
        title: String(d.title || '').trim() || String(d.id),
        description: String(d.description || '').trim() || '',
        target: Math.max(1, parseInt(d.target, 10) || 1),
        unit: String(d.unit || '').trim() || 'rides',
      }));
    if (next.length > 0) {
      doc.driverChallengeDefs = next;
      doc.markModified('driverChallengeDefs');
    }
  }
  if (pricing && typeof pricing === 'object') {
    if (!doc.pricing) doc.pricing = {};
    if (pricing.baseFare !== undefined) {
      const val = parseFloat(pricing.baseFare);
      if (!Number.isNaN(val) && val >= 0) doc.pricing.baseFare = val;
    }
    if (pricing.perKmRate !== undefined) {
      const val = parseFloat(pricing.perKmRate);
      if (!Number.isNaN(val) && val >= 0) doc.pricing.perKmRate = val;
    }
    if (pricing.minimumFare !== undefined) {
      const val = parseFloat(pricing.minimumFare);
      if (!Number.isNaN(val) && val >= 0) doc.pricing.minimumFare = val;
    }
    if (pricing.currency !== undefined) doc.pricing.currency = String(pricing.currency).trim() || 'NGN';
    doc.markModified('pricing');
  }
  if (fees && typeof fees === 'object') {
    if (!doc.fees) doc.fees = {};
    if (fees.riderServiceCharge !== undefined) {
      const val = parseFloat(fees.riderServiceCharge);
      if (!Number.isNaN(val) && val >= 0 && val <= 500) doc.fees.riderServiceCharge = val;
    }
    if (fees.driverPlatformRate !== undefined) {
      const val = parseFloat(fees.driverPlatformRate);
      if (!Number.isNaN(val) && val >= 0.01 && val <= 0.25) doc.fees.driverPlatformRate = val;
    }
    doc.feesLastUpdatedBy = adminId;
    doc.feesLastUpdatedAt = new Date();
    doc.markModified('fees');
  }
  if (cancellation && typeof cancellation === 'object') {
    if (!doc.cancellation) doc.cancellation = {};
    if (cancellation.afterAcceptPenalty !== undefined) {
      const val = parseFloat(cancellation.afterAcceptPenalty);
      if (!Number.isNaN(val) && val >= 0) doc.cancellation.afterAcceptPenalty = val;
    }
    if (cancellation.afterAcceptPayout !== undefined) {
      const val = parseFloat(cancellation.afterAcceptPayout);
      if (!Number.isNaN(val) && val >= 0) doc.cancellation.afterAcceptPayout = val;
    }
    if (cancellation.afterArrivalPayout !== undefined) {
      const val = parseFloat(cancellation.afterArrivalPayout);
      if (!Number.isNaN(val) && val >= 0) doc.cancellation.afterArrivalPayout = val;
    }
    if (cancellation.gracePeriodSeconds !== undefined) {
      const val = parseInt(cancellation.gracePeriodSeconds, 10);
      if (!Number.isNaN(val) && val >= 0) doc.cancellation.gracePeriodSeconds = val;
    }
    if (cancellation.maxDriverPayoutsPerDay !== undefined) {
      const val = parseInt(cancellation.maxDriverPayoutsPerDay, 10);
      if (!Number.isNaN(val) && val >= 1) doc.cancellation.maxDriverPayoutsPerDay = val;
    }
    doc.markModified('cancellation');
  }
  if (arrival && typeof arrival === 'object') {
    if (!doc.arrival) doc.arrival = {};
    if (arrival.maxRadiusMeters !== undefined) {
      const val = parseInt(arrival.maxRadiusMeters, 10);
      if (!Number.isNaN(val) && val >= 50 && val <= 500) doc.arrival.maxRadiusMeters = val;
    }
    doc.markModified('arrival');
  }
  if (dropoff && typeof dropoff === 'object') {
    // Rejects (400) instead of silently ignoring: a bad radius here decides whether drivers can end trips.
    const current = doc.dropoff?.toObject?.() || doc.dropoff || {};
    const checked = validateDropoffUpdate(dropoff, current);
    if (checked.error) throw new ValidationError(checked.error);
    doc.dropoff = checked.value;
    doc.markModified('dropoff');
  }
  if (dispatch && typeof dispatch === 'object') {
    const current = doc.dispatch?.toObject?.() || doc.dispatch || {};
    const checked = validateDispatchUpdate(dispatch, current);
    if (checked.error) throw new ValidationError(checked.error);
    doc.dispatch = checked.value;
    doc.markModified('dispatch');
  }
  if (wallet && typeof wallet === 'object') {
    if (!doc.wallet) doc.wallet = {};
    if (wallet.minTopupAmount !== undefined) {
      const val = parseFloat(wallet.minTopupAmount);
      if (!Number.isNaN(val) && val >= 0) doc.wallet.minTopupAmount = val;
    }
    if (wallet.minWithdrawAmount !== undefined) {
      const val = parseFloat(wallet.minWithdrawAmount);
      if (!Number.isNaN(val) && val >= 0) doc.wallet.minWithdrawAmount = val;
    }
    if (wallet.maxDailyWithdrawal !== undefined) {
      const val = parseFloat(wallet.maxDailyWithdrawal);
      if (!Number.isNaN(val) && val >= 0) doc.wallet.maxDailyWithdrawal = val;
    }
    doc.markModified('wallet');
  }
  await doc.save();
  await invalidateAdminSettingsCache();
  if (fees || cancellation || arrival || dropoff || dispatch || wallet) {
    const { invalidateCache } = await import('../services/settingsService.js');
    invalidateCache();
  }
  res.json({
    status: 'success',
    message: 'Settings updated. Fee changes apply to new rides within 5 minutes.',
    data: {
      alerts: doc.alerts,
      referral: doc.referral,
      topup: doc.topup,
      dvaPreferredBank: doc.dvaPreferredBank,
      driverTasks: doc.driverTasks,
      driverChallengeDefs: doc.driverChallengeDefs,
      pricing: doc.pricing,
      fees: doc.fees,
      cancellation: doc.cancellation,
      arrival: doc.arrival,
      dropoff: doc.dropoff,
      dispatch: doc.dispatch,
      wallet: doc.wallet,
      feesLastUpdatedAt: doc.feesLastUpdatedAt,
    },
  });
});

/**
 * Get analytics data - GET /api/admin/analytics
 */
export const getAnalytics = asyncHandler(async (req, res) => {
  const { period = '30d' } = req.query; // 7d, 30d, 90d, 1y

  const now = new Date();
  let startDate = new Date();

  switch (period) {
    case '7d':
      startDate.setDate(now.getDate() - 7);
      break;
    case '30d':
      startDate.setDate(now.getDate() - 30);
      break;
    case '90d':
      startDate.setDate(now.getDate() - 90);
      break;
    case '1y':
      startDate.setFullYear(now.getFullYear() - 1);
      break;
    default:
      startDate.setDate(now.getDate() - 30);
  }

  // Get ride statistics by status
  const ridesByStatus = await Ride.aggregate([
    { $match: { createdAt: { $gte: startDate } } },
    { $group: { _id: '$status', count: { $sum: 1 } } },
  ]);

  // Get revenue by day
  const revenueByDay = await Payment.aggregate([
    {
      $match: {
        status: 'completed',
        amount: { $gt: 0 },
        createdAt: { $gte: startDate },
      },
    },
    {
      $group: {
        _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
        revenue: { $sum: '$amount' },
        count: { $sum: 1 },
      },
    },
    { $sort: { _id: 1 } },
  ]);

  // Get user registrations by day
  const usersByDay = await User.aggregate([
    { $match: { createdAt: { $gte: startDate } } },
    {
      $group: {
        _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
        count: { $sum: 1 },
      },
    },
    { $sort: { _id: 1 } },
  ]);

  // Rides by day (for sparklines and trend)
  const ridesByDay = await Ride.aggregate([
    { $match: { createdAt: { $gte: startDate } } },
    {
      $group: {
        _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
        count: { $sum: 1 },
      },
    },
    { $sort: { _id: 1 } },
  ]);

  // Peak hours: rides by hour of day (0-23)
  const ridesByHour = await Ride.aggregate([
    { $match: { createdAt: { $gte: startDate } } },
    { $group: { _id: { $hour: '$createdAt' }, count: { $sum: 1 } } },
    { $sort: { _id: 1 } },
  ]);

  // Conversion: requested vs completed vs cancelled in period
  const requestedCount = await Ride.countDocuments({
    createdAt: { $gte: startDate },
    status: { $in: ['requested', 'searching'] },
  });
  const completedInPeriod = await Ride.countDocuments({ createdAt: { $gte: startDate }, status: 'completed' });
  const cancelledInPeriod = await Ride.countDocuments({ createdAt: { $gte: startDate }, status: 'cancelled' });
  const acceptedOrProgress = await Ride.countDocuments({
    createdAt: { $gte: startDate },
    status: { $in: ['accepted', 'driver_en_route', 'in-progress', 'arrived'] },
  });
  const totalRidesInPeriod = await Ride.countDocuments({ createdAt: { $gte: startDate } });
  const conversion_rate = totalRidesInPeriod > 0 ? Math.round((completedInPeriod / totalRidesInPeriod) * 1000) / 10 : 0;

  res.json({
    status: 'success',
    data: {
      period,
      rides_by_status: ridesByStatus.reduce((acc, item) => {
        acc[item._id] = item.count;
        return acc;
      }, {}),
      revenue_by_day: revenueByDay.map((item) => ({
        date: item._id,
        revenue: item.revenue,
        transactions: item.count,
      })),
      users_by_day: usersByDay.map((item) => ({
        date: item._id,
        count: item.count,
      })),
      rides_by_day: ridesByDay.map((item) => ({
        date: item._id,
        count: item.count,
      })),
      rides_by_hour: ridesByHour.map((item) => ({ hour: item._id, count: item.count })),
      conversion: {
        requested: requestedCount,
        completed: completedInPeriod,
        cancelled: cancelledInPeriod,
        in_progress: acceptedOrProgress,
        total: totalRidesInPeriod,
        conversion_rate_percent: conversion_rate,
      },
    },
  });
});

/**
 * List users - GET /api/admin/users
 */
export const listUsers = asyncHandler(async (req, res) => {
  const { page = 1, limit = 20, role, status, search } = req.query;
  const skip = (page - 1) * limit;

  const filter = {};

  if (role) {
    filter.role = role;
  }

  if (status === 'active') {
    filter.isActive = true;
  } else if (status === 'inactive') {
    filter.isActive = false;
  }

  if (search) {
    const safeSearch = escapeRegex(search);
    if (safeSearch) {
      filter.$or = [
        { name: { $regex: safeSearch, $options: 'i' } },
        { email: { $regex: safeSearch, $options: 'i' } },
        { phone: { $regex: safeSearch, $options: 'i' } },
      ];
    }
  }

  const users = await User.find(filter)
    .select('-password')
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(parseInt(limit));

  const total = await User.countDocuments(filter);

  // For drivers, attach driver verification status (app and admin use this; only admin approves drivers)
  const driverUserIds = users.filter((u) => u.role === 'driver').map((u) => u._id);
  const drivers = driverUserIds.length
    ? await Driver.find({ user: { $in: driverUserIds } }).select('user verificationStatus documentsVerified').lean()
    : [];
  const driverByUserId = Object.fromEntries(drivers.map((d) => [d.user.toString(), d]));

  const riderIds = users.filter((u) => u.role === 'passenger').map((u) => u._id);
  const riderWallets = riderIds.length
    ? await UserWallet.find({ userId: { $in: riderIds } }).select('userId availableBalance heldBalance').lean()
    : [];
  const walletByUserId = Object.fromEntries(riderWallets.map((w) => [w.userId.toString(), w]));

  const usersPayload = users.map((user) => {
    const out = formatUserResponse(user);
    const w = walletByUserId[user._id.toString()];
    if (w) out.balance = Number(w.availableBalance) || 0; // wallet is the balance; User.balance is only a mirror
    if (user.role === 'driver') {
      const dr = driverByUserId[user._id.toString()];
      out.driver_verification_status = dr?.verificationStatus || 'pending';
      out.driver_documents_verified = !!dr?.documentsVerified;
    }
    return out;
  });

  res.json({
    status: 'success',
    data: {
      users: usersPayload,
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
 * Get user details - GET /api/admin/users/:id
 */
export const getUserDetails = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const user = await User.findById(id).select('-password');
  if (!user) {
    throw new NotFoundError('User');
  }

  // Get user statistics
  const totalRides = await Ride.countDocuments({ rider: id });
  const completedRides = await Ride.countDocuments({ rider: id, status: 'completed' });
  const totalSpent = await Payment.aggregate([
    { $match: { user: user._id, status: 'completed', amount: { $gt: 0 } } },
    { $group: { _id: null, total: { $sum: '$amount' } } },
  ]);

  // Get driver info if user is a driver
  let driver = null;
  if (user.role === 'driver') {
    driver = await Driver.findOne({ user: id });
  }

  const userOut = formatUserResponse(user);
  if (user.role === 'passenger') {
    const bal = await getRiderBalance(id);
    userOut.balance = bal.available; // wallet is the balance
    userOut.held_balance = bal.held;
    userOut.balance_source = bal.source;
    userOut.balance_mirror = user.balance || 0; // legacy User.balance, for spotting drift
  }

  res.json({
    status: 'success',
    data: {
      user: userOut,
      statistics: {
        total_rides: totalRides,
        completed_rides: completedRides,
        total_spent: totalSpent[0]?.total || 0,
      },
      driver: driver ? formatDriverResponse(driver) : null,
    },
  });
});

/**
 * Update user - PATCH /api/admin/users/:id
 */
export const updateUser = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const updateData = req.body;

  const user = await User.findById(id);
  if (!user) {
    throw new NotFoundError('User');
  }

  // Update allowed fields
  if (updateData.name) user.name = updateData.name;
  if (updateData.email) {
    // Check if email is already taken
    const existingUser = await User.findOne({ email: updateData.email.toLowerCase(), _id: { $ne: id } });
    if (existingUser) {
      throw new ConflictError('Email is already in use');
    }
    user.email = updateData.email.toLowerCase();
  }
  if (updateData.phone) {
    // Check if phone is already taken
    const existingUser = await User.findOne({ phone: updateData.phone, _id: { $ne: id } });
    if (existingUser) {
      throw new ConflictError('Phone is already in use');
    }
    user.phone = updateData.phone;
  }
  if (updateData.role) user.role = updateData.role;
  if (updateData.isActive !== undefined) user.isActive = updateData.isActive;
  if (updateData.isVerified !== undefined) user.isVerified = updateData.isVerified;
  // A rider's balance is the wallet. Changing it is a signed, reasoned, audited adjustment, never a bare field write.
  let balanceAdjustment = null;
  if (updateData.balance !== undefined) {
    if (user.role !== 'passenger') {
      // Drivers' money lives in DriverWallet; this endpoint never writes a balance for them.
      if (Number(updateData.balance) !== (Number(user.balance) || 0)) {
        throw new ValidationError('Balance can only be adjusted for riders');
      }
    } else {
      const { available } = await getRiderBalance(id);
      const delta = Math.round((Number(updateData.balance) - available) * 100) / 100;
      if (delta !== 0) {
        const reason = String(updateData.balanceReason || '').trim();
        if (reason.length < 3) {
          throw new ValidationError('balanceReason is required when changing a rider balance');
        }
        balanceAdjustment = { delta, reason, before: available };
      }
    }
  }

  await user.save();

  if (balanceAdjustment) {
    const result = await adjustRiderBalance(id, balanceAdjustment.delta, {
      reason: balanceAdjustment.reason,
      adminId: req.user._id,
      // Only set when the client sends one (retry of the same request); a plain edit is protected by the delta itself.
      idempotencyKey: req.get?.('Idempotency-Key') ? `admin:balance:${id}:${req.get('Idempotency-Key')}` : undefined,
    });
    await logAdminAction({
      adminId: req.user._id,
      adminEmail: req.user.email,
      action: 'wallet_adjust',
      resourceType: 'user',
      resourceId: id,
      details: {
        before: balanceAdjustment.before,
        after: result.balanceAfter,
        delta: balanceAdjustment.delta,
        reason: balanceAdjustment.reason,
      },
      req,
    });
  }

  // When admin approves a driver, set Driver.verificationStatus so app and admin stay in sync
  if (updateData.isVerified === true && user.role === 'driver') {
    const driver = await Driver.findOne({ user: id });
    if (driver) {
      driver.verificationStatus = 'approved';
      driver.documentsVerified = true;
      driver.rejectionReason = null;
      driver.isAvailable = true;
      driver.isOnline = true;
      driver.lastActiveAt = new Date();
      const dayKey = new Date().toISOString().slice(0, 10);
      driver.statsDate = dayKey;
      driver.todayOnlineMs = 0;
      driver.onlineSessionStartedAt = new Date();
      await driver.save();
      try {
        provisionDvaAsync(id);
      } catch (dvaErr) {
        logger.warn(`DVA provisioning after user approve failed for ${id}: ${dvaErr.message}`);
      }
      try {
        await getOrCreateWallet(driver._id, 'NGN');
        logger.info(`DriverWallet provisioned for approved driver ${driver._id}`);
      } catch (walletErr) {
        logger.warn(`Wallet provisioning after driver approve failed for ${driver._id}: ${walletErr.message}`);
      }
    }
  }

  logger.info(`User ${id} updated by admin ${req.user._id}`);

  res.json({
    status: 'success',
    message: 'User updated successfully',
    data: {
      user: formatUserResponse(user),
    },
  });
});

/**
 * Activate user - PATCH /api/admin/users/:id/activate
 */
export const activateUser = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const user = await User.findById(id);
  if (!user) {
    throw new NotFoundError('User');
  }

  user.isActive = true;
  await user.save();

  await logAdminAction({
    adminId: req.user._id,
    adminEmail: req.user.email,
    action: 'user_activate',
    resourceType: 'user',
    resourceId: id,
    details: { userId: id, email: user.email },
    req,
  });
  logger.info(`User ${id} activated by admin ${req.user._id}`);

  res.json({
    status: 'success',
    message: 'User activated successfully',
    data: {
      user: formatUserResponse(user),
    },
  });
});

/**
 * Deactivate user - PATCH /api/admin/users/:id/deactivate
 */
export const deactivateUser = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const user = await User.findById(id);
  if (!user) {
    throw new NotFoundError('User');
  }

  user.isActive = false;
  await user.save();

  await logAdminAction({
    adminId: req.user._id,
    adminEmail: req.user.email,
    action: 'user_deactivate',
    resourceType: 'user',
    resourceId: id,
    details: { userId: id, email: user.email },
    req,
  });
  logger.info(`User ${id} deactivated by admin ${req.user._id}`);

  res.json({
    status: 'success',
    message: 'User deactivated successfully',
    data: {
      user: formatUserResponse(user),
    },
  });
});

/**
 * Suspend a driver - PATCH /api/admin/drivers/:id/suspend
 *
 * Driver-only counterpart of deactivateUser. :id may be the Driver id or the
 * driver's User id. It refuses any user whose role is not 'driver', so it can
 * never suspend a passenger or an admin. Already-suspended drivers are a no-op.
 */
export const suspendDriver = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const driverDoc = await Driver.findById(id).select('user').lean();
  const userId = driverDoc?.user || id;

  const user = await User.findOne({ _id: userId, role: 'driver' });
  if (!user) {
    throw new NotFoundError('Driver');
  }

  if (user.isActive) {
    user.isActive = false;
    await user.save();

    await logAdminAction({
      adminId: req.user._id,
      adminEmail: req.user.email,
      action: 'user_deactivate',
      resourceType: 'user',
      resourceId: user._id.toString(),
      details: { userId: user._id.toString(), email: user.email, via: 'driver_suspend' },
      req,
    });
    logger.info(`Driver user ${user._id} suspended by admin ${req.user._id}`);
  }

  res.json({
    status: 'success',
    message: 'Driver suspended successfully',
    data: {
      user: formatUserResponse(user),
    },
  });
});

/**
 * Delete user - DELETE /api/admin/users/:id
 */
export const deleteUser = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const user = await User.findById(id);
  if (!user) {
    throw new NotFoundError('User');
  }

  const releasedPhone = user.phone;
  const releasedEmail = user.email;
  await user.softDelete();

  await logAdminAction({
    adminId: req.user._id,
    adminEmail: req.user.email,
    action: 'user_delete',
    resourceType: 'user',
    resourceId: id,
    details: { userId: id, email: releasedEmail, phone: releasedPhone },
    req,
  });
  logger.info(`User ${id} deleted by admin ${req.user._id}`);

  res.json({
    status: 'success',
    message: 'User deleted successfully',
  });
});

/**
 * Pending agent requests to erase a registration they created.
 * GET /api/admin/void-requests
 */
export const listVoidRequests = asyncHandler(async (req, res) => {
  const pageNum = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limitNum = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 20));
  const skip = (pageNum - 1) * limitNum;
  const filter = { 'voidRequest.status': 'pending' };
  const [drivers, total] = await Promise.all([
    Driver.find(filter)
      .sort({ 'voidRequest.requestedAt': -1 })
      .skip(skip)
      .limit(limitNum)
      .populate('user', 'name phone email')
      .populate({
        path: 'voidRequest.requestedBy',
        select: 'name',
        populate: { path: 'user', select: 'name phone email' },
      })
      .lean(),
    Driver.countDocuments(filter),
  ]);

  res.json({
    status: 'success',
    data: {
      void_requests: drivers.map((driver) => {
        const agent = driver.voidRequest?.requestedBy;
        return {
          driver_id: driver._id.toString(),
          reason: driver.voidRequest?.reason || '',
          requested_at: driver.voidRequest?.requestedAt || null,
          user: driver.user
            ? {
                user_id: driver.user._id?.toString(),
                name: driver.user.name || null,
                phone: driver.user.phone || null,
                email: driver.user.email || null,
              }
            : null,
          agent: agent
            ? {
                agent_id: agent._id?.toString(),
                name: agent.name || agent.user?.name || null,
                phone: agent.user?.phone || null,
              }
            : null,
        };
      }),
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        pages: Math.ceil(total / limitNum) || 1,
      },
    },
  });
});

/**
 * Approve permanently deletes an unused registration. Reject leaves it in place.
 * A rejected flag can be requested again later.
 * POST /api/admin/void-requests/:driverId/resolve
 */
export const resolveVoidRequest = asyncHandler(async (req, res) => {
  const { driverId } = req.params;
  const action = String(req.body?.action || '').trim();
  const adminNote = String(req.body?.note || req.body?.adminNote || '').trim() || null;
  if (!['approve', 'reject'].includes(action)) {
    throw new ValidationError('Action must be approve or reject');
  }

  const driver = await Driver.findById(driverId);
  if (!driver || driver.voidRequest?.status !== 'pending') {
    throw new NotFoundError('Void request');
  }

  if (action === 'reject') {
    driver.voidRequest.status = 'rejected';
    driver.voidRequest.adminNote = adminNote;
    driver.voidRequest.resolvedAt = new Date();
    driver.voidRequest.resolvedBy = req.user._id;
    driver.markModified('voidRequest');
    await driver.save();
    await logAdminAction({
      adminId: req.user._id,
      adminEmail: req.user.email,
      action: 'void_registration_reject',
      resourceType: 'driver',
      resourceId: driver._id.toString(),
      details: {
        driverId: driver._id.toString(),
        userId: driver.user?.toString(),
        reason: driver.voidRequest.reason,
        adminNote,
      },
      req,
    });
    return res.json({ status: 'success', message: 'Void request rejected. The registration is unchanged.' });
  }

  const user = await User.findById(driver.user);
  if (!user) {
    throw new NotFoundError('User');
  }
  const [driverRides, riderRides, walletTx, driverWallet, userWallet, funding, payments] = await Promise.all([
    Ride.countDocuments({ driver: driver._id }),
    Ride.countDocuments({ rider: user._id }),
    Transaction.countDocuments({ driverId: driver._id }),
    DriverWallet.findOne({ driverId: driver._id }).lean(),
    UserWallet.findOne({ userId: user._id }).lean(),
    WalletFundingTransaction.countDocuments({ user: user._id }),
    Payment.countDocuments({ user: user._id }),
  ]);
  if (driverRides > 0 || riderRides > 0) {
    throw new ValidationError(
      'This driver has ride history and cannot be voided — use the normal deactivate/delete flow instead.'
    );
  }
  const available = Number(driverWallet?.availableBalance) || 0;
  const pending = Number(driverWallet?.pendingBalance) || 0;
  const riderAvailable = Number(userWallet?.availableBalance) || 0;
  const riderHeld = Number(userWallet?.heldBalance) || 0;
  if (available > 0 || pending > 0 || riderAvailable > 0 || riderHeld > 0) {
    throw new ValidationError('This wallet still has a balance, so the registration cannot be voided.');
  }
  if (walletTx > 0 || funding > 0 || payments > 0) {
    throw new ValidationError('This account has payment or wallet records, so the registration cannot be voided.');
  }

  const reason = driver.voidRequest.reason;
  const session = await mongoose.startSession();
  try {
    session.startTransaction();
    await Driver.deleteOne({ _id: driver._id }, { session });
    await DriverKyc.deleteOne({ userId: user._id }, { session });
    await DriverVehicle.deleteOne({ userId: user._id }, { session });
    await DriverSecurity.deleteOne({ userId: user._id }, { session });
    if (driverWallet) await DriverWallet.deleteOne({ driverId: driver._id }, { session });
    if (userWallet) await UserWallet.deleteOne({ userId: user._id }, { session });
    await UserDevice.deleteMany({ userId: user._id }, { session });
    await UserSession.deleteMany({ userId: user._id }, { session });
    await User.deleteOne({ _id: user._id }, { session });
    await session.commitTransaction();
  } catch (err) {
    await session.abortTransaction().catch(() => {});
    logger.error(`VOID FAILED for driver ${driver._id}, user ${user._id}: ${err.message}`);
    throw new ValidationError('The registration could not be voided. Nothing was deleted.');
  } finally {
    session.endSession();
  }

  await logAdminAction({
    adminId: req.user._id,
    adminEmail: req.user.email,
    action: 'void_registration_approve',
    resourceType: 'driver',
    resourceId: driver._id.toString(),
    details: {
      driverId: driver._id.toString(),
      userId: user._id.toString(),
      phone: user.phone,
      email: user.email,
      reason,
      adminNote,
    },
    req,
  });

  res.json({
    status: 'success',
    message: 'Registration voided. That phone and email can be used again.',
  });
});

/**
 * List drivers - GET /api/admin/drivers
 */
export const listDrivers = asyncHandler(async (req, res) => {
  const { page = 1, limit = 20, status, verificationStatus, search, agentId } = req.query;
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.max(1, parseInt(limit, 10) || 20);
  const skip = (pageNum - 1) * limitNum;
  const userFilter = { role: 'driver' };

  if (agentId && mongoose.Types.ObjectId.isValid(agentId)) {
    const referred = await Driver.find({ referredByAgentId: agentId }).select('user').lean();
    userFilter._id = { $in: referred.map((d) => d.user) };
  }

  if (search) {
    const safeSearch = escapeRegex(search);
    if (safeSearch) {
      userFilter.$or = [
        { name: { $regex: safeSearch, $options: 'i' } },
        { email: { $regex: safeSearch, $options: 'i' } },
        { phone: { $regex: safeSearch, $options: 'i' } },
      ];
    }
  }

  const users = await User.find(userFilter)
    .select('name email phone profileImage isActive rating onboardingStage kycStatus createdAt')
    .sort({ createdAt: -1 })
    .lean();

  const userIds = users.map((user) => user._id);
  const [drivers, kycDocs, vehicleDocs] = await Promise.all([
    Driver.find({ user: { $in: userIds } }).populate('vehicleDetails.vehicleType').lean(),
    DriverKyc.find({ userId: { $in: userIds } }).lean(),
    DriverVehicle.find({ userId: { $in: userIds } }).populate('vehicleType').lean(),
  ]);

  const driverMap = new Map(drivers.map((driver) => [driver.user.toString(), driver]));
  const kycMap = new Map(kycDocs.map((doc) => [doc.userId.toString(), doc]));
  const vehicleMap = new Map(vehicleDocs.map((doc) => [doc.userId.toString(), doc]));
  const freshnessSeconds = await locationFreshnessSeconds();

  const matchedDrivers = users
    .map((user) => formatDriverCandidateResponse({
      user,
      driver: driverMap.get(user._id.toString()) || null,
      driverKyc: kycMap.get(user._id.toString()) || null,
      driverVehicle: vehicleMap.get(user._id.toString()) || null,
    }, freshnessSeconds))
    .filter((driver) => {
      if (verificationStatus && driver.verification_status !== verificationStatus) {
        return false;
      }
      if (status === 'online' && !driver.is_online) {
        return false;
      }
      if (status === 'offline' && driver.is_online) {
        return false;
      }
      return true;
    });

  const total = matchedDrivers.length;
  const paginatedDrivers = matchedDrivers.slice(skip, skip + limitNum);

  res.json({
    status: 'success',
    data: {
      drivers: paginatedDrivers,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        pages: Math.ceil(total / limitNum),
      },
    },
  });
});

/**
 * Get driver details - GET /api/admin/drivers/:id
 */
export const getDriverDetails = asyncHandler(async (req, res) => {
  const { id } = req.params;
  let user = null;
  let driverKyc = null;
  let driverVehicle = null;

  let driver = await Driver.findById(id)
    .populate('user', 'name email phone profileImage rating isActive')
    .populate('vehicleDetails.vehicleType');

  if (!driver) {
    driver = await Driver.findOne({ user: id })
      .populate('user', 'name email phone profileImage rating isActive')
      .populate('vehicleDetails.vehicleType');
  }

  if (driver?.user) {
    user = driver.user;
    [driverKyc, driverVehicle] = await Promise.all([
      DriverKyc.findOne({ userId: user._id }).lean(),
      DriverVehicle.findOne({ userId: user._id }).populate('vehicleType').lean(),
    ]);
  }

  if (!driver) {
    user = await User.findOne({ _id: id, role: 'driver' })
      .select('name email phone profileImage rating isActive onboardingStage kycStatus createdAt')
      .lean();

    if (!user) {
      throw new NotFoundError('Driver');
    }

    [driverKyc, driverVehicle] = await Promise.all([
      DriverKyc.findOne({ userId: user._id }).lean(),
      DriverVehicle.findOne({ userId: user._id }).populate('vehicleType').lean(),
    ]);

    const freshnessSeconds = await locationFreshnessSeconds();
    return res.json({
      status: 'success',
      data: {
        driver: formatDriverCandidateResponse({
          user,
          driver: null,
          driverKyc,
          driverVehicle,
        }, freshnessSeconds),
        statistics: {
          total_rides: 0,
          completed_rides: 0,
          cancelled_rides: 0,
          total_earnings: 0,
          acceptance_rate: 0,
          cancellation_rate: 0,
          rating: user.rating || 0,
        },
        review: buildDriverReviewPayload({
          user,
          driver: null,
          driverKyc,
          driverVehicle,
        }),
      },
    });
  }

  // Get driver statistics
  const totalRides = await Ride.countDocuments({ driver: driver._id });
  const completedRides = await Ride.countDocuments({ driver: driver._id, status: 'completed' });
  const cancelledRides = await Ride.countDocuments({ driver: driver._id, status: 'cancelled' });
  const totalEarnings = await Payment.aggregate([
    { $match: { user: driver.user._id, status: 'completed', amount: { $gt: 0 } } },
    { $group: { _id: null, total: { $sum: '$amount' } } },
  ]);

  const freshnessSeconds = await locationFreshnessSeconds();
  res.json({
    status: 'success',
    data: {
      driver: formatDriverResponse(driver, freshnessSeconds),
      statistics: {
        total_rides: totalRides,
        completed_rides: completedRides,
        cancelled_rides: cancelledRides,
        total_earnings: totalEarnings[0]?.total || 0,
        acceptance_rate: driver.acceptanceRate,
        cancellation_rate: driver.cancellationRate,
        rating: driver.rating,
      },
      review: buildDriverReviewPayload({
        user,
        driver,
        driverKyc,
        driverVehicle,
      }),
    },
  });
});

/**
 * Verify driver - PATCH /api/admin/drivers/:id/verify
 */
export const verifyDriver = asyncHandler(async (req, res) => {
  const { id } = req.params;

  let driver = await Driver.findById(id).populate('user');
  if (!driver) {
    driver = await Driver.findOne({ user: id }).populate('user');
  }
  if (!driver) {
    throw new NotFoundError('Driver');
  }

  driver.documentsVerified = true;
  driver.verificationStatus = 'approved';
  driver.rejectionReason = null;
  driver.isAvailable = true;
  driver.isOnline = true;
  driver.lastActiveAt = new Date();
  const dayKey = new Date().toISOString().slice(0, 10);
  driver.statsDate = dayKey;
  driver.todayOnlineMs = 0;
  driver.onlineSessionStartedAt = new Date();
  await driver.save();

  // Update user role if needed
  if (driver.user.role !== 'driver') {
    driver.user.role = 'driver';
    await driver.user.save();
  }

  // Send notification to driver
  try {
    const { createNotification } = await import('../services/notificationService.js');
    await createNotification(
      driver.user,
      'account_verified',
      'Driver Account Verified',
      'Congratulations! Your driver account has been verified and approved. You can now start accepting rides.',
      { driverId: driver._id.toString() }
    );
  } catch (error) {
    logger.error(`Failed to send verification notification to driver ${id}: ${error.message}`);
    // Don't fail verification if notification fails
  }

  // Create DVA for driver only when approved (Paystack DVA for wallet top-ups)
  try {
    provisionDvaAsync(driver.user._id);
  } catch (dvaErr) {
    logger.warn(`DVA provisioning after driver approve failed for ${driver.user._id}: ${dvaErr.message}`);
  }
  try {
    await getOrCreateWallet(driver._id, 'NGN');
    logger.info(`DriverWallet provisioned for approved driver ${driver._id}`);
  } catch (walletErr) {
    logger.warn(`Wallet provisioning after driver approve failed for ${driver._id}: ${walletErr.message}`);
  }

  await logAdminAction({
    adminId: req.user._id,
    adminEmail: req.user.email,
    action: 'driver_approve',
    resourceType: 'driver',
    resourceId: id,
    details: { driverId: id, userId: driver.user._id.toString() },
    req,
  });
  logger.info(`Driver ${id} verified by admin ${req.user._id}`);

  res.json({
    status: 'success',
    message: 'Driver verified successfully',
    data: {
      driver: formatDriverResponse(driver),
    },
  });
});

/**
 * Reject driver - PATCH /api/admin/drivers/:id/reject
 */
export const rejectDriver = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { reason } = req.body;

  if (!reason) {
    throw new ValidationError('Rejection reason is required');
  }

  let driver = await Driver.findById(id).populate('user');
  if (!driver) {
    driver = await Driver.findOne({ user: id }).populate('user');
  }
  if (!driver) {
    throw new NotFoundError('Driver');
  }

  driver.documentsVerified = false;
  driver.verificationStatus = 'rejected';
  driver.rejectionReason = reason;
  await driver.save();

  // Send notification to driver
  try {
    const { createNotification } = await import('../services/notificationService.js');
    await createNotification(
      driver.user,
      'account_rejected',
      'Driver Account Verification Rejected',
      `Your driver account verification was rejected. Reason: ${reason}. Please review your documents and resubmit.`,
      { driverId: driver._id.toString(), reason }
    );
  } catch (error) {
    logger.error(`Failed to send rejection notification to driver ${id}: ${error.message}`);
    // Don't fail rejection if notification fails
  }

  await logAdminAction({
    adminId: req.user._id,
    adminEmail: req.user.email,
    action: 'driver_reject',
    resourceType: 'driver',
    resourceId: id,
    details: { driverId: id, reason },
    req,
  });
  logger.info(`Driver ${id} rejected by admin ${req.user._id}. Reason: ${reason}`);

  res.json({
    status: 'success',
    message: 'Driver rejected successfully',
    data: {
      driver: formatDriverResponse(driver),
    },
  });
});

/**
 * Approve driver KYC (identity) - PATCH /api/admin/drivers/kyc/:userId/approve
 */
export const approveDriverKyc = asyncHandler(async (req, res) => {
  const { userId } = req.params;
  const kyc = await DriverKyc.findOneAndUpdate(
    { userId },
    { verificationStatus: 'verified', rejectionReason: null, reviewRequestedAt: null },
    { new: true }
  );
  if (!kyc) throw new NotFoundError('Driver KYC record');
  await syncDriverVerificationStatus(userId, {
    adminId: req.user._id,
    adminEmail: req.user.email,
    trigger: 'kyc_approve',
    req,
  });
  await logAdminAction({
    adminId: req.user._id,
    adminEmail: req.user.email,
    action: 'driver_kyc_approve',
    resourceType: 'driver_kyc',
    resourceId: kyc._id.toString(),
    details: { userId },
    req,
  });
  res.json({ status: 'success', message: 'Identity KYC approved' });
});

/**
 * Reject driver KYC - PATCH /api/admin/drivers/kyc/:userId/reject
 */
export const rejectDriverKyc = asyncHandler(async (req, res) => {
  const { userId } = req.params;
  const { reason } = req.body || {};
  const kyc = await DriverKyc.findOneAndUpdate(
    { userId },
    { verificationStatus: 'rejected', rejectionReason: reason || 'Rejected by admin' },
    { new: true }
  );
  if (!kyc) throw new NotFoundError('Driver KYC record');
  await syncDriverVerificationStatus(userId, {
    adminId: req.user._id,
    adminEmail: req.user.email,
    trigger: 'kyc_reject',
    req,
  });
  await logAdminAction({
    adminId: req.user._id,
    adminEmail: req.user.email,
    action: 'driver_kyc_reject',
    resourceType: 'driver_kyc',
    resourceId: kyc._id.toString(),
    details: { userId, reason: reason || 'Rejected by admin' },
    req,
  });
  res.json({ status: 'success', message: 'Identity KYC rejected' });
});

/**
 * Approve driver vehicle - PATCH /api/admin/drivers/vehicle/:userId/approve
 */
export const approveDriverVehicle = asyncHandler(async (req, res) => {
  const { userId } = req.params;
  const vehicle = await DriverVehicle.findOneAndUpdate(
    { userId },
    { verificationStatus: 'verified', rejectionReason: null, reviewRequestedAt: null },
    { new: true }
  );
  if (!vehicle) throw new NotFoundError('Driver vehicle record');
  await syncDriverVerificationStatus(userId, {
    adminId: req.user._id,
    adminEmail: req.user.email,
    trigger: 'vehicle_approve',
    req,
  });
  await logAdminAction({
    adminId: req.user._id,
    adminEmail: req.user.email,
    action: 'driver_vehicle_approve',
    resourceType: 'driver_vehicle',
    resourceId: vehicle._id.toString(),
    details: { userId },
    req,
  });
  res.json({ status: 'success', message: 'Vehicle verified' });
});

/**
 * Reject driver vehicle - PATCH /api/admin/drivers/vehicle/:userId/reject
 */
export const rejectDriverVehicle = asyncHandler(async (req, res) => {
  const { userId } = req.params;
  const { reason } = req.body || {};
  const vehicle = await DriverVehicle.findOneAndUpdate(
    { userId },
    { verificationStatus: 'rejected', rejectionReason: reason || 'Rejected by admin' },
    { new: true }
  );
  if (!vehicle) throw new NotFoundError('Driver vehicle record');
  await syncDriverVerificationStatus(userId, {
    adminId: req.user._id,
    adminEmail: req.user.email,
    trigger: 'vehicle_reject',
    req,
  });
  await logAdminAction({
    adminId: req.user._id,
    adminEmail: req.user.email,
    action: 'driver_vehicle_reject',
    resourceType: 'driver_vehicle',
    resourceId: vehicle._id.toString(),
    details: { userId, reason: reason || 'Rejected by admin' },
    req,
  });
  res.json({ status: 'success', message: 'Vehicle rejected' });
});

async function syncDriverVerificationStatus(userId, audit = {}) {
  const [kyc, vehicle, driver] = await Promise.all([
    DriverKyc.findOne({ userId }).lean(),
    DriverVehicle.findOne({ userId }).lean(),
    Driver.findOne({ user: userId }),
  ]);
  const beforeStatus = driver?.verificationStatus || 'pending';
  const next = decideDriverVerification({
    driverStatus: beforeStatus,
    documentsVerified: Boolean(driver?.documentsVerified),
    rejectionReason: driver?.rejectionReason || null,
    kycStatus: kyc?.verificationStatus || null,
    vehicleStatus: vehicle?.verificationStatus || null,
    kycRejectionReason: kyc?.rejectionReason || null,
    vehicleRejectionReason: vehicle?.rejectionReason || null,
  });

  const user = await User.findById(userId);
  if (user && user.kycStatus !== next.userKycStatus) {
    user.kycStatus = next.userKycStatus;
    await user.save();
  }

  if (driver && next.changed) {
    driver.documentsVerified = next.documentsVerified;
    driver.verificationStatus = next.verificationStatus;
    driver.rejectionReason = next.rejectionReason;
    if (next.promoted) {
      driver.isAvailable = true;
      driver.isOnline = true;
      driver.lastActiveAt = new Date();
      const dayKey = new Date().toISOString().slice(0, 10);
      driver.statsDate = dayKey;
      driver.todayOnlineMs = 0;
      driver.onlineSessionStartedAt = new Date();
    }
    await driver.save();
  }

  if (next.demoted) {
    logger.warn(
      `Driver verification demoted for user ${userId}: ${beforeStatus} -> ${next.verificationStatus} via ${audit.trigger || 'sync'}`
    );
    if (audit.adminId) {
      await logAdminAction({
        adminId: audit.adminId,
        adminEmail: audit.adminEmail,
        action: 'driver_verification_demote',
        resourceType: 'driver',
        resourceId: driver?._id?.toString() || String(userId),
        details: {
          userId: String(userId),
          trigger: audit.trigger || null,
          before: beforeStatus,
          after: next.verificationStatus,
          kycStatus: kyc?.verificationStatus || null,
          vehicleStatus: vehicle?.verificationStatus || null,
          rejectionReason: next.rejectionReason,
        },
        req: audit.req,
      });
    }
  }

  if (next.userKycStatus === 'verified' && user && !user.topupAccountNumber) {
    provisionDvaAsync(userId);
  }
}

/**
 * Get driver earnings - GET /api/admin/drivers/:id/earnings
 */
export const getDriverEarnings = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { period = 'all' } = req.query;

  const driver = await Driver.findById(id).populate('user');
  if (!driver) {
    throw new NotFoundError('Driver');
  }

  const now = new Date();
  let startDate = null;

  switch (period) {
    case 'today':
      startDate = new Date(now.setHours(0, 0, 0, 0));
      break;
    case 'week':
      startDate = new Date(now.setDate(now.getDate() - 7));
      break;
    case 'month':
      startDate = new Date(now.setMonth(now.getMonth() - 1));
      break;
    case 'year':
      startDate = new Date(now.setFullYear(now.getFullYear() - 1));
      break;
  }

  const matchFilter = {
    user: driver.user._id,
    status: 'completed',
    amount: { $gt: 0 },
  };

  if (startDate) {
    matchFilter.createdAt = { $gte: startDate };
  }

  const earnings = await Payment.aggregate([
    { $match: matchFilter },
    {
      $group: {
        _id: null,
        total: { $sum: '$amount' },
        count: { $sum: 1 },
      },
    },
  ]);

  res.json({
    status: 'success',
    data: {
      driver_id: driver._id.toString(),
      period,
      earnings: {
        total: earnings[0]?.total || 0,
        transactions: earnings[0]?.count || 0,
        currency: 'NGN',
      },
      driver_earnings: driver.earnings,
    },
  });
});

/**
 * Get driver rides - GET /api/admin/drivers/:id/rides
 */
export const getDriverRides = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { page = 1, limit = 20, status } = req.query;
  const skip = (page - 1) * limit;

  const filter = { driver: id };

  if (status) {
    filter.status = status;
  }

  const rides = await Ride.find(filter)
    .populate('rider', 'name phone profileImage')
    .populate('vehicleType')
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(parseInt(limit));

  const total = await Ride.countDocuments(filter);

  res.json({
    status: 'success',
    data: {
      rides: rides.map((ride) => formatRideResponse(ride)),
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
 * List rides - GET /api/admin/rides
 */
export const listRides = asyncHandler(async (req, res) => {
  const { page = 1, limit = 20, status, dateFrom, dateTo, search, arrival_flagged, flag } = req.query;
  const skip = (page - 1) * limit;

  const filter = {};

  if (status) {
    filter.status = status;
  }

  if (dateFrom || dateTo) {
    filter.createdAt = {};
    if (dateFrom) filter.createdAt.$gte = new Date(dateFrom);
    if (dateTo) filter.createdAt.$lte = new Date(dateTo);
  }

  // Optional: surface flagged arrivals in admin dashboard filtering
  if (arrival_flagged === 'true' || arrival_flagged === true) {
    filter.arrival_flagged = true;
  }

  // Optional: filter by ride.flag (only the trip-ending flags are exposed here)
  const DROPOFF_FILTER_FLAGS = ['dropoff_far_from_destination', 'dropoff_unverified', 'dropoff_disputed'];
  if (flag) {
    if (!DROPOFF_FILTER_FLAGS.includes(String(flag))) {
      throw new ValidationError('Unknown flag filter');
    }
    filter.flag = String(flag);
  }

  let ridesQuery = Ride.find(filter)
    .populate('rider', 'name phone email')
    .populate({ path: 'driver', populate: { path: 'user', select: 'name phone email' } })
    .populate('vehicleType')
    .sort({ createdAt: -1 });

  if (search) {
    const safeSearch = escapeRegex(search);
    if (safeSearch) {
      ridesQuery = ridesQuery.where('rider').in(
        await User.find({
          $or: [
            { name: { $regex: safeSearch, $options: 'i' } },
            { email: { $regex: safeSearch, $options: 'i' } },
            { phone: { $regex: safeSearch, $options: 'i' } },
          ],
        }).distinct('_id')
      );
    }
  }

  const rides = await ridesQuery.skip(skip).limit(parseInt(limit));
  const total = await Ride.countDocuments(filter);

  res.json({
    status: 'success',
    data: {
      rides: rides.map((ride) => formatRideResponse(ride)),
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
 * Admin force-complete a stuck ride.
 * POST /api/admin/rides/:rideId/complete
 */
export const adminForceCompleteRide = asyncHandler(async (req, res) => {
  const { rideId } = req.params;
  const { reason, adminNote } = req.body || {};

  let ride = await Ride.findById(rideId);
  if (!ride) {
    throw new NotFoundError('Ride');
  }

  const COMPLETABLE_STATUSES = ['in-progress', 'issue_flagged', 'driver_offline'];
  if (!COMPLETABLE_STATUSES.includes(ride.status)) {
    throw new ValidationError(
      'Only in-progress or flagged rides can be completed from admin.'
    );
  }

  const completedAt = new Date();
  const claim = await Ride.updateOne(
    { _id: ride._id, status: { $in: COMPLETABLE_STATUSES } },
    {
      $set: {
        status: 'completed',
        completed_by: 'admin',
        completion_reason: 'admin_resolved',
        flag: ride.flag || 'admin_completed',
        completedAt,
        adminNote: adminNote || null,
      },
      $push: {
        statusHistory: {
          status: 'completed',
          timestamp: completedAt,
          note: `Ride completed by admin${reason ? `: ${reason}` : ''}`,
        },
      },
    }
  );
  if (claim.modifiedCount !== 1) {
    throw new ConflictError('This ride was just completed or changed. Refresh and check again.');
  }
  ride = await Ride.findById(ride._id);

  if (ride.driver) {
    try {
      const { restoreDriverAvailabilityAfterTrip } = await import('../services/driverAvailabilityService.js');
      await restoreDriverAvailabilityAfterTrip(ride.driver);
    } catch (err) {
      logger.warn(`Admin force-complete: failed to restore driver for ride ${rideId}: ${err.message}`);
    }
  }

  // Immutable audit log (RideAuditLog pattern; must not break the request)
  try {
    await RideAuditLog.create({
      ride: ride._id,
      action: 'admin_force_complete',
      initiatedBy: req.user?._id || null,
      initiatedByRole: 'admin',
      details: { reason: reason || 'admin_resolved', note: adminNote || null },
    });
  } catch (err) {
    logger.error(`Ride audit log failed (admin_force_complete) for ride ${rideId}: ${err.message}`);
  }

  // Realtime emits (match mobile completion listeners)
  try {
    const socketService = getSocketService();
    if (socketService) {
      await socketService.emitRideCompleted(ride);
      await socketService.emitRideStatusUpdate(ride, 'completed', null);
    }
  } catch (err) {
    logger.warn(`Admin force-complete socket emits failed for ride ${rideId}: ${err.message}`);
  }
  try {
    if (ride?._id) {
      const payload = { rideId: ride._id.toString(), completedBy: 'admin', reason: reason || 'admin_resolved' };
      await safeTrigger(`private.ride.${ride._id.toString()}`, 'trip:completed', payload);
      await safeTrigger(`private.ride.${ride._id.toString()}`, 'ride.completed', payload);
    }
  } catch (err) {
    logger.warn(`Admin force-complete pusher emit failed for ride ${rideId}: ${err.message}`);
  }

  // Best-effort payment processing + receipt (same as rider force-complete callsite)
  try {
    const paymentResult = await processRidePayment(ride);
    if (paymentResult?.success && paymentResult?.payment?.status === 'completed') {
      await sendPaymentReceipt(ride, paymentResult.payment);
    }
  } catch (err) {
    logger.error(`Admin force-complete payment processing failed for ride ${rideId}: ${err.message}`);
  }

  return res.status(200).json({
    status: 'success',
    message: 'Ride completed successfully by admin',
    data: {
      ride_id: rideId,
      completed_by: 'admin',
      reason: reason || 'admin_resolved',
    },
  });
});

/**
 * Get ride details - GET /api/admin/rides/:id
 */
export const getRideDetails = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const ride = await Ride.findById(id)
    .populate('rider', 'name email phone profileImage rating')
    .populate({
      path: 'driver',
      select: 'licenseNumber vehicleDetails rating user',
      populate: { path: 'user', select: 'name email phone profileImage rating' },
    })
    .populate('vehicleType');

  if (!ride) {
    throw new NotFoundError('Ride');
  }

  // Get payment info
  const payment = await Payment.findOne({ ride: id });

  // Get review if exists
  const review = await Review.findOne({ ride: id });

  res.json({
    status: 'success',
    data: {
      ride: formatRideResponse(ride),
      allowed_next_statuses: RIDE_STATUS_TRANSITIONS[ride.status] || [],
      payment: payment ? {
        payment_id: payment._id.toString(),
        amount: payment.amount,
        method: payment.method,
        status: payment.status,
        transaction_id: payment.transactionId,
        created_at: payment.createdAt,
      } : null,
      review: review ? {
        review_id: review._id.toString(),
        rider_rating: review.riderRating,
        rider_review: review.riderReview,
        driver_rating: review.driverRating,
        driver_review: review.driverReview,
      } : null,
    },
  });
});

/**
 * Update ride - PATCH /api/admin/rides/:id
 */
export const updateRide = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const updateData = req.body || {};

  if (updateData.fare != null) {
    throw new ValidationError('Fare cannot be changed from admin.');
  }

  const ride = await Ride.findById(id);
  if (!ride) {
    throw new NotFoundError('Ride');
  }

  const newStatus = updateData.status;
  const reason = String(updateData.reason || '').trim();
  if (!reason) {
    throw new ValidationError('A reason is required to change ride status');
  }
  if (!canTransitionRideStatus(ride.status, newStatus)) {
    throw new ValidationError(
      `Invalid status transition: cannot change ride from "${ride.status}" to "${newStatus}"`
    );
  }

  const previousStatus = ride.status;
  ride.status = newStatus;
  ride.statusHistory.push({
    status: newStatus,
    timestamp: new Date(),
    note: `Status updated by admin: ${reason}`,
  });

  await ride.save();
  await ride.populate('rider', 'name phone profileImage');
  await ride.populate({ path: 'driver', populate: { path: 'user', select: 'name phone profileImage' } });
  await ride.populate('vehicleType');

  await logAdminAction({
    adminId: req.user._id,
    adminEmail: req.user.email,
    action: 'ride_status_update',
    resourceType: 'ride',
    resourceId: id,
    details: { from: previousStatus, to: newStatus, reason },
    req,
  });

  logger.info(`Ride ${id} status ${previousStatus} -> ${newStatus} by admin ${req.user._id}`);

  res.json({
    status: 'success',
    message: 'Ride updated successfully',
    data: {
      ride: formatRideResponse(ride),
      allowed_next_statuses: RIDE_STATUS_TRANSITIONS[ride.status] || [],
    },
  });
});

/**
 * Assign driver to pending ride - POST /api/admin/rides/:id/assign
 */
export const assignRideDriver = asyncHandler(async (req, res) => {
  const { id: rideId } = req.params;
  const { driverId } = req.body;

  const ride = await Ride.findById(rideId)
    .populate('rider', 'name phone')
    .populate('vehicleType');

  if (!ride) {
    throw new NotFoundError('Ride');
  }

  const allowedStatuses = ['requested', 'searching', 'no-driver-found'];
  if (!allowedStatuses.includes(ride.status)) {
    throw new ValidationError(`Cannot assign driver: ride status is "${ride.status}". Only requested or no-driver-found rides can be assigned.`);
  }

  if (ride.driver) {
    throw new ValidationError('Ride already has a driver assigned');
  }

  const driver = await Driver.findById(driverId)
    .populate('user', 'name phone profileImage')
    .populate('vehicleDetails.vehicleType');

  if (!driver) {
    throw new NotFoundError('Driver');
  }

  if (driver.verificationStatus !== 'approved') {
    throw new ValidationError('Cannot assign unverified driver. Verify the driver first.');
  }

  const rideVehicleTypeId = (ride.vehicleType?._id || ride.vehicleType)?.toString();
  const driverVehicleTypeId = (driver.vehicleDetails?.vehicleType?._id || driver.vehicleDetails?.vehicleType)?.toString();
  if (rideVehicleTypeId && driverVehicleTypeId && rideVehicleTypeId !== driverVehicleTypeId) {
    throw new ValidationError('Driver vehicle type does not match the ride\'s vehicle type');
  }

  ride.driver = driver._id;
  ride.status = 'accepted';
  ride.acceptedByDriver = true;
  ride.acceptedAt = new Date();
  ride.statusHistory.push({
    status: 'accepted',
    timestamp: new Date(),
    note: `Driver assigned by admin: ${driver.user?.name || driverId}`,
  });
  await ride.save();

  driver.isAvailable = false;
  await driver.save();

  await ride.populate({
    path: 'driver',
    select: 'licenseNumber vehicleDetails rating user',
    populate: { path: 'user', select: 'name phone profileImage' },
  });

  try {
    const pusherService = (await import('../services/pusherService.js')).default;
    if (pusherService && pusherService.emitRideStatusUpdate) {
      pusherService.emitRideStatusUpdate(ride, 'accepted', driver);
    }
  } catch (err) {
    logger.warn(`Pusher emit after admin assign: ${err.message}`);
  }

  try {
    const { createNotification } = await import('../services/notificationService.js');
    const riderUser = await User.findById(ride.rider._id).select('deviceToken').lean();
    if (riderUser?.deviceToken) {
      await createNotification(
        { _id: ride.rider._id, deviceToken: riderUser.deviceToken },
        'ride_accepted',
        'Driver assigned',
        'A driver has been assigned to your ride.',
        { rideId: ride._id.toString(), screen: 'home' },
        ride._id
      );
    }
  } catch (err) {
    logger.warn(`Push notification after admin assign: ${err.message}`);
  }

  logger.info(`Admin ${req.user._id} assigned driver ${driver._id} to ride ${rideId}`);

  res.json({
    status: 'success',
    message: 'Driver assigned successfully',
    data: {
      ride: formatRideResponse(ride),
    },
  });
});

/**
 * Take back a driver net that was already credited, after an admin refund.
 * Logs loudly on failure so the amount can be reconciled by hand.
 */
async function clawbackCreditedDriver(ride, reference, req) {
  const driverId = ride?.driver?._id || ride?.driver;
  const net = Number(ride?.fare?.driverNetAmount) || 0;
  if (!driverId || net <= 0 || ride?.status !== 'completed') return null;
  try {
    const { recordRefundClawback } = await import('../services/walletService.js');
    const result = await recordRefundClawback(driverId, net, ride._id, reference);
    if (!result || result.duplicate || result.skipped) return result;
    await logAdminAction({
      adminId: req.user._id,
      adminEmail: req.user.email,
      action: 'ride_clawback',
      resourceType: 'ride',
      resourceId: ride._id.toString(),
      details: {
        driverId: String(driverId),
        amount: net,
        immediateDebit: result.immediateDebit,
        remainderOwed: result.remainder,
        reference,
      },
      req,
    });
    return result;
  } catch (err) {
    logger.error(`CLAWBACK FAILED for ride ${ride._id}, driver ${driverId}: ${err.message}`);
    return null;
  }
}

/**
 * Handle dispute - POST /api/admin/rides/:id/dispute
 */
export const handleDispute = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { resolution, refundAmount, reason } = req.body;

  if (!resolution) {
    throw new ValidationError('Resolution is required');
  }

  const ride = await Ride.findById(id).populate('rider');
  if (!ride) {
    throw new NotFoundError('Ride');
  }

  // Create support ticket for dispute
  const ticket = await SupportTicket.create({
    user: ride.rider._id,
    ride: id,
    category: 'ride_issue',
    subject: `Dispute for Ride ${id}`,
    description: reason || 'Ride dispute',
    status: 'open',
    priority: 'high',
  });

  // If refund requested, process it
  if (refundAmount && refundAmount > 0) {
    const payment = await Payment.findOne({ ride: id, status: 'completed' });
    if (payment) {
      // Credit first: the key is per payment, so a retry cannot pay twice, and if the credit throws the payment is
      // still 'completed' and the dispute can simply be resolved again.
      if (resolution === 'refund_to_wallet') {
        await creditRiderBalance(ride.rider._id, refundAmount, {
          type: 'refund',
          rideId: ride._id,
          idempotencyKey: `refund:dispute:${payment._id}`,
          description: `Dispute refund: ${reason || 'Admin dispute resolution'}`,
        });
      }

      payment.refundAmount = refundAmount;
      payment.status = 'refunded';
      payment.refundReason = reason || 'Admin dispute resolution';
      payment.refundedAt = new Date();
      await payment.save();

      await clawbackCreditedDriver(ride, `dispute:${id}`, req);
    }
  }

  await logAdminAction({
    adminId: req.user._id,
    adminEmail: req.user.email,
    action: 'dispute_resolve',
    resourceType: 'ride',
    resourceId: id,
    details: {
      rideId: id,
      ticketId: ticket._id.toString(),
      refundAmount: refundAmount || 0,
      resolution,
      reason: reason || null,
    },
    req,
  });

  logger.info(`Dispute handled for ride ${id} by admin ${req.user._id}`);

  res.json({
    status: 'success',
    message: 'Dispute handled successfully',
    data: {
      ticket_id: ticket._id.toString(),
      resolution,
      refund_amount: refundAmount || 0,
    },
  });
});

/**
 * List payments - GET /api/admin/payments
 */
export const listPayments = asyncHandler(async (req, res) => {
  const { status, method, paymentType, dateFrom, dateTo } = req.query;
  const { pageNum, limitNum, skip } = parseAdminPagination(req.query);

  const filter = {
    // Driver withdrawals are negative amounts — handle them in Finance → Withdrawals.
    amount: { $gte: 0 },
  };

  if (status) {
    filter.status = status;
  }

  if (method) {
    filter.method = method;
  }

  if (paymentType) {
    filter.paymentType = paymentType; // e.g. wallet_topup, ride_payment
  }

  if (dateFrom || dateTo) {
    filter.createdAt = {};
    if (dateFrom) filter.createdAt.$gte = new Date(dateFrom);
    if (dateTo) filter.createdAt.$lte = new Date(dateTo);
  }

  const payments = await Payment.find(filter)
    .populate('user', 'name email phone')
    .populate('ride', 'status fare')
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limitNum);

  const total = await Payment.countDocuments(filter);

  res.json({
    status: 'success',
    data: {
      payments: payments.map((payment) => ({
        payment_id: payment._id.toString(),
        user: formatAdminPaymentUser(payment.user),
        ride_id: payment.ride?._id?.toString() || null,
        amount: payment.amount,
        method: payment.method,
        status: payment.status,
        transaction_id: payment.transactionId,
        created_at: payment.createdAt,
        paid_at: payment.paidAt,
      })),
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        pages: Math.max(1, Math.ceil(total / limitNum)),
      },
    },
  });
});

/**
 * Get revenue statistics - GET /api/admin/revenue
 */
export const getRevenueStats = asyncHandler(async (req, res) => {
  const { period = '30d' } = req.query;

  const now = new Date();
  let startDate = new Date();

  switch (period) {
    case '7d':
      startDate.setDate(now.getDate() - 7);
      break;
    case '30d':
      startDate.setDate(now.getDate() - 30);
      break;
    case '90d':
      startDate.setDate(now.getDate() - 90);
      break;
    case '1y':
      startDate.setFullYear(now.getFullYear() - 1);
      break;
    default:
      startDate.setDate(now.getDate() - 30);
  }

  // Revenue by payment method
  const revenueByMethod = await Payment.aggregate([
    {
      $match: {
        status: 'completed',
        amount: { $gt: 0 },
        createdAt: { $gte: startDate },
      },
    },
    {
      $group: {
        _id: '$method',
        total: { $sum: '$amount' },
        count: { $sum: 1 },
      },
    },
  ]);

  // Revenue by day
  const revenueByDay = await Payment.aggregate([
    {
      $match: {
        status: 'completed',
        amount: { $gt: 0 },
        createdAt: { $gte: startDate },
      },
    },
    {
      $group: {
        _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
        revenue: { $sum: '$amount' },
        count: { $sum: 1 },
      },
    },
    { $sort: { _id: 1 } },
  ]);

  // Total revenue
  const totalRevenue = await Payment.aggregate([
    {
      $match: {
        status: 'completed',
        amount: { $gt: 0 },
        createdAt: { $gte: startDate },
      },
    },
    {
      $group: {
        _id: null,
        total: { $sum: '$amount' },
        count: { $sum: 1 },
      },
    },
  ]);

  const promoSpend = await Ride.aggregate([
    {
      $match: {
        discountAmount: { $gt: 0 },
        createdAt: { $gte: startDate },
      },
    },
    { $group: { _id: null, total: { $sum: '$discountAmount' } } },
  ]);

  res.json({
    status: 'success',
    data: {
      period,
      total_revenue: totalRevenue[0]?.total || 0,
      total_transactions: totalRevenue[0]?.count || 0,
      promo_spend: promoSpend[0]?.total || 0,
      revenue_by_method: revenueByMethod.reduce((acc, item) => {
        acc[item._id] = {
          total: item.total,
          count: item.count,
        };
        return acc;
      }, {}),
      revenue_by_day: revenueByDay.map((item) => ({
        date: item._id,
        revenue: item.revenue,
        transactions: item.count,
      })),
    },
  });
});

/**
 * Process refund - POST /api/admin/payments/:id/refund
 */
export const processRefund = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { amount, reason, method } = req.body;

  if (!amount || amount <= 0) {
    throw new ValidationError('Valid refund amount is required');
  }

  const payment = await Payment.findById(id).populate('user').populate('ride');
  if (!payment) {
    throw new NotFoundError('Payment');
  }

  if (payment.status !== 'completed') {
    throw new ValidationError('Can only refund completed payments');
  }

  if (payment.refundAmount >= payment.amount) {
    throw new ValidationError('Payment has already been fully refunded');
  }

  const refundAmount = Math.min(amount, payment.amount - (payment.refundAmount || 0));

  // Process refund based on method
  if (method === 'wallet' || payment.method === 'wallet') {
    // Refund to wallet
    await creditRiderBalance(payment.user._id, refundAmount, {
      type: 'refund',
      rideId: payment.ride?._id || payment.ride || undefined,
      // cumulative refunded-so-far makes a retry of THIS refund a no-op while a later partial refund still goes through
      idempotencyKey: `refund:payment:${payment._id}:${Number(payment.refundAmount) || 0}`,
      description: 'Admin payment refund to wallet',
    });
  } else if (payment.method === 'card' && payment.reference && !payment.stripeChargeId && !payment.stripePaymentIntentId) {
    // Card rides are charged through Paystack
    const { refundTransaction } = await import('../services/paystackService.js');
    const refund = await refundTransaction(payment.reference, refundAmount);
    if (!refund?.status) {
      throw new ValidationError('Paystack did not accept this refund. Check it in the Paystack dashboard.');
    }
    logger.info(`Paystack refund requested for payment ${id} (${refundAmount})`);
  } else if (payment.method === 'stripe' || payment.method === 'card') {
    // Process Stripe refund
    try {
      const Stripe = (await import('stripe')).default;
      const stripe = process.env.STRIPE_SECRET_KEY
        ? new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2023-10-16' })
        : null;

      if (!stripe) {
        throw new Error('Stripe is not configured');
      }

      // Use charge ID if available, otherwise use payment intent ID
      const chargeId = payment.stripeChargeId || payment.stripePaymentIntentId;
      if (!chargeId) {
        throw new Error('Stripe charge ID not found');
      }

      // Create refund
      const refund = await stripe.refunds.create({
        charge: chargeId,
        amount: Math.round(refundAmount * 100), // Convert to cents
        reason: 'requested_by_customer',
        metadata: {
          paymentId: payment._id.toString(),
          adminId: req.user._id.toString(),
          reason: reason || 'Admin refund',
        },
      });

      // Update payment record with refund ID
      payment.refundId = refund.id;
      logger.info(`Stripe refund processed: ${refund.id} for payment ${id} (${refundAmount})`);
    } catch (error) {
      logger.error(`Stripe refund failed for payment ${id}: ${error.message}`);
      throw new ValidationError(`Stripe refund failed: ${error.message}`);
    }
  }

  if (payment.ride) {
    const ride = await Ride.findById(payment.ride).select('driver fare').lean();
    if (ride?.driver && ride.fare?.driverNetAmount != null && ride.fare?.totalFare > 0) {
      const driverRefundAmount = Math.round((refundAmount / payment.amount) * ride.fare.driverNetAmount * 100) / 100;
      if (driverRefundAmount > 0) {
        const fullRide = await Ride.findById(payment.ride);
        if (fullRide) await clawbackCreditedDriver(fullRide, `refund:${id}`, req);
      }
    }
  }

  await payment.processRefund(refundAmount, reason, `REFUND-${Date.now()}`);

  await logAdminAction({
    adminId: req.user._id,
    adminEmail: req.user.email,
    action: 'refund',
    resourceType: 'payment',
    resourceId: id,
    details: { paymentId: id, refundAmount, reason, rideId: payment.ride?.toString() },
    req,
  });
  logger.info(`Refund processed for payment ${id} by admin ${req.user._id}: $${refundAmount}`);

  res.json({
    status: 'success',
    message: 'Refund processed successfully',
    data: {
      payment_id: payment._id.toString(),
      refund_amount: refundAmount,
      total_refunded: payment.refundAmount,
      remaining_amount: payment.amount - payment.refundAmount,
    },
  });
});

/**
 * List withdrawals - GET /api/admin/withdrawals
 * Driver app submits via POST /user/balance/withdraw (Payment rows with amount < 0).
 */
export const listWithdrawals = asyncHandler(async (req, res) => {
  const { status } = req.query;
  const { pageNum, limitNum, skip } = parseAdminPagination(req.query);

  const filter = {
    $or: [
      { 'metadata.type': 'withdrawal' },
      // Fallback for older rows that may lack metadata.type
      { amount: { $lt: 0 }, method: 'bank_transfer' },
    ],
  };

  if (status) {
    filter.status = status;
  }

  const withdrawals = await Payment.find(filter)
    .populate('user', 'name email phone')
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limitNum);

  const total = await Payment.countDocuments(filter);

  // Attach driver bank + name when available
  const userIds = withdrawals.map((p) => p.user?._id).filter(Boolean);
  const drivers = userIds.length
    ? await Driver.find({ user: { $in: userIds } })
        .select('user bankAccount')
        .lean()
    : [];
  const driverByUserId = new Map(
    drivers.map((d) => [String(d.user), d])
  );

  res.json({
    status: 'success',
    data: {
      withdrawals: withdrawals.map((payment) => {
        const meta = payment.metadata
          ? payment.metadata instanceof Map
            ? Object.fromEntries(payment.metadata)
            : { ...payment.metadata }
          : {};
        const driver = payment.user?._id
          ? driverByUserId.get(String(payment.user._id))
          : null;
        const bankName =
          meta.bankName || driver?.bankAccount?.bankName || null;
        const accountNumber =
          meta.accountNumber || driver?.bankAccount?.accountNumber || null;
        const accountName =
          meta.accountName || driver?.bankAccount?.accountName || null;

        return {
          withdrawal_id: payment._id.toString(),
          user: formatAdminPaymentUser(payment.user),
          driver_name: payment.user?.name || '—',
          driver_email: payment.user?.email || null,
          driver_phone: payment.user?.phone || null,
          amount: Math.abs(payment.amount),
          status: payment.status,
          method: payment.method,
          bank_name: bankName,
          account_number: accountNumber,
          account_name: accountName,
          created_at: payment.createdAt,
          paid_at: payment.paidAt,
          failure_reason: payment.failureReason || null,
          metadata: meta,
        };
      }),
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        pages: Math.max(1, Math.ceil(total / limitNum)),
      },
    },
  });
});

/**
 * Approve withdrawal - PATCH /api/admin/withdrawals/:id/approve
 */
export const approveWithdrawal = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const payment = await Payment.findById(id).populate('user');
  if (!payment) {
    throw new NotFoundError('Withdrawal');
  }

  if (payment.status !== 'pending') {
    throw new ValidationError('Can only approve pending withdrawals');
  }

  // Wallet funds were already reserved via debitForPayout when the request was created.
  // Approving marks the request complete — send NGN to the driver's bank outside
  // the app (manual transfer or Paystack Transfer) using bank details on the record.
  // Conditional: two admins (or a double click) approving and rejecting at once must not both succeed.
  const paidAt = new Date();
  const claim = await Payment.updateOne({ _id: id, status: 'pending' }, { $set: { status: 'completed', paidAt } });
  if (claim.modifiedCount !== 1) {
    throw new ConflictError('This withdrawal was already handled');
  }
  payment.status = 'completed';
  payment.paidAt = paidAt;

  await logAdminAction({
    adminId: req.user._id,
    adminEmail: req.user.email,
    action: 'withdrawal_approve',
    resourceType: 'withdrawal',
    resourceId: id,
    details: { withdrawalId: id, amount: Math.abs(payment.amount), userId: payment.user._id.toString() },
    req,
  });
  logger.info(`Withdrawal ${id} approved by admin ${req.user._id}`);

  const meta = payment.metadata
    ? payment.metadata instanceof Map
      ? Object.fromEntries(payment.metadata)
      : { ...payment.metadata }
    : {};

  const approvedAmount = Math.abs(payment.amount);
  try {
    const { sendToUser } = await import('../services/notificationService.js');
    const userId = payment.user?._id || payment.user;
    if (userId) {
      await sendToUser(userId, 'driver', {
        title: 'Withdrawal approved',
        message: `Your withdrawal of ₦${approvedAmount.toLocaleString()} was approved. Funds will be sent to your bank account.`,
        type: 'alert',
        priority: 'high',
        screen: 'wallet',
        event_key: 'withdrawal_approved',
        relatedPayment: payment._id,
        data: {
          subType: 'withdrawal_approved',
          withdrawal_id: payment._id.toString(),
          amount: String(approvedAmount),
        },
      });
    }
  } catch (notificationError) {
    logger.error(`Withdrawal approve notification failed for ${id}: ${notificationError.message}`);
  }

  res.json({
    status: 'success',
    message:
      'Withdrawal approved. Send the funds to the driver bank account, then keep your transfer receipt.',
    data: {
      withdrawal_id: payment._id.toString(),
      status: payment.status,
      amount: approvedAmount,
      bank_name: meta.bankName || null,
      account_number: meta.accountNumber || null,
      account_name: meta.accountName || null,
    },
  });
});

/**
 * Reject withdrawal - PATCH /api/admin/withdrawals/:id/reject
 */
export const rejectWithdrawal = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { reason } = req.body || {};

  const payment = await Payment.findById(id).populate('user');
  if (!payment) {
    throw new NotFoundError('Withdrawal');
  }

  if (payment.status !== 'pending') {
    throw new ValidationError('Can only reject pending withdrawals');
  }

  const withdrawalAmount = Math.abs(payment.amount);

  // Claim it first, so a double click cannot return the money twice.
  const failureReason = reason || 'Rejected by admin';
  const claim = await Payment.updateOne(
    { _id: id, status: 'pending' },
    { $set: { status: 'cancelled', failureReason } }
  );
  if (claim.modifiedCount !== 1) {
    throw new ConflictError('This withdrawal was already handled');
  }

  // Refund wallet funds reserved when the withdrawal was created (DriverWallet
  // is canonical). Also restore the legacy earnings.total field for older UIs.
  const driver = await Driver.findOne({ user: payment.user._id });
  if (driver) {
    try {
      const { creditWithdrawalRejection } = await import('../services/walletService.js');
      await creditWithdrawalRejection(driver._id, withdrawalAmount, payment._id.toString());
    } catch (err) {
      logger.error(
        `Failed to restore DriverWallet after withdrawal reject ${id}: ${err.message}`
      );
      // The driver has not been refunded: keep the request open so the admin can try again.
      await Payment.updateOne({ _id: id, status: 'cancelled' }, { $set: { status: 'pending', failureReason: null } });
      throw new ValidationError('Could not return the money to the driver wallet. Please try again.');
    }
    // Legacy field for older screens only. The money is already back, so this must not fail the request.
    await Driver.updateOne({ _id: driver._id }, { $inc: { 'earnings.total': withdrawalAmount } }).catch((err) =>
      logger.warn(`Legacy earnings.total sync failed after withdrawal reject ${id}: ${err.message}`)
    );
  }

  payment.status = 'cancelled';
  payment.failureReason = failureReason;

  await logAdminAction({
    adminId: req.user._id,
    adminEmail: req.user.email,
    action: 'withdrawal_reject',
    resourceType: 'withdrawal',
    resourceId: id,
    details: { withdrawalId: id, amount: withdrawalAmount, userId: payment.user._id.toString(), reason: reason || null },
    req,
  });
  logger.info(`Withdrawal ${id} rejected by admin ${req.user._id}`);

  try {
    const { sendToUser } = await import('../services/notificationService.js');
    const userId = payment.user?._id || payment.user;
    const rejectReason = reason || 'Rejected by admin';
    if (userId) {
      await sendToUser(userId, 'driver', {
        title: 'Withdrawal rejected',
        message: `Your withdrawal of ₦${withdrawalAmount.toLocaleString()} was rejected. Funds were returned to your wallet. Reason: ${rejectReason}`,
        type: 'alert',
        priority: 'high',
        screen: 'wallet',
        event_key: 'withdrawal_rejected',
        relatedPayment: payment._id,
        data: {
          subType: 'withdrawal_rejected',
          withdrawal_id: payment._id.toString(),
          amount: String(withdrawalAmount),
          reason: rejectReason,
        },
      });
    }
  } catch (notificationError) {
    logger.error(`Withdrawal reject notification failed for ${id}: ${notificationError.message}`);
  }

  res.json({
    status: 'success',
    message: 'Withdrawal rejected',
    data: {
      withdrawal_id: payment._id.toString(),
      status: payment.status,
    },
  });
});

/**
 * List support tickets - GET /api/admin/support-tickets
 */
export const listSupportTickets = asyncHandler(async (req, res) => {
  const { page = 1, limit = 20, status, priority, category } = req.query;
  const skip = (page - 1) * limit;

  const filter = {};

  if (status) {
    filter.status = status;
  }

  if (priority) {
    filter.priority = priority;
  }

  if (category) {
    filter.category = category;
  }

  const tickets = await SupportTicket.find(filter)
    .populate('user', 'name email phone')
    .populate('ride', 'status fare')
    .populate('assignedTo', 'name email')
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(parseInt(limit));

  const total = await SupportTicket.countDocuments(filter);

  res.json({
    status: 'success',
    data: {
      tickets: tickets.map((ticket) => ({
        ticket_id: ticket._id.toString(),
        user: formatAdminPaymentUser(ticket.user),
        ride_id: ticket.ride?._id?.toString() || null,
        category: ticket.category,
        subject: ticket.subject,
        description: ticket.description,
        status: ticket.status,
        priority: ticket.priority,
        assigned_to: ticket.assignedTo ? {
          admin_id: ticket.assignedTo._id.toString(),
          name: ticket.assignedTo.name,
        } : null,
        responses_count: ticket.responses?.length || 0,
        created_at: ticket.createdAt,
      })),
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
 * Get ticket details - GET /api/admin/support-tickets/:id
 */
export const getTicketDetails = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const ticket = await SupportTicket.findById(id)
    .populate('user', 'name email phone')
    .populate('ride', 'status fare pickupLocation dropoffLocation')
    .populate('assignedTo', 'name email')
    .populate('responses.user', 'name email role');

  if (!ticket) {
    throw new NotFoundError('Support ticket');
  }

  res.json({
    status: 'success',
    data: {
      ticket: {
        ticket_id: ticket._id.toString(),
        user: formatAdminPaymentUser(ticket.user),
        ride: ticket.ride ? {
          ride_id: ticket.ride._id.toString(),
          status: ticket.ride.status,
          fare: ticket.ride.fare?.totalFare || 0,
        } : null,
        category: ticket.category,
        subject: ticket.subject,
        description: ticket.description,
        status: ticket.status,
        priority: ticket.priority,
        assigned_to: ticket.assignedTo ? {
          admin_id: ticket.assignedTo._id.toString(),
          name: ticket.assignedTo.name,
        } : null,
        responses: ticket.responses?.map((response) => ({
          response_id: response._id?.toString(),
          user: formatAdminResponseUser(response.user),
          message: response.message,
          attachments: response.attachments || [],
          created_at: response.createdAt,
        })) || [],
        attachments: ticket.attachments || [],
        created_at: ticket.createdAt,
        resolved_at: ticket.resolvedAt,
        closed_at: ticket.closedAt,
      },
    },
  });
});

/**
 * Assign ticket - POST /api/admin/support-tickets/:id/assign
 */
export const assignTicket = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { adminId } = req.body;

  const ticket = await SupportTicket.findById(id);
  if (!ticket) {
    throw new NotFoundError('Support ticket');
  }

  if (adminId) {
    const admin = await User.findOne({ _id: adminId, role: 'admin' });
    if (!admin) {
      throw new NotFoundError('Admin');
    }
    await ticket.assign(admin);
  } else {
    // Assign to current admin
    await ticket.assign(req.user);
  }

  logger.info(`Ticket ${id} assigned by admin ${req.user._id}`);

  res.json({
    status: 'success',
    message: 'Ticket assigned successfully',
    data: {
      ticket_id: ticket._id.toString(),
      assigned_to: {
        admin_id: ticket.assignedTo._id.toString(),
        name: ticket.assignedTo.name,
      },
    },
  });
});

/**
 * Resolve ticket - POST /api/admin/support-tickets/:id/resolve
 */
export const resolveTicket = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { resolutionNote } = req.body;

  const ticket = await SupportTicket.findById(id);
  if (!ticket) {
    throw new NotFoundError('Support ticket');
  }

  await ticket.resolve(resolutionNote);

  logger.info(`Ticket ${id} resolved by admin ${req.user._id}`);

  res.json({
    status: 'success',
    message: 'Ticket resolved successfully',
    data: {
      ticket_id: ticket._id.toString(),
      status: ticket.status,
      resolved_at: ticket.resolvedAt,
    },
  });
});

/**
 * Respond to ticket - POST /api/admin/support-tickets/:id/respond
 */
export const respondToTicket = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { message, attachments } = req.body;

  if (!message) {
    throw new ValidationError('Message is required');
  }

  const ticket = await SupportTicket.findById(id);
  if (!ticket) {
    throw new NotFoundError('Support ticket');
  }

  await ticket.addResponse(req.user, message, attachments || []);

  logger.info(`Response added to ticket ${id} by admin ${req.user._id}`);

  res.json({
    status: 'success',
    message: 'Response added successfully',
    data: {
      ticket_id: ticket._id.toString(),
      response_count: ticket.responses?.length || 0,
    },
  });
});

/**
 * List promocodes - GET /api/admin/promocodes
 */
export const listPromocodes = asyncHandler(async (req, res) => {
  const { page = 1, limit = 20, isActive } = req.query;
  const skip = (page - 1) * limit;

  const filter = {};

  if (isActive !== undefined) {
    filter.isActive = isActive === 'true' || isActive === true;
  }

  const promocodes = await Promocode.find(filter)
    .populate('applicableVehicleTypes', 'name displayName')
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(parseInt(limit));

  const total = await Promocode.countDocuments(filter);

  res.json({
    status: 'success',
    data: {
      promocodes: promocodes.map((promo) => ({
        promo_id: promo._id.toString(),
        code: promo.code,
        description: promo.description,
        discount_type: promo.discountType,
        discount_value: promo.discountValue,
        max_discount: promo.maxDiscount,
        min_amount: promo.minAmount,
        max_uses: promo.maxUses,
        max_uses_per_user: promo.maxUsesPerUser,
        used_count: promo.usedCount,
        valid_from: promo.validFrom,
        valid_to: promo.validTo,
        is_active: promo.isActive,
        applicable_user_types: promo.applicableUserTypes,
        applicable_vehicle_types: (promo.applicableVehicleTypes || []).map((vt) => ({
          vehicle_id: vt._id.toString(),
          name: vt.name,
        })),
        created_at: promo.createdAt,
      })),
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
 * Create promocode - POST /api/admin/promocodes
 */
export const createPromocode = asyncHandler(async (req, res) => {
  const {
    code,
    description,
    discountType,
    discountValue,
    maxDiscount,
    minAmount,
    maxUses,
    maxUsesPerUser,
    validFrom,
    validTo,
    applicableUserTypes,
    applicableVehicleTypes,
    isActive,
  } = req.body;

  if (!code || !discountType || discountValue == null || discountValue === '' || !validFrom || !validTo) {
    throw new ValidationError('Code, discount type, discount value, valid from, and valid to are required');
  }

  // Check if code already exists
  const existing = await Promocode.findOne({ code: code.toUpperCase() });
  if (existing) {
    throw new ConflictError('Promo code already exists');
  }

  const promocode = await Promocode.create({
    code: code.toUpperCase(),
    description,
    discountType,
    discountValue,
    maxDiscount,
    minAmount: minAmount || 0,
    maxUses,
    maxUsesPerUser: maxUsesPerUser || 1,
    validFrom: new Date(validFrom),
    validTo: new Date(validTo),
    applicableUserTypes: applicableUserTypes || ['all'],
    applicableVehicleTypes: applicableVehicleTypes || [],
    isActive: isActive !== false && isActive !== 'false',
  });

  await promocode.populate('applicableVehicleTypes', 'name displayName');

  await logAdminAction({
    adminId: req.user._id,
    adminEmail: req.user.email,
    action: 'promocode_create',
    resourceType: 'promocode',
    resourceId: promocode._id,
    details: {
      code: promocode.code,
      discountType: promocode.discountType,
      discountValue: promocode.discountValue,
    },
    req,
  });
  logger.info(`Promocode created by admin ${req.user._id}: ${code}`);

  res.status(201).json({
    status: 'success',
    message: 'Promocode created successfully',
    data: {
      promocode: {
        promo_id: promocode._id.toString(),
        code: promocode.code,
        description: promocode.description,
        discount_type: promocode.discountType,
        discount_value: promocode.discountValue,
      },
    },
  });
});

/**
 * Update promocode - PATCH /api/admin/promocodes/:id
 */
export const updatePromocode = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const updateData = req.body;

  const promocode = await Promocode.findById(id);
  if (!promocode) {
    throw new NotFoundError('Promocode');
  }

  // Update allowed fields
  if (updateData.description !== undefined) promocode.description = updateData.description;
  if (updateData.discountType !== undefined) promocode.discountType = updateData.discountType;
  if (updateData.discountValue !== undefined) promocode.discountValue = updateData.discountValue;
  if (updateData.maxDiscount !== undefined) promocode.maxDiscount = updateData.maxDiscount === null || updateData.maxDiscount === '' ? null : updateData.maxDiscount;
  if (updateData.minAmount !== undefined) promocode.minAmount = updateData.minAmount;
  if (updateData.maxUses !== undefined) promocode.maxUses = updateData.maxUses === null || updateData.maxUses === '' ? null : updateData.maxUses;
  if (updateData.maxUsesPerUser !== undefined) promocode.maxUsesPerUser = updateData.maxUsesPerUser;
  if (updateData.validFrom) promocode.validFrom = new Date(updateData.validFrom);
  if (updateData.validTo) promocode.validTo = new Date(updateData.validTo);
  if (updateData.isActive !== undefined) promocode.isActive = updateData.isActive;
  if (updateData.applicableUserTypes) promocode.applicableUserTypes = updateData.applicableUserTypes;
  if (updateData.applicableVehicleTypes) promocode.applicableVehicleTypes = updateData.applicableVehicleTypes;

  await promocode.save();
  await promocode.populate('applicableVehicleTypes', 'name displayName');

  await logAdminAction({
    adminId: req.user._id,
    adminEmail: req.user.email,
    action: 'promocode_update',
    resourceType: 'promocode',
    resourceId: promocode._id,
    details: {
      code: promocode.code,
      isActive: promocode.isActive,
      discountValue: promocode.discountValue,
    },
    req,
  });
  logger.info(`Promocode ${id} updated by admin ${req.user._id}`);

  res.json({
    status: 'success',
    message: 'Promocode updated successfully',
    data: {
      promocode: {
        promo_id: promocode._id.toString(),
        code: promocode.code,
        is_active: promocode.isActive,
      },
    },
  });
});

/**
 * Format user response for admin
 */
const formatUserResponse = (user) => {
  return {
    user_id: user._id.toString(),
    name: user.name,
    email: user.email,
    phone: user.phone,
    profile_image: user.profileImage || null,
    role: user.role,
    is_active: user.isActive,
    is_verified: user.isVerified,
    is_reg_verified: user.isRegVerified,
    is_reg_completed: user.isRegCompleted,
    onboarding_stage: user.onboardingStage || null,
    kyc_status: user.kycStatus || null,
    date_of_birth: user.dateOfBirth || null,
    gender: user.gender || null,
    address: user.address || null,
    city: user.city || null,
    state: user.state || null,
    country: user.country || null,
    current_location: user.currentLocation?.coordinates?.length === 2 ? {
      longitude: user.currentLocation.coordinates[0],
      latitude: user.currentLocation.coordinates[1],
      address: user.currentLocation.address || null,
      last_updated: user.currentLocation.lastUpdated || null,
    } : null,
    addresses: Array.isArray(user.addresses)
      ? user.addresses.map((item) => ({
          name: item.name || null,
          normalised_label: item.normalisedLabel || null,
          address: item.address || null,
          is_default: Boolean(item.isDefault),
          last_used: item.lastUsed || null,
          use_count: item.useCount || 0,
          created_at: item.createdAt || null,
          location: item.location?.coordinates?.length === 2
            ? {
                longitude: item.location.coordinates[0],
                latitude: item.location.coordinates[1],
              }
            : null,
        }))
      : [],
    balance: user.balance || 0,
    rating: user.rating || 0,
    total_rides: user.totalRides || 0,
    topup_account_name: user.topupAccountName || null,
    topup_account_number: user.topupAccountNumber || null,
    topup_bank_name: user.topupBankName || null,
    paystack_customer_code: user.paystackCustomerCode || null,
    dva_account_number: user.dvaAccountNumber || null,
    dva_bank_name: user.dvaBankName || null,
    dva_account_name: user.dvaAccountName || null,
    wallet_account_number: user.walletAccountNumber || null,
    referral_code: user.referralCode || null,
    referred_by: user.referredBy?.toString?.() || user.referredBy || null,
    emergency_contacts: Array.isArray(user.emergencyContacts)
      ? user.emergencyContacts.map((contact) => ({
          name: contact.name,
          phone: contact.phone,
          relationship: contact.relationship || 'emergency',
          created_at: contact.createdAt || null,
        }))
      : [],
    police_emergency_contact: user.policeEmergencyContact || null,
    ten_ride_free_claimed: Boolean(user.tenRideFreeClaimed),
    referral_rewards_claimed_count: user.referralRewardsClaimedCount || 0,
    created_at: user.createdAt,
    updated_at: user.updatedAt,
  };
};

async function locationFreshnessSeconds() {
  try {
    const s = await readAppSettings();
    const sec = Number(s?.dispatch?.locationFreshnessSeconds);
    return Number.isFinite(sec) && sec > 0 ? sec : 300;
  } catch {
    return 300;
  }
}

/**
 * Format driver response for admin
 */
const formatDriverResponse = (driver, freshnessSeconds = 300) => {
  return {
    driver_id: driver._id.toString(),
    has_driver_profile: true,
    user: driver.user ? {
      user_id: driver.user._id?.toString() || driver.user.toString(),
      name: driver.user.name,
      email: driver.user.email,
      phone: driver.user.phone,
      image: driver.user.profileImage,
      is_active: driver.user.isActive,
    } : null,
    license_number: driver.licenseNumber,
    vehicle_details: driver.vehicleDetails ? {
      make: driver.vehicleDetails.make,
      model: driver.vehicleDetails.model,
      year: driver.vehicleDetails.year,
      plate_number: driver.vehicleDetails.plateNumber,
      color: driver.vehicleDetails.color,
      vehicle_type: driver.vehicleDetails.vehicleType?._id?.toString() || driver.vehicleDetails.vehicleType?.toString(),
    } : null,
    documents_verified: driver.documentsVerified,
    verification_status: driver.verificationStatus,
    gps_status: gpsDotStatus(driver.currentLocation, freshnessSeconds),
    last_real_fix_at: lastRealFixIso(driver.currentLocation),
    referred_by_agent_id: driver.referredByAgentId?.toString?.() || driver.referredByAgentId || null,
    is_online: driver.isOnline,
    is_available: driver.isAvailable,
    earnings: driver.earnings,
    rating: driver.rating,
    created_at: driver.createdAt,
  };
};

const formatDriverCandidateResponse = ({ user, driver, driverKyc, driverVehicle }, freshnessSeconds = 300) => {
  if (driver) {
    return formatDriverResponse({
      ...driver,
      user: {
        ...(typeof driver.user === 'object' ? driver.user : {}),
        _id: user?._id || driver.user?._id || driver.user,
        name: user?.name || driver.user?.name || null,
        email: user?.email || driver.user?.email || null,
        phone: user?.phone || driver.user?.phone || null,
        profileImage: user?.profileImage || driver.user?.profileImage || null,
        isActive: user?.isActive ?? driver.user?.isActive ?? false,
      },
    }, freshnessSeconds);
  }

  const effectiveStatus = driverKyc?.verificationStatus === 'rejected' || driverVehicle?.verificationStatus === 'rejected'
    ? 'rejected'
    : user?.kycStatus === 'verified'
      ? 'approved'
      : 'pending';

  return {
    driver_id: user?._id?.toString() || null,
    has_driver_profile: false,
    user: user
      ? {
          user_id: user._id?.toString() || null,
          name: user.name,
          email: user.email,
          phone: user.phone,
          image: user.profileImage || null,
          is_active: user.isActive,
        }
      : null,
    license_number: driverKyc?.idNumber || null,
    vehicle_details: driverVehicle
      ? {
          make: driverVehicle.make || null,
          model: driverVehicle.model || null,
          year: driverVehicle.year || null,
          plate_number: driverVehicle.plateNumber || null,
          color: driverVehicle.color || null,
          vehicle_type: driverVehicle.vehicleType?._id?.toString() || driverVehicle.vehicleType?.toString() || null,
        }
      : null,
    documents_verified: driverKyc?.verificationStatus === 'verified' && driverVehicle?.verificationStatus === 'verified',
    verification_status: effectiveStatus,
    gps_status: 'red',
    last_real_fix_at: null,
    is_online: false,
    is_available: false,
    earnings: null,
    rating: user?.rating || 0,
    onboarding_stage: user?.onboardingStage || null,
    kyc_status: user?.kycStatus || null,
    driver_kyc_status: driverKyc?.verificationStatus || null,
    driver_vehicle_status: driverVehicle?.verificationStatus || null,
    created_at: user?.createdAt || null,
  };
};

const buildDriverReviewPayload = ({ user, driver, driverKyc, driverVehicle }) => {
  // The mobile onboarding form collects two distinct ID-flavored images:
  // the driver's license photo (DriverKyc.licenseImageUrl) and the
  // government ID card photo (DriverKyc.idImageUrl). Admins must be able
  // to review both, so the checklist surfaces them as separate items
  // rather than collapsing them into a single "ID image uploaded" row.
  // The `isRealUrl` helper rejects empty strings and the 'pending'
  // sentinel the upload pipeline writes when a record is upserted before
  // its file has finished streaming to Cloudinary.
  const isRealUrl = (v) =>
    typeof v === 'string' && v.trim() !== '' && v !== 'pending' && v !== 'legacy-approved';
  const identityChecklist = [
    { key: 'id_type', label: 'ID type selected', complete: Boolean(driverKyc?.idType) },
    { key: 'id_number', label: 'ID number entered', complete: Boolean(driverKyc?.idNumber) },
    { key: 'license_image', label: 'Driver license image uploaded', complete: isRealUrl(driverKyc?.licenseImageUrl) },
    { key: 'id_card_image', label: 'ID card image uploaded', complete: isRealUrl(driverKyc?.idImageUrl) },
    { key: 'selfie', label: 'Driver photo uploaded', complete: isRealUrl(driverKyc?.selfieUrl) },
  ];
  const vehicleChecklist = [
    { key: 'vehicle_type', label: 'Vehicle type selected', complete: Boolean(driverVehicle?.vehicleType) },
    { key: 'plate_number', label: 'Plate number entered', complete: Boolean(driverVehicle?.plateNumber) },
    { key: 'make', label: 'Vehicle make entered', complete: Boolean(driverVehicle?.make) },
    { key: 'model', label: 'Vehicle model entered', complete: Boolean(driverVehicle?.model) },
    { key: 'year', label: 'Vehicle year entered', complete: Boolean(driverVehicle?.year) },
    { key: 'color', label: 'Vehicle color entered', complete: Boolean(driverVehicle?.color) },
    { key: 'vehicle_document', label: 'Vehicle document uploaded', complete: Array.isArray(driverVehicle?.vehicleDocuments) && driverVehicle.vehicleDocuments.length > 0 },
    { key: 'insurance_document', label: 'Insurance document uploaded', complete: Boolean(driverVehicle?.insuranceDocumentUrl) },
  ];
  const completedChecklistCount = [...identityChecklist, ...vehicleChecklist].filter((item) => item.complete).length;
  const totalChecklistCount = identityChecklist.length + vehicleChecklist.length;
  const stepStates = [
    {
      key: 'identity',
      label: 'Identity documents',
      complete: Boolean(driverKyc),
      verified: driverKyc?.verificationStatus === 'verified',
      rejected: driverKyc?.verificationStatus === 'rejected',
    },
    {
      key: 'vehicle',
      label: 'Vehicle documents',
      complete: Boolean(driverVehicle),
      verified: driverVehicle?.verificationStatus === 'verified',
      rejected: driverVehicle?.verificationStatus === 'rejected',
    },
    {
      key: 'driver_profile',
      label: 'Driver profile created',
      complete: Boolean(driver),
      verified: driver?.verificationStatus === 'approved',
      rejected: driver?.verificationStatus === 'rejected',
    },
  ];

  return {
    user_id: user?._id?.toString() || driver?.user?._id?.toString() || null,
    driver_id: driver?._id?.toString() || null,
    is_active: user?.isActive ?? driver?.user?.isActive ?? false,
    overall_verification_status: driver?.verificationStatus || (driverKyc?.verificationStatus === 'rejected' || driverVehicle?.verificationStatus === 'rejected' ? 'rejected' : 'pending'),
    documents_verified: Boolean(driver?.documentsVerified),
    overall_rejection_reason: driver?.rejectionReason || null,
    upload_progress: {
      completed_items: completedChecklistCount,
      total_items: totalChecklistCount,
      percent: totalChecklistCount > 0 ? Math.round((completedChecklistCount / totalChecklistCount) * 100) : 0,
      steps: stepStates,
    },
    identity: {
      exists: Boolean(driverKyc),
      verification_status: driverKyc?.verificationStatus || 'not_started',
      rejection_reason: driverKyc?.rejectionReason || null,
      review_requested_at: driverKyc?.reviewRequestedAt || null,
      id_type: driverKyc?.idType || null,
      id_number: driverKyc?.idNumber || null,
      // Both ID-flavored images are surfaced as distinct URLs so the
      // admin UI can show them side-by-side during review. We coerce
      // the 'pending' upload sentinel to null so the frontend doesn't
      // try to render it as an image src.
      id_image_url: isRealUrl(driverKyc?.idImageUrl) ? driverKyc.idImageUrl : null,
      license_image_url: isRealUrl(driverKyc?.licenseImageUrl) ? driverKyc.licenseImageUrl : null,
      selfie_url: isRealUrl(driverKyc?.selfieUrl) ? driverKyc.selfieUrl : null,
      created_at: driverKyc?.createdAt || null,
      updated_at: driverKyc?.updatedAt || null,
      checklist: identityChecklist,
    },
    vehicle: {
      exists: Boolean(driverVehicle),
      verification_status: driverVehicle?.verificationStatus || 'not_started',
      rejection_reason: driverVehicle?.rejectionReason || null,
      review_requested_at: driverVehicle?.reviewRequestedAt || null,
      vehicle_type: driverVehicle?.vehicleType
        ? {
            id: driverVehicle.vehicleType._id?.toString() || driverVehicle.vehicleType?.toString() || null,
            name: driverVehicle.vehicleType.displayName || driverVehicle.vehicleType.name || null,
          }
        : null,
      plate_number: driverVehicle?.plateNumber || null,
      make: driverVehicle?.make || null,
      model: driverVehicle?.model || null,
      year: driverVehicle?.year || null,
      color: driverVehicle?.color || null,
      insurance_document_url: driverVehicle?.insuranceDocumentUrl || null,
      vehicle_documents: (() => {
        const existingVehicleDocs = Array.isArray(driverVehicle?.vehicleDocuments)
          ? driverVehicle.vehicleDocuments.map((doc) => ({
              type: doc.type || 'other',
              url: doc.url || null,
              uploaded_at: doc.uploadedAt || null,
            }))
          : [];
        const driverVehicleImages = (driver?.vehicleImages || []).map((img) => ({
          type: 'vehicle_image',
          url: img.url || null,
          uploaded_at: img.uploadedAt || img.createdAt || null,
        }));
        const seenUrls = new Set(existingVehicleDocs.map((d) => d.url).filter(Boolean));
        const fromDriverOnly = driverVehicleImages.filter((d) => d.url && !seenUrls.has(d.url));
        return [...existingVehicleDocs, ...fromDriverOnly];
      })(),
      created_at: driverVehicle?.createdAt || null,
      updated_at: driverVehicle?.updatedAt || null,
      checklist: vehicleChecklist,
    },
  };
};

/**
 * Format ride response for admin
 */
const formatRideResponse = (ride) => {
  return {
    ride_id: ride._id.toString(),
    rider: ride.rider ? {
      user_id: ride.rider._id?.toString() || ride.rider.toString(),
      name: ride.rider.name || null,
      phone: ride.rider.phone || null,
      email: ride.rider.email || null,
    } : null,
    driver: ride.driver ? {
      driver_id: ride.driver._id?.toString() || ride.driver.toString(),
      user_id: ride.driver.user?._id?.toString() || ride.driver.user?.toString() || null,
      name: ride.driver.user?.name || null,
      phone: ride.driver.user?.phone || null,
    } : null,
    status: ride.status,
    vehicle_type_id: ride.vehicleType?._id?.toString() || ride.vehicleType?.toString() || null,
    fare: ride.fare?.totalFare || 0,
    payment_method: ride.paymentMethod,
    payment_status: ride.paymentStatus,
    distance: ride.distance?.value || 0,
    duration: ride.duration?.estimated || 0,
    created_at: ride.createdAt,
    completed_at: ride.completedAt,
    cancelled_at: ride.cancellation?.cancelledAt || null,
    flag: ride.flag ?? null,
    completed_by: ride.completed_by ?? null,
    dropoff_proximity_status: ride.dropoff_proximity_status ?? null,
    dropoff_distance_from_destination: ride.dropoff_distance_from_destination ?? null,
    dropoff_distance_source: ride.dropoff_distance_source ?? null,
    dropoff_live_accuracy: ride.dropoff_live_accuracy ?? null,
    dropoff_end_reason: ride.dropoff_end_reason ?? null,
    dropoff_rider_response: ride.dropoff_rider_response ?? null,
    dropoff_rider_responded_at: ride.dropoff_rider_responded_at ?? null,
    dropoff_confirm_requested_at: ride.dropoff_confirm_requested_at ?? null,
  };
};

/**
 * List vehicle types - GET /api/admin/vehicle-types
 */
export const listVehicleTypes = asyncHandler(async (req, res) => {
  const vehicleTypes = await VehicleType.find()
    .sort({ order: 1, name: 1 });

  res.json({
    status: 'success',
    data: {
      vehicle_types: vehicleTypes.map((type) => ({
        vehicle_id: type._id.toString(),
        name: type.name,
        display_name: type.displayName,
        description: type.description,
        base_fare: type.baseFare,
        per_km_rate: type.perKmRate,
        per_minute_rate: type.perMinuteRate,
        minimum_fare: type.minimumFare ?? null,
        multiplier: type.multiplier ?? 1,
        capacity: type.capacity,
        is_active: type.isActive,
        order: type.order,
        created_at: type.createdAt,
        updated_at: type.updatedAt,
      })),
    },
  });
});

/**
 * Create vehicle type - POST /api/admin/vehicle-types
 */
export const createVehicleType = asyncHandler(async (req, res) => {
  const {
    name,
    displayName,
    description,
    baseFare,
    perKmRate,
    perMinuteRate,
    minimumFare,
    multiplier,
    capacity,
    order,
    isActive,
  } = req.body;

  if (!name || !displayName || baseFare === undefined || perKmRate === undefined || perMinuteRate === undefined) {
    throw new ValidationError('Name, display name, base fare, per km rate, and per minute rate are required');
  }

  // Check if vehicle type already exists
  const existing = await VehicleType.findOne({ name: name.toLowerCase() });
  if (existing) {
    throw new ConflictError('Vehicle type already exists');
  }

  // Default years for driver registration: current year back 15 years
  const currentYear = new Date().getFullYear();
  const defaultYears = Array.from({ length: 16 }, (_, i) => ({
    value: currentYear - i,
    isActive: true,
  }));

  const vehicleType = await VehicleType.create({
    name: name.toLowerCase(),
    displayName,
    description,
    baseFare: parseFloat(baseFare),
    perKmRate: parseFloat(perKmRate),
    perMinuteRate: parseFloat(perMinuteRate),
    ...(minimumFare !== undefined && minimumFare !== null && minimumFare !== ''
      ? { minimumFare: parseFloat(minimumFare) }
      : {}),
    ...(multiplier !== undefined && multiplier !== null && multiplier !== ''
      ? { multiplier: parseFloat(multiplier) }
      : {}),
    capacity: capacity || 4,
    order: order || 0,
    isActive: isActive !== undefined ? isActive : true,
    years: defaultYears,
  });

  logger.info(`Vehicle type created by admin ${req.user._id}: ${name}`);

  res.status(201).json({
    status: 'success',
    message: 'Vehicle type created successfully',
    data: {
      vehicle_type: {
        vehicle_id: vehicleType._id.toString(),
        name: vehicleType.name,
        display_name: vehicleType.displayName,
        description: vehicleType.description,
        base_fare: vehicleType.baseFare,
        per_km_rate: vehicleType.perKmRate,
        per_minute_rate: vehicleType.perMinuteRate,
        capacity: vehicleType.capacity,
        is_active: vehicleType.isActive,
        order: vehicleType.order,
      },
    },
  });
});

/**
 * Update vehicle type - PATCH /api/admin/vehicle-types/:id
 */
export const updateVehicleType = asyncHandler(async (req, res) => {
  const { id } = req.params;
  const updateData = req.body;

  const vehicleType = await VehicleType.findById(id);
  if (!vehicleType) {
    throw new NotFoundError('Vehicle type');
  }

  // If name is being updated, check for conflicts
  if (updateData.name && updateData.name.toLowerCase() !== vehicleType.name) {
    const existing = await VehicleType.findOne({ name: updateData.name.toLowerCase() });
    if (existing) {
      throw new ConflictError('Vehicle type with this name already exists');
    }
    updateData.name = updateData.name.toLowerCase();
  }

  // Update numeric fields
  if (updateData.baseFare !== undefined) updateData.baseFare = parseFloat(updateData.baseFare);
  if (updateData.perKmRate !== undefined) updateData.perKmRate = parseFloat(updateData.perKmRate);
  if (updateData.perMinuteRate !== undefined) updateData.perMinuteRate = parseFloat(updateData.perMinuteRate);
  if (updateData.minimumFare !== undefined) {
    updateData.minimumFare =
      updateData.minimumFare === null || updateData.minimumFare === ''
        ? null
        : parseFloat(updateData.minimumFare);
  }
  if (updateData.multiplier !== undefined) updateData.multiplier = parseFloat(updateData.multiplier);
  if (updateData.capacity !== undefined) updateData.capacity = parseInt(updateData.capacity);
  if (updateData.order !== undefined) updateData.order = parseInt(updateData.order);

  Object.assign(vehicleType, updateData);
  await vehicleType.save();

  logger.info(`Vehicle type updated by admin ${req.user._id}: ${vehicleType.name}`);

  res.json({
    status: 'success',
    message: 'Vehicle type updated successfully',
    data: {
      vehicle_type: {
        vehicle_id: vehicleType._id.toString(),
        name: vehicleType.name,
        display_name: vehicleType.displayName,
        description: vehicleType.description,
        base_fare: vehicleType.baseFare,
        per_km_rate: vehicleType.perKmRate,
        per_minute_rate: vehicleType.perMinuteRate,
        capacity: vehicleType.capacity,
        is_active: vehicleType.isActive,
        order: vehicleType.order,
      },
    },
  });
});

/**
 * Delete vehicle type - DELETE /api/admin/vehicle-types/:id
 */
export const deleteVehicleType = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const vehicleType = await VehicleType.findById(id);
  if (!vehicleType) {
    throw new NotFoundError('Vehicle type');
  }

  // Check if any drivers are using this vehicle type
  const driversUsingType = await Driver.countDocuments({
    'vehicleDetails.vehicleType': id,
  });

  if (driversUsingType > 0) {
    throw new ValidationError(`Cannot delete vehicle type. ${driversUsingType} driver(s) are using this vehicle type.`);
  }

  await VehicleType.findByIdAndDelete(id);

  await logAdminAction({
    adminId: req.user._id,
    adminEmail: req.user.email,
    action: 'vehicle_type_delete',
    resourceType: 'vehicle_type',
    resourceId: id,
    details: { vehicleTypeName: vehicleType.name },
    req,
  });
  logger.info(`Vehicle type deleted by admin ${req.user._id}: ${vehicleType.name}`);

  res.json({
    status: 'success',
    message: 'Vehicle type deleted successfully',
  });
});

/**
 * GET /admin/financial-summary
 */
export const getFinancialSummary = asyncHandler(async (req, res) => {
  const totalPlatformRevenue = await Transaction.aggregate([
    { $match: { type: 'commission' } },
    { $group: { _id: null, total: { $sum: '$amount' } } },
  ]).then((r) => (r[0]?.total ?? 0));

  const totalDriverPayouts = await Transaction.aggregate([
    { $match: { type: 'withdrawal' } },
    { $group: { _id: null, total: { $sum: { $abs: '$amount' } } } },
  ]).then((r) => (r[0]?.total ?? 0));

  const walletAgg = await DriverWallet.aggregate([
    { $group: { _id: null, available: { $sum: '$availableBalance' }, pending: { $sum: '$pendingBalance' } } },
  ]).then((r) => r[0] || { available: 0, pending: 0 });

  const outstandingLiabilities = walletAgg.available + walletAgg.pending;
  const pendingPayoutCount = await PayoutRequest.countDocuments({ status: 'pending' });
  const pendingPayoutSum = await PayoutRequest.aggregate([
    { $match: { status: 'pending' } },
    { $group: { _id: null, total: { $sum: '$amount' } } },
  ]).then((r) => (r[0]?.total ?? 0));

  const promoSpend = await Ride.aggregate([
    { $match: { discountAmount: { $gt: 0 } } },
    { $group: { _id: null, total: { $sum: '$discountAmount' } } },
  ]).then((r) => (r[0]?.total ?? 0));

  res.json({
    status: 'success',
    data: {
      total_platform_revenue: totalPlatformRevenue,
      promo_spend: promoSpend,
      net_platform_revenue: totalPlatformRevenue - promoSpend,
      total_driver_payouts: totalDriverPayouts,
      outstanding_liabilities: outstandingLiabilities,
      pending_balances_total: walletAgg.pending,
      available_balances_total: walletAgg.available,
      pending_payout_requests_count: pendingPayoutCount,
      pending_payout_requests_amount: pendingPayoutSum,
    },
  });
});

/**
 * GET /admin/driver/:id/wallet
 */
export const getDriverWalletAdmin = asyncHandler(async (req, res) => {
  const driverId = req.params.id;
  const driver = await Driver.findById(driverId);
  if (!driver) throw new NotFoundError('Driver');

  const { getOrCreateWallet } = await import('../services/walletService.js');
  const wallet = await getOrCreateWallet(driverId);

  res.json({
    status: 'success',
    data: {
      driver_id: driver._id.toString(),
      available_balance: wallet.availableBalance,
      pending_balance: wallet.pendingBalance,
      total_earned: wallet.totalEarned,
      total_withdrawn: wallet.totalWithdrawn,
      currency: wallet.currency,
    },
  });
});

/**
 * GET /admin/transactions
 */
export const getTransactions = asyncHandler(async (req, res) => {
  const { page = 1, limit = 50, driverId, type } = req.query;
  const skip = (parseInt(page) - 1) * parseInt(limit);
  const filter = {};
  if (driverId) filter.driverId = driverId;
  if (type) filter.type = type;

  const [transactions, total] = await Promise.all([
    Transaction.find(filter).sort({ createdAt: -1 }).skip(skip).limit(parseInt(limit)).lean(),
    Transaction.countDocuments(filter),
  ]);

  res.json({
    status: 'success',
    data: {
      transactions: transactions.map((t) => ({
        transaction_id: t.transactionId,
        ride_id: t.rideId?.toString() ?? null,
        driver_id: t.driverId?.toString(),
        type: t.type,
        amount: t.amount,
        currency: t.currency,
        balance_before: t.balanceBefore,
        balance_after: t.balanceAfter,
        created_at: t.createdAt,
        metadata: t.metadata,
      })),
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit)),
      },
    },
  });
});

/**
 * GET /admin/payout-requests
 */
export const listPayoutRequests = asyncHandler(async (req, res) => {
  const { page = 1, limit = 20, status } = req.query;
  const skip = (parseInt(page) - 1) * parseInt(limit);
  const filter = {};
  if (status) filter.status = status;

  const [payouts, total] = await Promise.all([
    PayoutRequest.find(filter)
      .populate({ path: 'driverId', populate: { path: 'user', select: 'name email phone' } })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit))
      .lean(),
    PayoutRequest.countDocuments(filter),
  ]);

  res.json({
    status: 'success',
    data: {
      payout_requests: payouts.map((p) => ({
        payout_request_id: p._id.toString(),
        driver_id: p.driverId?._id?.toString(),
        driver_name: p.driverId?.user?.name ?? null,
        amount: p.amount,
        currency: p.currency,
        status: p.status,
        requested_at: p.requestedAt,
        processed_at: p.processedAt,
        reference: p.reference,
        rejection_reason: p.rejectionReason,
      })),
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit)),
      },
    },
  });
});

/**
 * GET /admin/wallet-transactions - User wallet funding ledger (Paystack top-ups)
 */
export const getWalletTransactions = asyncHandler(async (req, res) => {
  const { page = 1, limit = 50, userId } = req.query;
  const skip = (parseInt(page) - 1) * parseInt(limit);
  const filter = {};
  if (userId) filter.user = userId;

  const [transactions, total] = await Promise.all([
    WalletFundingTransaction.find(filter)
      .populate('user', 'name email phone')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit))
      .lean(),
    WalletFundingTransaction.countDocuments(filter),
  ]);

  res.json({
    status: 'success',
    data: {
      wallet_transactions: transactions.map((t) => ({
        reference: t.reference,
        user_id: t.user?._id?.toString(),
        user_email: t.user?.email,
        type: t.type,
        amount: t.amount,
        currency: t.currency,
        balance_before: t.balanceBefore,
        balance_after: t.balanceAfter,
        created_at: t.createdAt,
        metadata: t.metadata,
      })),
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / parseInt(limit)),
      },
    },
  });
});

/**
 * GET /admin/wallet-summary - Wallet funding aggregates (total funded, refunded, pending, failed)
 */
function sumPaymentAmount(match) {
  return Payment.aggregate([{ $match: match }, { $group: { _id: null, total: { $sum: '$amount' } } }]);
}
function sumPaymentRefundAmount(match) {
  return Payment.aggregate([{ $match: match }, { $group: { _id: null, total: { $sum: '$refundAmount' } } }]);
}

export const getWalletSummary = asyncHandler(async (req, res) => {
  const walletFilter = { paymentType: 'wallet_topup' };

  const completedAgg = sumPaymentAmount({ ...walletFilter, status: 'completed' });
  const refundedAgg = sumPaymentRefundAmount({ ...walletFilter, status: 'refunded' });
  const pendingAgg = sumPaymentAmount({ ...walletFilter, status: { $in: ['initialized', 'pending'] } });
  const failedAgg = sumPaymentAmount({ ...walletFilter, status: 'failed' });

  const [completedRes, refundedRes, pendingCount, pendingRes, failedCount, failedRes] = await Promise.all([
    completedAgg,
    refundedAgg,
    Payment.countDocuments({ ...walletFilter, status: { $in: ['initialized', 'pending'] } }),
    pendingAgg,
    Payment.countDocuments({ ...walletFilter, status: 'failed' }),
    failedAgg,
  ]);

  const completedSum = completedRes[0]?.total ?? 0;
  const refundedSum = refundedRes[0]?.total ?? 0;
  const pendingSum = pendingRes[0]?.total ?? 0;
  const failedSum = failedRes[0]?.total ?? 0;

  res.json({
    status: 'success',
    data: {
      total_funded: completedSum,
      total_refunded: refundedSum,
      pending_funding_count: pendingCount,
      pending_funding_amount: pendingSum,
      failed_count: failedCount,
      failed_amount: failedSum,
    },
  });
});

/**
 * Paystack payments that were received but could not be credited to exactly one rider (read-only).
 * GET /api/admin/paystack-unmatched-payments?status=open|resolved|ignored|all
 * Written by the reconciliation job (services/paystackReconcileService.js); a human decides what to do.
 */
export const listPaystackUnmatchedPayments = asyncHandler(async (req, res) => {
  const status = ['open', 'resolved', 'ignored', 'all'].includes(req.query.status) ? req.query.status : 'open';
  const { pageNum, limitNum, skip } = parseAdminPagination(req.query);
  const filter = status === 'all' ? {} : { status };
  const [rows, total] = await Promise.all([
    PaystackUnmatchedPayment.find(filter).sort({ paidAt: -1, createdAt: -1 }).skip(skip).limit(limitNum).lean(),
    PaystackUnmatchedPayment.countDocuments(filter),
  ]);
  res.json({
    status: 'success',
    data: {
      payments: rows.map((r) => ({
        payment_id: r._id.toString(),
        reference: r.reference,
        amount: r.amountNaira,
        channel: r.channel,
        reason: r.reason,
        customer_code: r.customerCode,
        customer_name: r.customerName,
        account_number: r.accountNumber,
        candidate_user_ids: (r.candidateUserIds || []).map(String),
        attempts: r.attempts,
        last_error: r.lastError,
        status: r.status,
        paid_at: r.paidAt,
        first_seen_at: r.firstSeenAt,
        last_seen_at: r.lastSeenAt,
      })),
      pagination: { page: pageNum, limit: limitNum, total, pages: Math.max(1, Math.ceil(total / limitNum)) },
    },
  });
});

/**
 * Live driver reachability diagnostics - GET /api/admin/drivers/reachability
 *
 * Returns per-driver reachability signals so ops can identify "ghost" drivers
 * who are flagged online but cannot actually receive rides:
 *   - hasPushToken:  one of fcm_token, expoPushToken, or deviceToken is set
 *   - gpsFresh:      currentLocation.lastRealFixAt within 5 min
 *   - reachable:     all signals pass AND driver is available
 */
export const getDriverReachability = asyncHandler(async (req, res) => {
  const drivers = await Driver.find({ isOnline: true })
    .populate('user', 'name phone fcm_token expoPushToken deviceToken')
    .select('_id user isOnline isAvailable currentLocation vehicleDetails')
    .lean();

  const now = Date.now();
  const FRESH_MS = 5 * 60 * 1000;

  const list = drivers.map((d) => {
    const u = d.user || {};
    const hasPushToken = Boolean(u.fcm_token || u.expoPushToken || u.deviceToken);
    const fixMs = d.currentLocation?.lastRealFixAt
      ? new Date(d.currentLocation.lastRealFixAt).getTime()
      : null;
    const gpsAgeS = fixMs != null ? Math.round((now - fixMs) / 1000) : null;
    const gpsFresh = gpsAgeS != null && gpsAgeS * 1000 <= FRESH_MS;
    return {
      driverId: d._id.toString(),
      name: u.name || null,
      phone: u.phone || null,
      isOnline: !!d.isOnline,
      isAvailable: !!d.isAvailable,
      hasPushToken,
      gpsAgeS,
      gpsFresh,
      reachable: hasPushToken && gpsFresh && !!d.isAvailable,
    };
  });

  const summary = {
    total: list.length,
    reachable: list.filter((x) => x.reachable).length,
    missingPushToken: list.filter((x) => !x.hasPushToken).length,
    staleGps: list.filter((x) => !x.gpsFresh).length,
    notAvailable: list.filter((x) => !x.isAvailable).length,
  };

  res.json({
    status: 'success',
    data: { summary, drivers: list },
  });
});
