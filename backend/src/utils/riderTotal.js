/**
 * What the rider pays for a ride: the fare after any promo, plus the service charge that was
 * recorded when they booked. Null when no service charge was recorded, so callers show the fare.
 */
export function riderTotalOf(ride) {
  const fare = ride?.fare;
  if (fare?.riderServiceCharge == null) return null;
  return Number(fare.riderChargeTotal ?? fare.totalFare ?? 0) + Number(fare.riderServiceCharge);
}

/** What the rider hands over for a ride, however they pay. */
export function amountDueOf(ride) {
  return riderTotalOf(ride) ?? Number(ride?.fare?.riderChargeTotal ?? ride?.fare?.totalFare ?? 0);
}

/**
 * The amount the driver's app shows for a ride: the cash to collect, service charge included, or the
 * fare when the app takes the payment.
 */
export function driverCostOf(ride) {
  const cash = String(ride?.paymentMethod || '').toLowerCase() === 'cash';
  return cash ? amountDueOf(ride) : Number(ride?.fare?.totalFare ?? 0);
}
