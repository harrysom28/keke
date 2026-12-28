/**
 * Normalizes active-ride / completed-ride payloads for RideSummaryView.
 */

type LocLike = {
  name?: string | null;
  address?: string | null;
  lat?: string | number | null;
  long?: string | number | null;
};

export type RideSummaryModel = {
  pickup_name: string;
  dropoff_name: string;
  fareDisplay: string;
  baseFare: number;
  serviceCharge: number;
  total: number;
  paymentLabel: string;
  isCashPayment: boolean;
  isWalletPayment: boolean;
  paymentStatus: string;
  summaryTitle: string;
  summarySubtitle: string;
  amountLabel: string;
  footerPaymentText: string;
  amountDueOutstanding: boolean;
  distance?: string;
  duration?: string;
  driver_name?: string;
};

function pickLocationLabel(loc?: LocLike | null): string {
  if (!loc || typeof loc !== "object") return "";
  const name = typeof loc.name === "string" ? loc.name.trim() : "";
  const address = typeof loc.address === "string" ? loc.address.trim() : "";
  return name || address || "";
}

function toNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function mapRideToSummary(
  ride: Record<string, unknown> | null | undefined
): RideSummaryModel {
  const r = ride && typeof ride === "object" ? ride : {};
  const origin = r.origin as LocLike | undefined;
  const destination = r.destination as LocLike | undefined;

  const pickup_name =
    pickLocationLabel({
      name: (r.pickup_name as string) ?? origin?.name,
      address: (r.pickup_address as string) ?? origin?.address,
    }) || "Pickup location";

  const dropoff_name =
    pickLocationLabel({
      name: (r.dropoff_name as string) ?? destination?.name,
      address: (r.dropoff_address as string) ?? destination?.address,
    }) || "Dropoff location";

  const fareObj = r.fare as Record<string, unknown> | undefined;
  const fareBreakdown = r.fareBreakdown as Record<string, unknown> | undefined;
  const fareBreakdownApi = r.fare_breakdown as Record<string, unknown> | undefined;

  const serviceCharge = toNumber(
    fareBreakdown?.serviceCharge ??
      fareBreakdownApi?.service_charge ??
      r.service_charge ??
      fareObj?.riderServiceCharge
  );

  // `cost` is the whole amount to pay whenever the server also sends `service_charge`.
  const costFare =
    r.cost != null && r.service_charge != null
      ? Math.max(0, toNumber(r.cost) - toNumber(r.service_charge))
      : r.cost;
  const baseFare = toNumber(
    fareBreakdown?.baseFare ??
      fareBreakdownApi?.ride_fare ??
      costFare ??
      fareObj?.totalFare ??
      r.fare_amount
  );

  const summed = baseFare + serviceCharge;
  let total = toNumber(fareBreakdown?.total ?? fareBreakdownApi?.total_paid);
  if (total <= 0 && summed > 0) {
    total = summed;
  }
  if (total <= 0 && baseFare > 0) {
    total = baseFare;
  }

  const fareDisplay = (total > 0 ? total : summed).toLocaleString();

  const driver = r.driver as Record<string, unknown> | undefined;
  const driverName =
    (driver?.driver_name as string) ||
    (driver?.name as string) ||
    (r.driver_name as string) ||
    undefined;

  const paymentMethod = String(
    r.payment_type ?? r.paymentMethod ?? r.payment_method ?? "cash"
  ).toLowerCase();
  const paymentStatus = String(
    r.payment_status ?? r.paymentStatus ?? ""
  ).toLowerCase();
  const isCashPayment = paymentMethod === "cash";
  const isWalletPayment = paymentMethod === "wallet";
  const paymentLabel =
    paymentMethod === "cash"
      ? "Cash"
      : paymentMethod === "wallet"
        ? "Wallet"
        : paymentMethod === "card"
          ? "Card"
          : paymentMethod === "bank_transfer" || paymentMethod === "transfer"
            ? "Bank Transfer"
            : paymentMethod;

  const cashCollected =
    paymentStatus === "cash_collected" || paymentStatus === "completed";

  const summaryTitle = isCashPayment && !cashCollected
    ? "Trip complete"
    : "Ride Complete";

  const summarySubtitle = isCashPayment && !cashCollected
    ? "Please pay your driver before leaving"
    : driverName
      ? `${driverName} dropped you off`
      : "Your driver dropped you off";

  const amountLabel = isCashPayment && !cashCollected
    ? "Amount due"
    : isCashPayment
      ? "Paid in cash"
      : "Total paid";

  const footerPaymentText = isCashPayment && !cashCollected
    ? `Pay driver ₦${fareDisplay} in cash`
    : isCashPayment
      ? `Paid ₦${fareDisplay} in cash`
      : `Paid via ${paymentLabel}`;

  const distanceRaw = r.distance;
  const distance =
    typeof distanceRaw === "object" && distanceRaw !== null && "text" in distanceRaw
      ? String((distanceRaw as { text?: string }).text ?? "")
      : typeof distanceRaw === "number"
        ? `${Math.round(distanceRaw * 10) / 10} km`
        : typeof distanceRaw === "string"
          ? distanceRaw
          : undefined;

  const durationRaw = r.duration;
  const duration =
    typeof durationRaw === "object" && durationRaw !== null && "text" in durationRaw
      ? String((durationRaw as { text?: string }).text ?? "")
      : typeof durationRaw === "number"
        ? `${durationRaw} min`
        : typeof durationRaw === "string"
          ? durationRaw
          : undefined;

  return {
    pickup_name,
    dropoff_name,
    fareDisplay,
    baseFare,
    serviceCharge,
    total: total > 0 ? total : summed,
    paymentLabel,
    isCashPayment,
    isWalletPayment,
    paymentStatus,
    summaryTitle,
    summarySubtitle,
    amountLabel,
    footerPaymentText,
    amountDueOutstanding: isCashPayment && !cashCollected,
    distance: distance || undefined,
    duration: duration || undefined,
    driver_name: driverName,
  };
}
