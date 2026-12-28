import { MaterialCommunityIcons } from "@expo/vector-icons";
import React from "react";
import { TouchableOpacity, View, type StyleProp, type ViewStyle } from "react-native";

interface Props {
  value: number;
  onChange: (value: number) => void;
  size?: number;
  style?: StyleProp<ViewStyle>;
}

/** Replaces react-native-ratings, whose stars are invisible on React 19 (it relies on defaultProps). */
export function StarRating({ value, onChange, size = 34, style }: Props) {
  return (
    <View style={[{ flexDirection: "row", alignSelf: "center", gap: 10 }, style]}>
      {[1, 2, 3, 4, 5].map((n) => (
        <TouchableOpacity
          key={n}
          onPress={() => onChange(n)}
          hitSlop={4}
          accessibilityRole="button"
          accessibilityLabel={`${n} star${n === 1 ? "" : "s"}`}
          accessibilityState={{ selected: n <= value }}
        >
          <MaterialCommunityIcons
            name={n <= value ? "star" : "star-outline"}
            size={size}
            color={n <= value ? "#3C8F7C" : "#BDC3C7"}
          />
        </TouchableOpacity>
      ))}
    </View>
  );
}
