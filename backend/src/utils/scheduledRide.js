/**
 * Shared scheduled-ride matching window.
 * Used by the 60s poller and by driver-cancel rematch so they cannot drift.
 */
export const SCHEDULED_DISPATCH_LEAD_MS = 5 * 60 * 1000;

/** How long before pickup the driver of an accepted booking is reminded of it. */
export const PICKUP_REMINDER_LEAD_MS = 30 * 60 * 1000;

/**
 * True when pickup is within the dispatch lead (or already overdue).
 * Missing/invalid scheduledAt is treated as due so we rematch immediately.
 */
export function isScheduledRideInDispatchWindow(scheduledAt, now = new Date()) {
  if (!scheduledAt) return true;
  const t = new Date(scheduledAt).getTime();
  if (Number.isNaN(t)) return true;
  return t <= now.getTime() + SCHEDULED_DISPATCH_LEAD_MS;
}

export function isScheduledRideOverdue(scheduledAt, now = new Date()) {
  if (!scheduledAt) return true;
  const t = new Date(scheduledAt).getTime();
  if (Number.isNaN(t)) return true;
  return t < now.getTime();
}

/**
 * Mongo condition: leaves out bookings whose pickup is still ahead. A driver can accept a booking days early; until the
 * pickup is near it is not a trip: it must not go "en route", count as an active ride, or be swept as a no-show.
 * A trip that was already started (or whose driver has arrived) counts whatever its scheduled time says.
 */
export function pickupIsNear(now = new Date()) {
  return {
    $or: [
      { isScheduled: { $ne: true } },
      { status: { $in: ['arrived', 'in-progress'] } },
      { scheduledAt: null }, // also matches a missing field
      { scheduledAt: { $lte: new Date(now.getTime() + SCHEDULED_DISPATCH_LEAD_MS) } },
    ],
  };
}
