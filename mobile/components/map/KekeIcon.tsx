import { MaterialCommunityIcons } from "@expo/vector-icons";
import React, { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";

/**
 * Lets the map redraw a custom marker for a moment after it changes. Redrawing on every frame
 * (the default) is what makes maps with several markers stutter.
 */
export function useBriefRedraw(value?: unknown) {
  const [redraw, setRedraw] = useState(true);
  useEffect(() => {
    setRedraw(true);
    const timer = setTimeout(() => setRedraw(false), 800);
    return () => clearTimeout(timer);
  }, [value]);
  return redraw;
}

/** Keke on the map: solid dark for your driver, white for the others nearby. */
export function KekeIcon({ assigned = false }: { assigned?: boolean }) {
  return (
    <View style={[styles.circle, assigned ? styles.assigned : styles.nearby]}>
      <MaterialCommunityIcons name="rickshaw" size={assigned ? 24 : 19} color={assigned ? "#FFFFFF" : "#2E7D52"} />
    </View>
  );
}

const styles = StyleSheet.create({
  circle: { alignItems: "center", justifyContent: "center", borderWidth: 2 },
  assigned: { width: 40, height: 40, borderRadius: 20, backgroundColor: "#111827", borderColor: "#FFFFFF" },
  nearby: { width: 32, height: 32, borderRadius: 16, backgroundColor: "#FFFFFF", borderColor: "#2E7D52" },
});
