import mongoose from 'mongoose';
import Driver from '../models/Driver.js';
import Ride from '../models/Ride.js';
import logger from '../utils/logger.js';
import { isRideParticipant } from '../utils/rideParticipants.js';

/**
 * Rooms carry private data (ride offers with phone numbers, chat, notifications), so a socket may only join rooms that
 * belong to the user it authenticated as. `socket.authReady` is the promise of the authenticate step in progress: apps
 * send `authenticate` and `join` back to back, so joins wait for it.
 */
export function registerRoomHandlers(socket) {
  const refuse = (room) =>
    logger.warn(`Socket ${socket.id} refused room ${room} (user ${socket.userId || 'not authenticated'})`);

  const on = (event, handler) =>
    socket.on(event, async (arg) => {
      try {
        await socket.authReady;
        await handler(arg != null ? String(arg) : '');
      } catch (err) {
        logger.error(`Socket ${event} failed: ${err.message}`);
      }
    });

  const isSelf = (id) => !!id && !!socket.userId && String(socket.userId) === id;

  on('join', (userId) => {
    if (!isSelf(userId)) return refuse(`user:${userId}`);
    socket.join(`user:${userId}`);
  });

  on('leave', (userId) => {
    if (isSelf(userId)) socket.leave(`user:${userId}`);
  });

  // Driver rooms exist under both the user id and the driver profile id.
  on('join-driver', async (driverId) => {
    const allowed =
      socket.userRole === 'driver' &&
      (isSelf(driverId) ||
        (mongoose.isValidObjectId(driverId) && !!(await Driver.exists({ _id: driverId, user: socket.userId }))));
    if (!allowed) return refuse(`driver:${driverId}`);
    socket.join(`driver:${driverId}`);
    socket.join('available-drivers');
  });

  on('join-ride-chat', async (rideId) => {
    const ride =
      socket.userId && mongoose.isValidObjectId(rideId)
        ? await Ride.findById(rideId).select('rider driver').lean()
        : null;
    if (!(await isRideParticipant(ride, { _id: socket.userId, role: socket.userRole }))) {
      return refuse(`ride:${rideId}`);
    }
    socket.join(`ride:${rideId}`);
  });

  on('leave-ride-chat', (rideId) => socket.leave(`ride:${rideId}`));
}
