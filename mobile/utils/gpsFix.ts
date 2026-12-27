import { haversineKm } from "@/utils/haversine";

type Fix = { latitude: number; longitude: number; accuracy?: number | null };

const MAX_ACCURACY_M = 100;
const MIN_MOVE_M = 25;
const GEOCODE_MOVE_M = 100;

const metres = (a: Fix, b: Fix) => haversineKm(a, b) * 1000;
const known = (f: Fix | null | undefined): f is Fix => !!f && (f.latitude !== 0 || f.longitude !== 0);

/**
 * Should a new GPS reading replace the one on screen? Yes when it is sharper, or when the phone has
 * really moved. (Accepting only sharper readings froze the dot after the first good one.)
 */
export function shouldUseFix(prev: Fix | null, next: Fix): boolean {
  const accuracy = next.accuracy || Infinity;
  if (accuracy >= MAX_ACCURACY_M) return false;
  if (!known(prev)) return true;
  if (accuracy < (prev.accuracy || Infinity)) return true;
  // A blurry reading can "move" by its own error; require more movement than that.
  return metres(prev, next) >= Math.max(MIN_MOVE_M, accuracy / 2);
}

/** Address lookups are slow and rate limited, so only repeat them after a real change of place. */
export function shouldLookUpAddress(prev: Fix | null, next: Fix): boolean {
  return !known(prev) || metres(prev, next) >= GEOCODE_MOVE_M;
}
