import { useEffect, useState } from "react";

import { DRIVER_DEMAND } from "@/constants";
import { useOnline } from "@/hooks/useConnectivity";
import apiClient from "@/utils/apiClient";

const REFRESH_MS = 45_000;

type Demand = { level: "unknown" | "none" | "some" | "high"; riders_waiting: number };

/** Live demand around the driver, in words. It says nothing about demand when the server has not told us. */
export function useNearbyDemand(active: boolean, driverOnline: boolean): string {
  const connected = useOnline();
  const [demand, setDemand] = useState<Demand | null>(null);

  useEffect(() => {
    if (!active || !connected) {
      setDemand(null);
      return;
    }
    let stopped = false;
    const refresh = () =>
      apiClient
        .get(DRIVER_DEMAND)
        .then(({ data }) => !stopped && setDemand(data?.data ?? null))
        .catch(() => !stopped && setDemand(null));
    void refresh();
    const timer = setInterval(refresh, REFRESH_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [active, connected]);

  if (!driverOnline) return "Go online to get ride requests";
  if (!demand || demand.level === "unknown") return "Waiting for ride requests";
  if (demand.level === "none") return "No riders waiting nearby right now";
  const waiting = `${demand.riders_waiting} ${demand.riders_waiting === 1 ? "rider" : "riders"} waiting nearby`;
  return demand.level === "high" ? `High demand: ${waiting}` : waiting;
}
