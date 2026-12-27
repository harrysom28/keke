import logger from '../utils/logger.js';
import { mapRideStatusForClientApi, getLifecycleStatus } from '../utils/rideStatus.js';
import { formatOnlineDurationMs } from '../utils/driverOnlineTime.js';
import { getOccupiedChannels, safeTrigger } from './pusherService.js';

/**
 * Socket.io service for real-time events
 */
class SocketService {
  constructor(io) {
    this.io = io;
    this._onlineTimeInterval = null;
    this._onlineTimePusherInterval = null;
  }

  /**
   * Broadcast live online duration to drivers.
   *
   * Socket.io: every SOCKET_ONLINE_TIME_MS (8s) — same as before. The current
   * mobile app does not use this path for the dashboard label (it only listens
   * on Pusher `private-driver-{id}`), but other socket clients may.
   *
   * Pusher: every PUSHER_ONLINE_TIME_MS (5 min), and only to drivers whose app is connected. `isOnline` stays true
   * after the app is closed (on purpose, see driverAvailabilityService), so publishing to every online driver
   * each minute used 1,440 messages a day per driver with nobody listening, and exhausted the Pusher quota.
   * The home-screen label holds its last value in between.
   */
  startOnlineTimeBroadcast() {
    if (this._onlineTimeInterval) {
      clearInterval(this._onlineTimeInterval);
    }
    if (this._onlineTimePusherInterval) {
      clearInterval(this._onlineTimePusherInterval);
    }

    const SOCKET_ONLINE_TIME_MS = 8000;
    const PUSHER_ONLINE_TIME_MS = 5 * 60_000;

    const buildPayloads = async (filter = {}) => {
      const Driver = (await import('../models/Driver.js')).default;
      const drivers = await Driver.find({ isOnline: true, ...filter })
        .select('todayOnlineMs onlineSessionStartedAt user')
        .populate('user', '_id')
        .lean();
      return drivers.map((d) => {
        let ms = d.todayOnlineMs || 0;
        if (d.onlineSessionStartedAt) {
          ms += Date.now() - new Date(d.onlineSessionStartedAt).getTime();
        }
        return {
          id: d._id.toString(),
          uid: d.user?._id?.toString() || null,
          payload: { timeOnline: formatOnlineDurationMs(ms) },
        };
      });
    };

    const socketTick = async () => {
      if (!this.io) return;
      try {
        // Only drivers connected to this server. Loading every online driver each time grows with the whole fleet.
        const connected = [];
        for (const socket of this.io.sockets?.sockets?.values?.() ?? []) {
          if (socket.driverId) connected.push(socket.driverId);
        }
        if (!connected.length) return;
        for (const { id, uid, payload } of await buildPayloads({ user: { $in: connected } })) {
          this.io.to(`driver:${id}`).emit('ONLINE_TIME_UPDATE', payload);
          if (uid) this.io.to(`user:${uid}`).emit('ONLINE_TIME_UPDATE', payload);
        }
      } catch (err) {
        logger.warn(`Online time socket broadcast tick failed: ${err.message}`);
      }
    };

    const pusherTick = async () => {
      try {
        const occupied = await getOccupiedChannels('private-driver-');
        if (!occupied.size) return;
        for (const { id, payload } of await buildPayloads()) {
          const channel = `private-driver-${id}`;
          if (occupied.has(channel)) void safeTrigger(channel, 'ONLINE_TIME_UPDATE', payload);
        }
      } catch (err) {
        logger.warn(`Online time Pusher broadcast tick failed: ${err.message}`);
      }
    };

    this._onlineTimeInterval = setInterval(socketTick, SOCKET_ONLINE_TIME_MS);
    this._onlineTimePusherInterval = setInterval(pusherTick, PUSHER_ONLINE_TIME_MS);
    socketTick();
    pusherTick();
  }

  /**
   * Emit ride request to nearby drivers
   */
  emitRideRequest(ride, nearbyDrivers) {
    if (!this.io) {
      logger.warn('Socket.io not initialized');
      return;
    }

    const rideData = {
      ride_id: ride._id.toString(),
      rider: {
        user_id: ride.rider._id?.toString() || ride.rider.toString(),
        name: ride.rider.name,
        phone: ride.rider.phone,
        rating: ride.rider.rating || 0,
      },
      pickup: {
        address: ride.pickupLocation.address,
        location: {
          latitude: ride.pickupLocation.coordinates[1],
          longitude: ride.pickupLocation.coordinates[0],
        },
      },
      dropoff: {
        address: ride.dropoffLocation.address,
        location: {
          latitude: ride.dropoffLocation.coordinates[1],
          longitude: ride.dropoffLocation.coordinates[0],
        },
      },
      fare: ride.fare.totalFare,
      distance: ride.distance?.value || 0,
      duration: ride.duration?.estimated || 0,
      vehicle_type: ride.vehicleType._id?.toString() || ride.vehicleType.toString(),
      created_at: ride.createdAt,
    };

    // Emit to all nearby drivers
    nearbyDrivers.forEach((driver) => {
      this.io.to(`driver:${driver._id.toString()}`).emit('ride-request', rideData);
      logger.info(`Ride request emitted to driver ${driver._id}`);
    });

    // Also emit to all available drivers in the area (broadcast)
    this.io.to('available-drivers').emit('new-ride-request', rideData);
  }

  /**
   * Emit a single ride offer to one driver (sequential offer queue payload).
   *
   * `driverUserId` (the driver's User._id) matters: authenticated sockets join
   * `driver:{User._id}` (see server.js authenticate handler), while `driverId`
   * here is the Driver document id — a room no real client is in. Emitting to
   * both keeps any legacy `join-driver` consumers working and actually reaches
   * connected drivers.
   */
  emitRideOfferToDriver(driverId, ridePayload, driverUserId = null) {
    if (!this.io) {
      logger.warn('Socket.io not initialized');
      return;
    }
    const id = typeof driverId === 'string' ? driverId : driverId?.toString?.();
    if (!id) return;
    const rooms = [`driver:${id}`];
    const uid = typeof driverUserId === 'string' ? driverUserId : driverUserId?.toString?.();
    if (uid && uid !== id) rooms.push(`driver:${uid}`);
    const ackPayload = { ...ridePayload, ack_required: true, sent_at: new Date().toISOString() };
    for (const room of rooms) {
      this.io.to(room).emit('ride-request', ridePayload);
      this.io.to(room).emit('NEW_RIDE_REQUEST', ackPayload);
      this.io.to(room).emit('RIDE_REQUEST_RECEIVED', ackPayload);
    }
    logger.info(`Ride offer emitted via Socket.io to driver ${id}${uid && uid !== id ? ` (user ${uid})` : ''}`);
  }

  /**
   * Emit ride status update to rider
   */
  async emitRideStatusUpdate(ride, status, driver = null) {
    if (!this.io) {
      logger.warn('Socket.io not initialized');
      return;
    }

    const statusData = {
      ride_id: ride._id.toString(),
      status: mapRideStatusForClientApi(status),
      internal_status: status,
      lifecycle_status: getLifecycleStatus(status),
      driver: driver ? {
        driver_id: driver._id.toString(),
        name: driver.user?.name,
        phone: driver.user?.phone,
        image: driver.user?.profileImage,
        rating: driver.rating?.average || 0,
        vehicle: {
          make: driver.vehicleDetails?.make,
          model: driver.vehicleDetails?.model,
          plate_number: driver.vehicleDetails?.plateNumber,
          color: driver.vehicleDetails?.color,
        },
        location: driver.currentLocation?.coordinates?.length === 2 ? {
          latitude: driver.currentLocation.coordinates[1],
          longitude: driver.currentLocation.coordinates[0],
        } : null,
      } : null,
      timestamp: new Date(),
    };

    // Emit via Socket.io
    this.io.to(`user:${ride.rider._id.toString()}`).emit('ride-status-update', statusData);
    
    // Emit to driver if assigned
    if (driver) {
      this.io.to(`driver:${driver._id.toString()}`).emit('ride-status-update', statusData);
    }

    // Also emit via Pusher for mobile app
    try {
      const { getPusherService } = await import('./pusherService.js');
      const pusherService = getPusherService();
      pusherService.emitRideStatusUpdate(ride, status, driver);
    } catch (error) {
      logger.warn(`Failed to emit ride status via Pusher: ${error.message}`);
    }

    logger.info(`Ride status update emitted: ${status} for ride ${ride._id}`);
  }

  /**
   * Emit driver location update to rider
   */
  async emitDriverLocationUpdate(ride, driver) {
    // currentLocation is always an object on a Mongoose document, so check the coordinates themselves.
    if (!this.io || driver.currentLocation?.coordinates?.length !== 2) {
      return;
    }

    const locationData = {
      ride_id: ride._id.toString(),
      driver_id: driver._id.toString(),
      location: {
        latitude: driver.currentLocation.coordinates[1],
        longitude: driver.currentLocation.coordinates[0],
        address: driver.currentLocation.address,
      },
      timestamp: new Date(),
    };

    // Emit via Socket.io (primary real-time path)
    this.io.to(`user:${ride.rider._id.toString()}`).emit('driver-location-update', locationData);
    const isTrip = ride.status === 'in-progress';
    this.io.to(`user:${ride.rider._id.toString()}`).emit(
      isTrip ? 'TRIP_LOCATION_UPDATE' : 'DRIVER_LOCATION_UPDATE',
      { ...locationData, phase: isTrip ? 'trip' : 'pickup' }
    );

    // Also emit via Pusher for mobile app
    try {
      const { getPusherService } = await import('./pusherService.js');
      const pusherService = getPusherService();
      
      // Calculate ETA and distance if possible
      let eta = null;
      let distance = null;
      if (ride.pickupLocation && driver.currentLocation) {
        // Simple distance calculation (can be improved with proper routing)
        const lat1 = ride.pickupLocation.coordinates[1];
        const lon1 = ride.pickupLocation.coordinates[0];
        const lat2 = driver.currentLocation.coordinates[1];
        const lon2 = driver.currentLocation.coordinates[0];
        
        // Haversine distance
        const R = 6371; // Earth's radius in km
        const dLat = (lat2 - lat1) * Math.PI / 180;
        const dLon = (lon2 - lon1) * Math.PI / 180;
        const a = Math.sin(dLat/2) * Math.sin(dLat/2) +
                  Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
                  Math.sin(dLon/2) * Math.sin(dLon/2);
        const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
        distance = R * c; // Distance in km
        
        // Estimate ETA (assuming average speed of 30 km/h in city)
        eta = (distance / 30) * 60; // ETA in minutes
      }
      
      pusherService.emitDriverLocationUpdate(ride, driver, eta, distance);
    } catch (error) {
      logger.warn(`Failed to emit driver location via Pusher: ${error.message}`);
    }
  }

  /**
   * Emit ride accepted notification to rider
   */
  async emitRideAccepted(ride, driver) {
    if (!this.io) {
      return;
    }

    const acceptedData = {
      ride_id: ride._id.toString(),
      driver: {
        driver_id: driver._id.toString(),
        name: driver.user?.name,
        phone: driver.user?.phone,
        image: driver.user?.profileImage,
        rating: driver.rating?.average || 0,
        vehicle: {
          make: driver.vehicleDetails?.make,
          model: driver.vehicleDetails?.model,
          plate_number: driver.vehicleDetails?.plateNumber,
          color: driver.vehicleDetails?.color,
        },
        location: driver.currentLocation?.coordinates?.length === 2 ? {
          latitude: driver.currentLocation.coordinates[1],
          longitude: driver.currentLocation.coordinates[0],
        } : null,
        eta: null, // Calculate ETA
      },
      status: 'accepted',
      timestamp: new Date(),
    };

    this.io.to(`user:${ride.rider._id.toString()}`).emit('ride-accepted', acceptedData);
    this.io.to(`user:${ride.rider._id.toString()}`).emit('RIDE_ACCEPTED', acceptedData);

    try {
      const { getPusherService } = await import('./pusherService.js');
      const pusherService = getPusherService();
      pusherService?.emitRideAccepted?.(ride, driver);
    } catch (error) {
      logger.warn(`Failed to emit ride_accepted via Pusher: ${error.message}`);
    }

    logger.info(`Ride accepted notification sent to rider for ride ${ride._id}`);
  }

  /**
   * Emit ride started notification
   */
  async emitRideStarted(ride, driver) {
    if (!this.io) {
      return;
    }

    const startedData = {
      ride_id: ride._id.toString(),
      status: 'in-progress',
      started_at: ride.startedAt || new Date(),
      timestamp: new Date(),
    };

    // Emit via Socket.io
    this.io.to(`user:${ride.rider._id.toString()}`).emit('ride-started', startedData);
    this.io.to(`driver:${driver._id.toString()}`).emit('ride-started', startedData);
    
    // Also emit via Pusher for mobile app
    try {
      const { getPusherService } = await import('./pusherService.js');
      const pusherService = getPusherService();
      pusherService.emitRideStarted(ride, driver);
    } catch (error) {
      logger.warn(`Failed to emit ride started via Pusher: ${error.message}`);
    }
    
    logger.info(`Ride started notification sent for ride ${ride._id}`);
  }

  /**
   * Emit ride completed notification
   */
  async emitRideCompleted(ride) {
    if (!this.io) {
      return;
    }

    const completedData = {
      ride_id: ride._id.toString(),
      status: 'completed',
      completed_at: ride.completedAt || new Date(),
      fare: ride.fare.totalFare,
      payment_status: ride.paymentStatus,
      timestamp: new Date(),
    };

    // Emit via Socket.io
    this.io.to(`user:${ride.rider._id.toString()}`).emit('ride-completed', completedData);
    if (ride.driver) {
      this.io.to(`driver:${ride.driver._id.toString()}`).emit('ride-completed', completedData);
    }
    
    // Also emit via Pusher for mobile app
    try {
      const { getPusherService } = await import('./pusherService.js');
      const pusherService = getPusherService();
      pusherService.emitRideCompleted(ride);
    } catch (error) {
      logger.warn(`Failed to emit ride completed via Pusher: ${error.message}`);
    }
    
    logger.info(`Ride completed notification sent for ride ${ride._id}`);
  }

  /**
   * Emit ride cancelled notification
   */
  async emitRideCancelled(ride, cancelledBy, reason) {
    if (!this.io) {
      return;
    }

    const internalStatus = ride.status || 'cancelled';
    const clientStatus = internalStatus === 'searching' ? 'requested' : internalStatus;
    const cancelledData = {
      ride_id: ride._id.toString(),
      rideId: ride._id.toString(),
      status: clientStatus,
      internal_status: internalStatus,
      cancelled_by: cancelledBy,
      reason: reason || null,
      cancellation_fee: ride.cancellation?.cancellationFee || 0,
      driver_compensation: ride.cancellation?.driverCompensation ?? null,
      platform_retention: ride.cancellation?.platformRetention ?? null,
      subType: cancelledBy === 'driver' ? 'driver_cancelled' : 'ride_cancelled',
      event_key:
        cancelledBy === 'driver' ? 'ride_cancelled_by_driver' : 'ride_cancelled_by_rider',
      timestamp: new Date(),
    };

    this.io.to(`user:${ride.rider._id.toString()}`).emit('ride-cancelled', cancelledData);
    this.io.to(`user:${ride.rider._id.toString()}`).emit('RIDE_CANCELLED', cancelledData);
    if (ride.driver) {
      const driverRoom = ride.driver._id?.toString?.() || ride.driver.toString();
      this.io.to(`driver:${driverRoom}`).emit('ride-cancelled', cancelledData);
    }

    try {
      const { getPusherService } = await import('./pusherService.js');
      const pusherService = getPusherService();
      pusherService?.emitRideCancelled?.(ride, cancelledBy, reason);
    } catch (error) {
      logger.warn(`Failed to emit ride_cancelled via Pusher: ${error.message}`);
    }

    logger.info(`Ride cancelled notification sent for ride ${ride._id}`);
  }

  /**
   * Handle driver joining/leaving availability
   */
  handleDriverAvailability(driverId, isAvailable) {
    if (!this.io) {
      return;
    }

    if (isAvailable) {
      this.io.sockets.sockets.forEach((socket) => {
        if (socket.driverId === driverId.toString()) {
          socket.join('available-drivers');
          socket.join(`driver:${driverId}`);
        }
      });
    } else {
      this.io.to(`driver:${driverId}`).socketsLeave('available-drivers');
    }
  }

  /**
   * Emit message to ride chat room
   */
  emitChatMessage(rideId, message) {
    if (!this.io) {
      return;
    }

    this.io.to(`ride:${rideId}`).emit('new-chat-message', message);
    logger.info(`Chat message emitted to ride ${rideId}`);
  }

  /**
   * Push inbox notification to a user's connected clients (real-time list + badge).
   */
  emitNewNotification(userId, payload) {
    if (!this.io || !userId) {
      return;
    }
    const uid = typeof userId === 'string' ? userId : userId?.toString?.();
    if (!uid) return;
    this.io.to(`user:${uid}`).emit('NEW_NOTIFICATION', payload);
  }
}

let socketServiceInstance = null;

/**
 * Initialize socket service
 */
export const initializeSocketService = (io) => {
  socketServiceInstance = new SocketService(io);
  return socketServiceInstance;
};

/**
 * Get socket service instance
 */
export const getSocketService = () => {
  if (!socketServiceInstance) {
    logger.warn('Socket service not initialized');
  }
  return socketServiceInstance;
};

export default SocketService;
