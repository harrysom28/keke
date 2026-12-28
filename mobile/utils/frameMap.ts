import { haversineKm } from "@/utils/haversine";

export interface MapPoint {
  latitude: number;
  longitude: number;
}

/** Size of the part of the map that no sheet, card or button covers. */
export interface MapArea {
  width: number;
  height: number;
}

type FramableMap = {
  animateCamera?: (camera: { center: MapPoint; zoom: number }, options?: { duration: number }) => void;
};

/** At zoom 0 Google Maps draws the whole world 256 points wide. */
const WORLD_PX = 256;
/** Street level: closer than this a short trip would fill the map with a single building. */
const MAX_ZOOM = 16;
/** Further apart than this is bad data: show the first point rather than half a continent. */
const MAX_DISTANCE_KM = 150;
/** Room for the labels above the pickup and below the drop-off, and for half a label each side. */
const LABEL_ROOM = { x: 130, y: 120 };

const isRealPoint = (p: MapPoint) =>
  Number.isFinite(p.latitude) &&
  Number.isFinite(p.longitude) &&
  !(Math.abs(p.latitude) < 0.01 && Math.abs(p.longitude) < 0.01);

/** Mercator height of a latitude, as a fraction of the world. */
const mercatorY = (latitude: number) => {
  const s = Math.sin((latitude * Math.PI) / 180);
  return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
};

export function cameraForPair(a: MapPoint, b: MapPoint, area: MapArea) {
  if (haversineKm(a, b) > MAX_DISTANCE_KM) {
    return { center: { latitude: a.latitude, longitude: a.longitude }, zoom: 14 };
  }
  const zoomToFit = (room: number, span: number) => Math.log2(Math.max(room, 60) / (WORLD_PX * Math.max(span, 1e-9)));
  return {
    center: { latitude: (a.latitude + b.latitude) / 2, longitude: (a.longitude + b.longitude) / 2 },
    zoom: Math.min(
      MAX_ZOOM,
      zoomToFit(area.width - LABEL_ROOM.x, Math.abs(a.longitude - b.longitude) / 360),
      zoomToFit(area.height - LABEL_ROOM.y, Math.abs(mercatorY(a.latitude) - mercatorY(b.latitude)))
    ),
  };
}

/**
 * Show two points in the uncovered part of the map. Every camera move on the rider map that
 * frames a pair goes through here, so they agree.
 *
 * Not fitToCoordinates(): iOS and Android combine its edge padding with the map's own padding
 * differently, and both framed the route wrongly once a sheet was open.
 */
export function frameMap(map: unknown, a: MapPoint, b: MapPoint, area: MapArea | null): boolean {
  const target = map as FramableMap | null | undefined;
  if (!target?.animateCamera || !area?.height || !isRealPoint(a) || !isRealPoint(b)) return false;
  target.animateCamera(cameraForPair(a, b, area), { duration: 500 });
  return true;
}
