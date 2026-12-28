import { useEffect, useRef, useSyncExternalStore } from "react";
import { AppState } from "react-native";

import { checkConnection, isOnline, subscribeConnectivity } from "@/utils/connectivity";

export const useOnline = () => useSyncExternalStore(subscribeConnectivity, isOnline, isOnline);

/** Runs `onResume` when the app returns from the background and when a lost connection comes back. */
export function useOnResume(onResume: () => void) {
  const latest = useRef(onResume);
  latest.current = onResume;

  useEffect(() => {
    let wasOnline = isOnline();
    const unsubscribe = subscribeConnectivity(() => {
      const now = isOnline();
      if (now && !wasOnline) latest.current();
      wasOnline = now;
    });
    let wasInBackground = AppState.currentState === "background";
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "background") wasInBackground = true;
      if (state !== "active" || !wasInBackground) return;
      wasInBackground = false;
      if (isOnline()) latest.current();
      else void checkConnection();
    });
    return () => {
      unsubscribe();
      sub.remove();
    };
  }, []);
}
