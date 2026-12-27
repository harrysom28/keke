import Driver from '../models/Driver.js';

const idOf = (ref) => (ref?._id ?? ref)?.toString?.() || null;

/**
 * True when `user` is the rider or the assigned driver of `ride`, or an admin.
 * @param {object} ride  ride with `rider` and `driver` (ids or populated)
 * @param {{_id?: any, id?: any, role?: string}} user
 */
export async function isRideParticipant(ride, user) {
  const userId = idOf(user) || user?.id?.toString?.();
  if (!ride || !userId) return false;
  if (user.role === 'admin') return true;
  if (idOf(ride.rider) === userId) return true;
  const driverId = idOf(ride.driver);
  return !!driverId && !!(await Driver.exists({ _id: driverId, user: userId }));
}
