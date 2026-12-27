/**
 * What the rider pays for a ride: the fare after any promo, plus the service charge that was
 * recorded when they booked. Null when no service charge was recorded, so callers show the fare.
 */
export function riderTotalOf(ride) {
  const fare = ride?.fare;
  if (fare?.riderServiceCharge == null) return null;
  return Number(fare.riderChargeTotal ?? fare.totalFare ?? 0) + Number(fare.riderServiceCharge);
}
