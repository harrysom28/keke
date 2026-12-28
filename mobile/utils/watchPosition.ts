import * as Location from "expo-location";

const RESTART_AFTER_MS = 3000;

/**
 * Location.watchPositionAsync that survives lost GPS.
 *
 * On iPhone, expo-location ends a watch for good at the first error, and iOS reports one whenever it
 * briefly has no fix (a tunnel, a dead zone). Without a restart the dot on the map froze there for the
 * rest of the trip.
 */
export async function watchPosition(
  options: Location.LocationOptions,
  onLocation: Location.LocationCallback
): Promise<Location.LocationSubscription> {
  let removed = false;
  let current: Location.LocationSubscription | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const restartSoon = () => {
    if (removed || timer) return;
    timer = setTimeout(() => {
      timer = null;
      current?.remove();
      current = null;
      start().catch(restartSoon);
    }, RESTART_AFTER_MS);
  };

  const start = async () => {
    const next = await Location.watchPositionAsync(options, onLocation, restartSoon);
    if (removed) next.remove();
    else current = next;
  };

  await start();
  return {
    remove() {
      removed = true;
      if (timer) clearTimeout(timer);
      current?.remove();
      current = null;
    },
  };
}
