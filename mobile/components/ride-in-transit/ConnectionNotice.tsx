import { Ionicons } from "@expo/vector-icons";
import React from "react";
import { StyleSheet, Text, View } from "react-native";

import { useOnline } from "@/hooks/useConnectivity";

/** Drivers report at least every 30 s, so two minutes of silence means their phone has no signal. */
const DRIVER_QUIET_AFTER_S = 120;

interface Props {
  signalAgeSeconds?: number | null;
  inTrip: boolean;
}

/** Tells the rider who lost connection, and that the trip carries on either way. */
export function ConnectionNotice({ signalAgeSeconds, inTrip }: Props) {
  const online = useOnline();
  const trip = inTrip ? "Your trip is still running" : "Your ride is still booked";
  let text = "";
  if (!online) {
    text = `You're offline. ${trip}, and this screen will catch up when you're back online.`;
  } else if (signalAgeSeconds != null && signalAgeSeconds >= DRIVER_QUIET_AFTER_S) {
    const minutes = Math.floor(signalAgeSeconds / 60);
    const ago = minutes < 60 ? `${minutes} min` : "over an hour";
    text = `Your driver's phone lost connection ${ago} ago. ${trip}. You can still call them.`;
  }
  if (!text) return null;
  return (
    <View style={styles.box} accessibilityRole="alert">
      <Ionicons name="cloud-offline-outline" size={18} color="#92400E" />
      <Text style={styles.text}>{text}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "#FDE68A",
    backgroundColor: "#FFFBEB",
  },
  text: { flex: 1, fontSize: 13, lineHeight: 18, color: "#92400E", fontFamily: "RobotoMedium" },
});
