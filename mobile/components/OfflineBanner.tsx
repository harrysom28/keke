import { Ionicons } from "@expo/vector-icons";
import React from "react";
import { StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useOnline } from "@/hooks/useConnectivity";

/** Sits above every screen and sheet while the server cannot be reached. */
export function OfflineBanner() {
  const insets = useSafeAreaInsets();
  if (useOnline()) return null;
  return (
    <View style={[styles.wrap, { top: insets.top + 4 }]} pointerEvents="none">
      <View style={styles.pill} accessibilityRole="alert" accessibilityLiveRegion="polite">
        <Ionicons name="cloud-offline-outline" size={16} color="#FFFFFF" />
        <Text style={styles.text} numberOfLines={1} maxFontSizeMultiplier={1.3}>
          No connection. Reconnecting…
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    position: "absolute",
    left: 16,
    right: 16,
    alignItems: "center",
    zIndex: 100000,
    elevation: 24,
  },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    maxWidth: 420,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 18,
    backgroundColor: "#1F2937",
  },
  text: { flexShrink: 1, color: "#FFFFFF", fontSize: 13, fontFamily: "RobotoMedium" },
});
