import React, { memo, useEffect, useRef } from "react";
import { AnimatedRegion, Marker } from "react-native-maps";

import { KekeIcon, useBriefRedraw } from "@/components/map/KekeIcon";

export interface LiveDriverMarkerProps {
  latitude: number;
  longitude: number;
  zIndex?: number;
}

function LiveDriverMarkerComponent({
  latitude,
  longitude,
  zIndex,
}: LiveDriverMarkerProps) {
  const coordinate = useRef(
    new AnimatedRegion({
      latitude,
      longitude,
      latitudeDelta: 0,
      longitudeDelta: 0,
    })
  ).current;

  useEffect(() => {
    coordinate
      .timing({
        latitude,
        longitude,
        latitudeDelta: 0,
        longitudeDelta: 0,
        duration: 600,
        useNativeDriver: false,
      })
      .start();
  }, [latitude, longitude, coordinate]);

  const redraw = useBriefRedraw();

  return (
    <Marker.Animated
      coordinate={coordinate}
      anchor={{ x: 0.5, y: 0.5 }}
      zIndex={zIndex}
      tracksViewChanges={redraw}
      cluster={false}
    >
      <KekeIcon assigned />
    </Marker.Animated>
  );
}

export const LiveDriverMarker = memo(
  LiveDriverMarkerComponent,
  (prev, next) =>
    prev.latitude === next.latitude &&
    prev.longitude === next.longitude
);
