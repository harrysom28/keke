import { ClusterAdapterWithHeartbeat } from 'socket.io-adapter';
import logger from '../utils/logger.js';

const CHANNEL = 'socket.io:cluster';

/**
 * Carry Socket.io messages between server copies through Redis, so a rider connected to one copy hears about a driver
 * connected to another. Needed only when more than one copy of the API runs (SOCKET_CLUSTER=true).
 */
export async function useSocketCluster(io, redis) {
  const subscriber = redis.duplicate();
  subscriber.on('error', (err) => logger.warn(`Socket cluster subscriber: ${err.message}`));
  await subscriber.connect();

  const adapters = new Set();
  // Never rejects: Socket.io drops the message for its own clients too when publishing fails.
  const publish = (nsp, payload) =>
    redis
      .publish(`${CHANNEL}:${nsp}`, JSON.stringify(payload))
      .catch((err) => logger.warn(`Socket cluster publish failed: ${err.message}`));

  class RedisClusterAdapter extends ClusterAdapterWithHeartbeat {
    constructor(nsp) {
      super(nsp, {});
      adapters.add(this);
    }

    async doPublish(message) {
      // Not awaited, so a slow Redis cannot delay clients connected to this copy.
      void publish(this.nsp.name, { message });
      return '';
    }

    async doPublishResponse(requesterUid, response) {
      void publish(this.nsp.name, { requesterUid, response });
    }

    close() {
      adapters.delete(this);
      super.close();
    }
  }

  await subscriber.pSubscribe(`${CHANNEL}:*`, (raw, channel) => {
    try {
      const { message, requesterUid, response } = JSON.parse(raw);
      for (const adapter of adapters) {
        if (channel !== `${CHANNEL}:${adapter.nsp.name}`) continue;
        if (message) adapter.onMessage(message);
        else if (requesterUid === adapter.uid) adapter.onResponse(response);
      }
    } catch (err) {
      logger.warn(`Socket cluster message ignored: ${err.message}`);
    }
  });

  io.adapter(RedisClusterAdapter);
  logger.info('Socket.io messages are shared between server copies');
  return () => subscriber.disconnect();
}
