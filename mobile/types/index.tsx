export type TUser = {
  address: string | null;
  balance: string;
  city: string;
  country: string;
  driver_id: string;
  email: string;
  gender: string;
  image: string;
  is_reg_completed: boolean;
  is_reg_verified: boolean;
  name: string;
  phone: string;
  police_emergency_contact: string | null;
  role: "passenger" | "driver"; // Assuming possible roles
  state: string;
  topup_account_name: string;
  topup_account_number: string;
  topup_bank_name: string;
  topup_reference?: string;
  wallet_account_number?: string;
  user_id: string;
};

export type TBooking = {
  name: string;
  image: string;
  driver_image?: string;
  username: string;
  booking_date: string;
  driver_id: string;
  booking_id: string;
  pickup_location: string;
  dropoff_location: string;
  booking_time: string;
  status: string;
  payment_method: string;
  cost: string;
  is_started: boolean;
  origin: string;
};

export type TVehicle = {
  vehicle_id: number;
  vehicle_type: string;
  vehicle_type_image: string;
};

type Location = {
  lat: number;
  long: number;
  name: string;
};

type Passenger = {
  passenger_email: string;
  passenger_id: string;
  passenger_image: string;
  passenger_name: string;
  passenger_phone_number: string;
};

type RideStatus = "Active" | "Completed" | "Cancelled" | "active" | "completed" | "cancelled" | "pending" | "accepted" | "in_progress" | "scheduled"; // API may return lowercase
type PaymentType = "Wallet" | "Cash"; // Add other payment options if applicable

export type TDriverActiveRide = {
  accepted_by_driver: boolean;
  arrival_distance: string;
  arrival_time: string;
  cost: string;
  destination: Location;
  driver_id: string;
  driver_user_id: string;
  drop_off_completed: boolean;
  is_ride_started: boolean;
  origin: Location;
  passenger: Passenger;
  payment_type: PaymentType;
  /** Backend sequential offer identifier for stale-accept protection */
  offer_id?: string;
  /** Seconds until this driver offer expires (incoming-offer UI only) */
  offer_expires_in?: number;
  ride_id: string;
  status: RideStatus;
  vehicle_id: number;
};

export type TDriverStats = {
  cash_payment: number;
  daily_task_completed: number;
  driver_account_name: string;
  driver_account_number: string;
  driver_bank_name: string;
  driver_referrals_earned: number;
  earned_today: number;
  total_earnings?: number;
  wallet?: {
    todayEarnings?: number;
    totalBalance?: number;
    availableBalance?: number;
    pendingBalance?: number;
    totalEarned?: number;
  };
  in_app_payment: number;
  time_online: string;
  total_balance: string;
  total_distance: number;
  total_trip: number;
  transfer: number;
};

type Driver = {
  driver_email: string;
  driver_id: string;
  driver_image: string;
  driver_name: string;
  driver_phone: string;
  driver_rating: number;
  driver_review_count: number;
  driver_user_id: string;
  vehicle_image: string;
};

export type TRide = {
  accepted_by_driver: boolean;
  arrival_distance: string;
  arrival_time: string;
  cost: string;
  /** Drivers notified for this request (from API). */
  drivers_notified?: number;
  /** Search radius in km used when matching drivers. */
  search_radius_km?: number;
  destination: Location;
  driver: Driver;
  driver_id: string;
  drop_off_completed: boolean;
  is_ride_started: boolean;
  origin: Location;
  payment_type: PaymentType;
  ride_id: string;
  status: RideStatus;
  user_id: string;
  vehicle_id: number;
};

export type TRemoteNotification = {
  title: string;
  body: string;
  data: {
    sub_type?: string;
    subType?: string;
    type?: "event" | "notification" | "ride_update" | "payment" | "system";
    screen?: string;
    rideId?: string;
    paymentId?: string;
    priority?: "critical" | "high" | "medium" | "low";
    [key: string]: string | undefined;
  };
};
