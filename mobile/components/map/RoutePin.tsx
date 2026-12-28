import React from "react";
import { StyleSheet, Text, View } from "react-native";
import { Marker } from "react-native-maps";

import { useBriefRedraw } from "@/components/map/KekeIcon";
import type { LatLng } from "@/utils/polylineDecoder";

const DOT = 22;
const DOT_BOX = 40;
const LABEL_BOX = 34;
const WIDTH = 200;

interface Props {
  coordinate: LatLng;
  color: string;
  label?: string | null;
  labelColor?: string;
  /** Pickup labels go above and drop-off labels below, so close pins do not cover each other. */
  labelSide?: "above" | "below";
  zIndex?: number;
  /** Read by react-native-map-clustering. */
  cluster?: boolean;
}

/** Pickup / drop-off point. The centre of the dot sits exactly on the coordinate, label or not. */
export function RoutePin({ coordinate, color, label, labelColor = color, labelSide = "below", zIndex }: Props) {
  const redraw = useBriefRedraw(label);
  const height = DOT_BOX + (label ? LABEL_BOX : 0);
  const above = !!label && labelSide === "above";
  const dotCentre = above ? height - DOT_BOX / 2 : DOT_BOX / 2;

  return (
    <Marker
      coordinate={coordinate}
      anchor={{ x: 0.5, y: dotCentre / height }}
      tracksViewChanges={redraw}
      zIndex={zIndex}
    >
      <View style={{ width: WIDTH, height, flexDirection: above ? "column-reverse" : "column" }} pointerEvents="none">
        <View style={styles.dotBox}>
          <View style={[styles.halo, { backgroundColor: color }]} />
          <View style={[styles.dot, { backgroundColor: color }]} />
        </View>
        {label ? (
          <View style={styles.labelBox}>
            <View style={[styles.label, { backgroundColor: labelColor }]}>
              <Text style={styles.labelText} numberOfLines={1} maxFontSizeMultiplier={1.2}>
                {label}
              </Text>
            </View>
          </View>
        ) : null}
      </View>
    </Marker>
  );
}

const styles = StyleSheet.create({
  dotBox: { height: DOT_BOX, alignItems: "center", justifyContent: "center" },
  halo: { position: "absolute", width: 38, height: 38, borderRadius: 19, opacity: 0.18 },
  dot: { width: DOT, height: DOT, borderRadius: DOT / 2, borderWidth: 3, borderColor: "#FFFFFF" },
  labelBox: { height: LABEL_BOX, alignItems: "center", justifyContent: "center" },
  label: { maxWidth: WIDTH, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 16 },
  labelText: { fontSize: 12, fontWeight: "700", color: "#FFFFFF" },
});
