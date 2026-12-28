import React, { useMemo, memo } from "react";
import { Marker } from "react-native-maps";
import { KekeIcon, useBriefRedraw } from "@/components/map/KekeIcon";
import type { DriverMapItem } from "../types/driver";

interface DriverMarkerProps {
  driver: DriverMapItem;
  zIndex?: number;
  /** Passed when used inside react-native-map-clustering so the marker can be clustered */
  coordinate?: { latitude: number; longitude: number };
}

function DriverMarkerComponent({ driver, coordinate: coordinateProp, zIndex }: DriverMarkerProps) {
  const coordinate = useMemo(
    () => coordinateProp ?? { latitude: driver.latitude, longitude: driver.longitude },
    [coordinateProp, driver.latitude, driver.longitude]
  );

  const redraw = useBriefRedraw();

  return (
    <Marker
      coordinate={coordinate}
      anchor={{ x: 0.5, y: 0.5 }}
      tracksViewChanges={redraw}
      zIndex={zIndex}
    >
      <KekeIcon />
    </Marker>
  );
}

export const DriverMarker = memo(
  DriverMarkerComponent,
  (prev, next) =>
    prev.driver.latitude === next.driver.latitude &&
    prev.driver.longitude === next.driver.longitude
);
