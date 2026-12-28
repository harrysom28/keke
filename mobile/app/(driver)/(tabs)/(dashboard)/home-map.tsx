import {
  AppDetailsState,
  setAppData,
  setRideUtils,
} from "@/store/AppSlice";
import {
  DRIVER_ACTIVE_RIDE,
  DRIVER_CONFIRM_PAYMENT,
  DRIVER_PASSENGER_LOCATION,
} from "@/constants";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  ActivityIndicator,
  Image,
  Platform,
  StatusBar,
  Text,
  TouchableOpacity,
  Vibration,
  View,
  useWindowDimensions,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import MapView, { Marker, Polyline, PROVIDER_GOOGLE } from "react-native-maps";
import { BOLT_MAP_STYLE } from "@/constants/mapStyle";
import UserLocationMarker from "@/components/map/UserLocationMarker";
import React, {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useDispatch, useSelector } from "react-redux";

import { AppContext } from "@/app/context";
import { AuthState } from "@/store/AuthSlice";
import { BottomSheetMethods } from "@devvie/bottom-sheet";
import EmergencyModal from "@/app/(app)/(tabs)/(home)/_modals/emergencyModal";
import { useDriverRoute } from "@/hooks/useRoute";
import NewRide, { TRIP_SHEET_MAX_RATIO } from "./_modals/newRide";
import { frameMap } from "@/utils/frameMap";
import RateRiderModal from "./_modals/rateRider";
import TripCompletedModal from "@/shared/modal/tripCompleted";
import { Portal } from "@gorhom/portal";
import { TDriverActiveRide } from "@/types";
import {
  getActiveRideId,
  getRideStatusLower,
  isActiveRidePayloadStale,
  isRestorableRideStatus,
  isTerminalRideStatus,
} from "@/utils/activeRidePayload";
import { getGreeting } from "@/lib/getGreeting";
import { router } from "expo-router";
import { getErrorMessage } from "@/utils/errorHandler";
import { safeShowMessage } from "@/utils/safeShowMessage";
import tw from "@/lib/tailwind";
import { useCurrentLocation } from "@/hooks/useCurrentLocation";
import { useIsFocused } from "@react-navigation/native";
import apiClient from "@/utils/apiClient";
import { isTemporaryFailure } from "@/utils/connectivity";
import { useOnResume } from "@/hooks/useConnectivity";
import { useThrottledLocationUpdate } from "@/hooks/useThrottledLocationUpdate";
import { useNearbyDemand } from "@/hooks/useNearbyDemand";
import usePusherChannel from "@/hooks/usePusherChannel";
import Svg, { Path } from "react-native-svg";
import {
  consumeInitialDriverRouteRedirect,
  markInitialDriverRouteHandled,
} from "@/utils/driverInitialRoute";
import { LocationPermissionBanner } from "@/components/LocationPermissionBanner";
import { requestLocationFromBanner } from "@/utils/locationPermission";
import { dispatchDriverOfferHint } from "@/utils/driverRideOffer";

const mapDelta = { latitudeDelta: 0.012, longitudeDelta: 0.012 };

/**
 * Statuses where the driver is actively handling a ride on the map
 * (accepted → in progress). Pending OFFERS ("requested"/"searching"/"scheduled")
 * are intentionally excluded: the layout-level DriverRideOfferHost is the single
 * source of truth for incoming offers, so home-map must NOT open its own sheet
 * for them (prevents double-open / flicker / race when an offer arrives on the map).
 */
const DRIVER_MAP_ACTIVE_RIDE_STATUSES = new Set([
  "accepted",
  "driver_en_route",
  "arrived",
  "started",
  "in-progress",
  "in_progress",
]);

interface ILocation {
  name: string;
  lat: string;
  long: string;
}

interface IPosition {
  origin?: ILocation;
  destination?: ILocation;
}

export default function HomeScreen() {
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const {
    unread_count,
    driverPendingRideOffer,
    driverRideOfferPusherPayload,
  } = useSelector(AppDetailsState);
  const { getCurrentUser, apiConfig, notificationEvent } =
    useContext(AppContext);
  const isFocused = useIsFocused();
  const emergencySheetRef = useRef<BottomSheetMethods>(null);
  const notificationEventMountGuardRef = useRef(false);
  const { user } = useSelector(AuthState);
  const dispatch = useDispatch();

  // Cold-start guard: if Expo Router restored this screen as the entry route
  // (e.g. dev reload, deep link with no notification context), bounce back to
  // the dashboard home. Intentional in-session pushes (button tap, ride-offer
  // notification handler) run after the initial route is already marked
  // handled, so they fall through and render normally.
  const [initialRedirecting, setInitialRedirecting] = useState(() => {
    if (driverPendingRideOffer || driverRideOfferPusherPayload) {
      markInitialDriverRouteHandled();
      return false;
    }
    return consumeInitialDriverRouteRedirect();
  });
  useEffect(() => {
    if (!initialRedirecting) return;
    router.replace("/(driver)/(tabs)/(dashboard)/home");
    setInitialRedirecting(false);
  }, [initialRedirecting]);
  // ref

  const newRideSheetRef = useRef<BottomSheetMethods>(null);
  const [ride, setRide] = useState<Partial<TDriverActiveRide>>({});
  const [tripSummary, setTripSummary] = useState<{
    rideId: string;
    cost: string;
    paymentType: string;
    passengerName: string;
  } | null>(null);
  const [confirmingPayment, setConfirmingPayment] = useState(false);
  const [showRateRider, setShowRateRider] = useState(false);
  const [nearby, setNearby] = useState<
    {
      location: {
        name: string;
        lat: number;
        long: number;
      };
    }[]
  >([]);

  const mapRef = useRef<MapView>(null);
  const {
    location,
    address,
    locationBlocked: mapLocationBlocked,
    loading: mapLocationLoading,
    getLocation: refreshMapLocation,
  } = useCurrentLocation({ isFocused, purpose: "driver" });
  const [mapReady, setMapReady] = useState(false);

  // Only use actual GPS location - don't show map until we have real coordinates
  // Guard: location can be undefined before the hook provides it or before GPS is ready
  const hasValidLocation = location != null &&
                          location.latitude !== 0 &&
                          location.longitude !== 0 &&
                          !isNaN(location.latitude) &&
                          !isNaN(location.longitude) &&
                          location.accuracy != null &&
                          location.accuracy < 200; // Only use if accuracy is reasonable (< 200m)

  const [sessionOnline, setSessionOnline] = useState(false);
  useEffect(() => {
    if (!isFocused) return;
    apiClient
      .get("driver/earnings")
      .then(({ data }) => {
        setSessionOnline(Boolean(data?.data?.is_online));
      })
      .catch(() => {});
  }, [isFocused]);

  const hasActiveRide = Object.keys(ride).length > 0;
  const demandText = useNearbyDemand(isFocused && sessionOnline && !hasActiveRide, sessionOnline);

  // Location heartbeats: useDriverSession in driver/_layout (background + 30s).
  const mapRegion = hasValidLocation && location
    ? {
        latitude: location.latitude,
        longitude: location.longitude,
        ...mapDelta,
      }
    : null; // Used only as initialRegion fallback

  /** The driver moved the map by hand: stop following until they tap the recentre button. */
  const [following, setFollowing] = useState(true);
  const [maps, setMaps] = useState({
    origin: { latitude: 0, longitude: 0 },
    destination: { latitude: 0, longitude: 0 },
  });

  const hasRoute =
    maps.origin.latitude !== 0 &&
    maps.origin.longitude !== 0 &&
    maps.destination.latitude !== 0 &&
    maps.destination.longitude !== 0 &&
    Object.keys(ride).length > 0 &&
    ride?.status !== "cancelled" &&
    ride?.status !== "completed";
  const centreOnDriver = useCallback(() => {
    if (!hasValidLocation || !location) return;
    mapRef.current?.animateToRegion(
      { latitude: location.latitude, longitude: location.longitude, ...mapDelta },
      500
    );
  }, [hasValidLocation, location?.latitude, location?.longitude]);
  // Follow the driver only while there is no trip: during one the route sets the view.
  useEffect(() => {
    if (following && !hasRoute) centreOnDriver();
  }, [following, hasRoute, centreOnDriver]);

  const driverCoord =
    hasValidLocation && location
      ? { latitude: location.latitude, longitude: location.longitude }
      : undefined;
  const rideStatusNorm = String(ride?.status ?? "")
    .toLowerCase()
    .replace(/-/g, "_");
  const tripStarted =
    !!ride?.is_ride_started ||
    rideStatusNorm === "in_progress" ||
    rideStatusNorm === "started";
  const routeWaypoint =
    tripStarted || rideStatusNorm === "completed"
      ? maps.destination
      : { latitude: maps.origin.latitude, longitude: maps.origin.longitude };
  const { routeCoords, loading: routeLoading, eta: routeEta, distance: routeDistance } =
    useDriverRoute(driverCoord, hasRoute ? routeWaypoint : undefined, {
      enabled: hasRoute,
    });
  const pendingOpenChatRideId = useSelector(
    (s: { App: { pendingOpenChatRideId?: string | null } }) =>
      s.App.pendingOpenChatRideId ?? null
  );
  const [chatOpenKick, setChatOpenKick] = useState(0);
  // Bumped by ride-channel events so the End Trip sheets in NewRide can react.
  const [tripCompletedKick, setTripCompletedKick] = useState(0);
  const [dropoffDeclinedKick, setDropoffDeclinedKick] = useState(0);
  /** What the map was last framed for, so it moves once per change and not on every GPS fix. */
  const routeFittedRef = useRef("");
  const [mapSize, setMapSize] = useState({ width: 0, height: 0 });
  const [tripSheetOpen, setTripSheetOpen] = useState(false);
  /** Trip id + status the map and sheet were last arranged for. */
  const shownTripKeyRef = useRef("");

  // The part of the map the header, trip banner and trip sheet leave uncovered.
  const coveredTop = insets.top + 126;
  const coveredBottom =
    hasRoute && tripSheetOpen && mapSize.height > 0
      ? Math.max(
          0,
          Math.min(
            windowHeight * TRIP_SHEET_MAX_RATIO - (windowHeight - mapSize.height),
            mapSize.height - coveredTop - 80
          )
        )
      : 0;
  // Show the driver together with the next stop; again when the stop or the free space changes.
  useEffect(() => {
    if (!mapReady || !hasRoute || !mapSize.height) return;
    const fitKey = `${ride?.ride_id}|${tripStarted}|${Math.round(coveredBottom)}|${!!driverCoord}`;
    if (routeFittedRef.current === fitKey) return;
    const framed = frameMap(
      mapRef.current,
      driverCoord ?? maps.origin,
      driverCoord ? routeWaypoint : maps.destination,
      { width: mapSize.width, height: mapSize.height - coveredTop - coveredBottom }
    );
    if (framed) routeFittedRef.current = fitKey;
  }, [mapReady, hasRoute, mapSize, ride?.ride_id, tripStarted, coveredTop, coveredBottom, driverCoord, routeWaypoint, maps]);

  useEffect(() => {
    if (!pendingOpenChatRideId || !ride?.ride_id) return;
    if (String(pendingOpenChatRideId) !== String(ride.ride_id)) return;
    setChatOpenKick((k) => k + 1);
    dispatch(setAppData({ pendingOpenChatRideId: null }));
  }, [pendingOpenChatRideId, ride?.ride_id, dispatch]);

  const [routeKey, setRouteKey] = useState(0);

  const animateToMapDirections = (item: Partial<TDriverActiveRide>) => {
    let origin = {
      latitude: parseFloat(item?.origin?.lat?.toString() as string),
      longitude: parseFloat(item?.origin?.long?.toString() as string),
    };

    setMaps({
      origin,
      destination: {
        latitude: parseFloat(item?.destination?.lat?.toString() as string),
        longitude: parseFloat(item?.destination?.long?.toString() as string),
      },
    });
  };

  useEffect(() => {
    if (isFocused) {
      onMapReady();
      getCurrentUser();
    }
  }, [isFocused]);

  const getActiveRide = () => {
    apiClient
      .get(DRIVER_ACTIVE_RIDE, apiConfig)
      .then(({ data }) => {
        console.log(data?.data, "ar");
        const rideDataRaw = data?.data?.ride || data?.data || {};
        const rideData =
          rideDataRaw &&
          typeof rideDataRaw === "object" &&
          !Array.isArray(rideDataRaw)
            ? rideDataRaw
            : {};

        const rideRecord = rideData as Record<string, unknown>;

        const clearDriverMapActiveRide = () => {
          shownTripKeyRef.current = "";
          setFollowing(true);
          newRideSheetRef.current?.close();
          setRide({});
          setMaps({
            origin: { latitude: 0, longitude: 0 },
            destination: { latitude: 0, longitude: 0 },
          });
          setRouteKey((prev) => prev + 1);
          routeFittedRef.current = "";
          if (hasValidLocation && mapRef.current) {
            setTimeout(() => {
              mapRef.current?.animateToRegion(
                {
                  latitude: location.latitude,
                  longitude: location.longitude,
                  ...mapDelta,
                },
                500
              );
              console.log(
                "Driver map centered on user location after clearing active ride"
              );
            }, 100);
          }
        };

        // Backend: driver active-ride should mirror the rider contract — no finished trip should be returned as active.

        if (Object.keys(rideData).length === 0) {
          clearDriverMapActiveRide();
          return;
        }

        const rideId = getActiveRideId(rideRecord);
        if (!rideId) {
          clearDriverMapActiveRide();
          return;
        }

        if (isActiveRidePayloadStale(rideRecord)) {
          clearDriverMapActiveRide();
          return;
        }

        const rideStatus = getRideStatusLower(rideRecord);
        if (
          rideStatus === "issue_flagged" ||
          isTerminalRideStatus(rideStatus) ||
          !isRestorableRideStatus(rideStatus)
        ) {
          if (rideStatus === "issue_flagged") {
            dispatch(setAppData({ driverTripEndedSeq: Date.now() }));
          }
          console.log("Driver: Ride terminal or not restorable, clearing map", {
            status: rideStatus,
          });
          clearDriverMapActiveRide();
          return;
        }

        const acceptedActiveRide =
          rideRecord.accepted_by_driver === true ||
          rideRecord.acceptedByDriver === true ||
          DRIVER_MAP_ACTIVE_RIDE_STATUSES.has(rideStatus);

        if (!acceptedActiveRide) {
          // This is a pending ride OFFER (not yet accepted by this driver).
          // Offers are owned exclusively by the layout-level DriverRideOfferHost,
          // so home-map must not open its own sheet here. Keep the map's sheet
          // closed and hand off to the single host (only nudge it when it isn't
          // already showing an offer, to avoid a redundant re-open/flicker).
          newRideSheetRef.current?.close();
          setRide({});
          if (!driverPendingRideOffer && rideId) {
            dispatchDriverOfferHint(dispatch, rideRecord);
          }
          return;
        }

        setRide(rideData as Partial<TDriverActiveRide>);
        // Refreshes are frequent. Move the map and raise the sheet only when the trip itself
        // changed, so a driver who minimised the sheet keeps their view of the road.
        const tripKey = `${rideId}|${rideStatus}`;
        if (shownTripKeyRef.current !== tripKey) {
          shownTripKeyRef.current = tripKey;
          routeFittedRef.current = "";
          animateToMapDirections(rideData as Partial<TDriverActiveRide>);
          newRideSheetRef.current?.open();
        }
        dispatch(setAppData({ driverPendingRideOffer: false }));
      })
      .catch((err) => {
        console.log(err?.response?.data);
        // Silently handle 404 errors (driver profile not found, etc.)
        if (err?.response?.status === 404) {
          console.log('Resource not found (404) - silently handling');
          return;
        }
        // The trip on screen stays; useOnResume asks again once there is a signal.
        if (isTemporaryFailure(err)) {
          return;
        }
        const errorMessage = getErrorMessage(err, 'An error occurred. Please try again.');
        safeShowMessage({
          type: "danger",
          message: errorMessage,
        });
      });
  };

  const isInAppPayment = ["wallet", "card", "stripe"].includes(
    String(tripSummary?.paymentType ?? "").toLowerCase(),
  );

  const confirmCashPayment = () => {
    if (!tripSummary?.rideId) {
      setTripSummary(null);
      return;
    }
    setConfirmingPayment(true);
    apiClient
      .post(DRIVER_CONFIRM_PAYMENT, { rideId: tripSummary.rideId }, apiConfig)
      .then(({ data }) => {
        safeShowMessage({ type: "success", message: data?.message ?? "Payment confirmed" });
        setTripSummary(null);
        getActiveRide();
      })
      .catch((err) => {
        safeShowMessage({
          type: "danger",
          message: getErrorMessage(err, "Could not confirm payment. Please try again."),
        });
      })
      .finally(() => setConfirmingPayment(false));
  };

  useEffect(() => {
    if (!isFocused) return;
    shownTripKeyRef.current = "";
    getActiveRide();
    getLocations();
  }, [isFocused]);

  useOnResume(() => {
    if (!isFocused) return;
    getActiveRide();
    getLocations();
  });

  const onMapReady = () => {
    console.log('✅ Driver map ready');
    setMapReady(true);
    if (!location) return;
    if (location.latitude !== 0 && location.longitude !== 0) {
      if (maps.origin.latitude === 0) {
        mapRef.current?.animateToRegion({
          latitude: location.latitude,
          longitude: location.longitude,
          ...mapDelta,
        });
      } else {
        animateToMapDirections(ride);
      }
      // Format address to a readable place name
      if (address) {
        dispatch(
          setRideUtils({
            user_location: {
              lat: location.latitude?.toString(),
              long: location.longitude?.toString(),
              name: address?.formattedAddress,
            },
          })
        );
      } else {
        console.log("Unknown location");
        setRideUtils({
          user_location: {},
        });
      }
    }
  };

  const getLocations = () => {
    apiClient
      .get(DRIVER_PASSENGER_LOCATION, apiConfig)
      .then(({ data }) => {
        console.log('Passenger locations response:', data?.data);
        // Backend might return different structures:
        // - { locations: [...] }
        // - { rides: [...] }
        // - Direct array [...]
        // - { pagination: {...}, rides: [...] }
        const locations = data?.data?.locations || data?.data?.rides || (Array.isArray(data?.data) ? data?.data : []);
        setNearby(Array.isArray(locations) ? locations : []);
      })
      .catch((err) => {
        console.log('Passenger locations error:', err?.response?.data);
        const status = err?.response?.status || err?.status;
        
        // Silently handle 401 errors - token refresh should happen automatically via API client
        if (status === 401) {
          console.log('Authentication error (401) - token refresh should handle this');
          setNearby([]);
          return;
        }
        
        // Silently handle 404 errors (driver profile not found, etc.)
        if (status === 404) {
          console.log('Resource not found (404) - silently handling');
          setNearby([]);
          return;
        }

        if (isTemporaryFailure(err)) {
          return;
        }
        
        const errorMessage = getErrorMessage(err);
        safeShowMessage({
          type: "danger",
          message: errorMessage,
        });
        setNearby([]); // Ensure nearby is always an array on error
      });
  };

  // TASK 4: Driver foreground alerts - show toast + vibration for critical notifications
  const DRIVER_ALERT_SUBTYPES = [
    "ride_requested",
    "ride_cancelled",
    "passenger_cancelled",
    "driver_cancelled",
    "chat_message",
  ];
  useEffect(() => {
    if (!notificationEventMountGuardRef.current) {
      notificationEventMountGuardRef.current = true;
      return;
    }
    if (!notificationEvent?.body) return;
    const subType = notificationEvent?.data?.subType ?? notificationEvent?.data?.sub_type ?? "";
    if (DRIVER_ALERT_SUBTYPES.includes(subType)) {
      safeShowMessage({ message: notificationEvent.body, type: "info" });
      Vibration.vibrate(300);
    }
    getActiveRide();
  }, [notificationEvent]);

  // On a trip the rider watches the driver move, so report every few seconds. Otherwise the
  // 30 s heartbeat in useDriverSession is enough.
  const reportLocation = useThrottledLocationUpdate();
  useEffect(() => {
    const lat = location?.latitude;
    const long = location?.longitude;
    if (!isFocused || !hasRoute || !hasValidLocation || !lat || !long) return;
    void reportLocation({ name: address?.formattedAddress ?? undefined, lat, long });
  }, [location?.latitude, location?.longitude, address?.formattedAddress, isFocused, hasRoute, hasValidLocation, reportLocation]);

  const activeDriverRideChannel = useMemo(() => {
    const id = ride?.ride_id;
    if (!id) return "";
    const st = String(ride?.status ?? "").toLowerCase();
    if (st === "completed" || st === "cancelled") return "";
    return `private.ride.${id}`;
  }, [ride?.ride_id, ride?.status]);

  usePusherChannel({
    channel: activeDriverRideChannel || "private.ride.__inactive__",
    visible: isFocused && !!activeDriverRideChannel,
    onEvent: (event) => {
      const name = (event as { eventName?: string }).eventName;
      if (name === "trip:completed") setTripCompletedKick((k) => k + 1);
      if (name === "dropoff_confirm_declined") setDropoffDeclinedKick((k) => k + 1);
      if (
        name &&
        ["trip:flagged", "trip:completed", "trip:force_completed", "ride.completed"].includes(
          name
        )
      ) {
        dispatch(setAppData({ driverTripEndedSeq: Date.now() }));
      }
      getActiveRide();
    },
  });

  if (initialRedirecting) {
    return (
      <View style={tw`flex-1 bg-white items-center justify-center`}>
        <ActivityIndicator size="large" color={tw.color("base-green")} />
      </View>
    );
  }

  return (
    <>
      <Portal>
        <EmergencyModal bottomSheetRef={emergencySheetRef} />
      </Portal>
      <Portal>
        <NewRide
          data={ride}
          bottomSheetRef={newRideSheetRef}
          getActiveRide={getActiveRide}
          routeEta={routeEta}
          routeDistance={routeDistance}
          driverLocation={hasValidLocation ? location : null}
          tripCompletedSignal={tripCompletedKick}
          dropoffDeclinedSignal={dropoffDeclinedKick}
          chatOpenSignal={chatOpenKick}
          onSheetOpenChange={setTripSheetOpen}
          onOfferResolved={() =>
            dispatch(setAppData({ driverPendingRideOffer: false }))
          }
          onTripCompleted={(snapshot) => {
            dispatch(setAppData({ driverTripEndedSeq: Date.now() }));
            setTripSummary(snapshot);
          }}
        />
      </Portal>
      <Portal>
        <TripCompletedModal
          visible={!!tripSummary}
          view="driver"
          cost={tripSummary?.cost ?? ""}
          paymentType={tripSummary?.paymentType}
          confirmLoading={confirmingPayment}
          onClose={() => setTripSummary(null)}
          action={isInAppPayment ? () => setTripSummary(null) : confirmCashPayment}
          onReview={() => setShowRateRider(true)}
        />
      </Portal>
      <Portal>
        <RateRiderModal
          visible={showRateRider}
          rideId={tripSummary?.rideId ?? ""}
          passengerName={tripSummary?.passengerName}
          onClose={() => setShowRateRider(false)}
        />
      </Portal>
      <View style={{ flex: 1 }}>
        <StatusBar barStyle="dark-content" backgroundColor={"transparent"} />
        <View style={tw`w-full h-full`} renderToHardwareTextureAndroid>
          <MapView
            ref={mapRef}
            provider={PROVIDER_GOOGLE}
            initialRegion={mapRegion || undefined}
            style={tw`w-full h-full`}
            mapType="standard"
            onMapReady={onMapReady}
            onLayout={({ nativeEvent: { layout } }) =>
              setMapSize({ width: Math.round(layout.width), height: Math.round(layout.height) })
            }
            // Android crashes when the padding changes after layout but before Google's map exists.
            mapPadding={
              mapReady
                ? { top: hasRoute ? coveredTop : 0, right: 0, bottom: coveredBottom, left: 0 }
                : undefined
            }
            onPanDrag={() => {
              if (following) setFollowing(false);
            }}
            showsUserLocation={false}
            showsMyLocationButton={false}
            showsCompass={false}
            showsScale={false}
            showsBuildings={true}
            showsTraffic={false}
            showsIndoors={false}
            showsPointsOfInterests={true}
            toolbarEnabled={false}
            pitchEnabled={false}
            rotateEnabled={false}
            scrollEnabled={true}
            zoomEnabled={true}
            minZoomLevel={10}
            maxZoomLevel={20}
            {...Platform.select({
              android: {
                ...(mapReady && { customMapStyle: BOLT_MAP_STYLE }),
                zoomControlEnabled: false,
                cacheEnabled: true,
              },
              ios: {
                customMapStyle: BOLT_MAP_STYLE,
              },
            })}
          >
          {Array.isArray(nearby) && nearby.length > 0 && nearby.map((item, idx) => {
            // Handle different location formats from backend
            const loc = item?.location as
              | { lat?: number; long?: number; latitude?: number; longitude?: number }
              | undefined;
            const lat = loc?.lat ?? loc?.latitude;
            const long = loc?.long ?? loc?.longitude;
            
            // Skip if coordinates are invalid
            if (!lat || !long) {
              return null;
            }
            
            return (
              <Marker
                key={`${lat}-${long}-${idx}`}
                coordinate={{
                  latitude: typeof lat === "string" ? parseFloat(lat) : lat,
                  longitude: typeof long === "string" ? parseFloat(long) : long,
                }}
                anchor={{ x: 0.5, y: 0.5 }}
                tracksViewChanges={false}
              >
                <View
                  style={{
                    width: 14,
                    height: 14,
                    borderRadius: 7,
                    backgroundColor: tw.color("base-green") || "#3C8F7C",
                    borderWidth: 2,
                    borderColor: "#FFFFFF",
                  }}
                />
              </Marker>
            );
          })}
          
          {/* Show driver's current location - simple blue dot (Bolt-style) */}
          {hasValidLocation && (
            <Marker
              coordinate={{
                latitude: location.latitude,
                longitude: location.longitude,
              }}
              anchor={{ x: 0.5, y: 0.5 }}
              tracksViewChanges={false}
              zIndex={1000}
            >
              <UserLocationMarker
                coordinate={{
                  latitude: location.latitude,
                  longitude: location.longitude,
                }}
              />
            </Marker>
          )}
          
          {/* Pickup and destination markers when on a ride */}
          {hasRoute && !tripStarted && maps.origin.latitude !== 0 && (
            <Marker
              coordinate={maps.origin}
              pinColor="#3C8F7C"
              tracksViewChanges={false}
              zIndex={10}
            />
          )}
          {hasRoute && maps.destination.latitude !== 0 && (
            <Marker
              coordinate={maps.destination}
              pinColor="#e74c3c"
              tracksViewChanges={false}
              zIndex={10}
            />
          )}
          {/* Uber-style route polyline (driver → destination), reroutes on deviation >80m */}
          {hasRoute && routeCoords.length > 0 && (
            <>
              <Polyline
                coordinates={routeCoords}
                strokeWidth={7}
                strokeColor="rgba(0,0,0,0.25)"
                lineCap="round"
                lineJoin="round"
                zIndex={1}
              />
              <Polyline
                coordinates={routeCoords}
                strokeWidth={5}
                strokeColor={tw.color("base-green") || "#3C8F7C"}
                lineCap="round"
                lineJoin="round"
                zIndex={2}
              />
            </>
          )}
          </MapView>
        </View>
        {hasValidLocation && !following ? (
          <TouchableOpacity
            onPress={() => {
              setFollowing(true);
              centreOnDriver();
            }}
            accessibilityRole="button"
            accessibilityLabel="Centre map on my location"
            activeOpacity={0.7}
            style={{
              position: "absolute",
              right: 16,
              bottom: 24,
              width: 48,
              height: 48,
              borderRadius: 24,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: "#FFFFFF",
              shadowColor: "#000",
              shadowOffset: { width: 0, height: 2 },
              shadowOpacity: 0.15,
              shadowRadius: 8,
              elevation: 8,
            }}
          >
            <MaterialCommunityIcons name="crosshairs-gps" size={22} color="#424242" />
          </TouchableOpacity>
        ) : null}
        {routeLoading && hasRoute && (
          <View
            style={{
              position: "absolute",
              top: "50%",
              left: "50%",
              marginLeft: -20,
              marginTop: -20,
              backgroundColor: "rgba(255,255,255,0.9)",
              padding: 12,
              borderRadius: 8,
              pointerEvents: "none",
            }}
          >
            <ActivityIndicator size="small" color={tw.color("base-green") || "#3C8F7C"} />
          </View>
        )}

        <View
          style={tw.style(`absolute top-0 right-0 left-0`, {
            marginTop: insets.top,
          })}
        >
          {mapLocationBlocked ? (
            <LocationPermissionBanner
              purpose="driver"
              loading={mapLocationLoading}
              onEnable={async () => {
                const ok = await requestLocationFromBanner("driver");
                if (ok) {
                  await refreshMapLocation({
                    showRationale: false,
                    requestPermission: true,
                  });
                }
              }}
            />
          ) : null}
          <View
            style={tw.style(
              `flex-row items-center justify-between px-4 h-[52px] bg-black`
            )}
          >
            <Text
              style={tw.style(`text-[18px] text-white`, {
                fontFamily: "RobotoBold",
              })}
            >
              {getGreeting()}{" "}
              {user && user?.profile?.name
                ? user?.profile?.name.split(" ")[0]
                : ""}
            </Text>
            <View style={tw.style(`flex-row items-center gap-x-5`)}>
              <TouchableOpacity
                onPress={() => emergencySheetRef?.current?.open()}
              >
                <Svg width="24" height="24" viewBox="0 0 24 24" fill="none">
                  <Path
                    d="M13 1H11V3H9V5H7V7H5V9H3V11H1V13H3V15H5V17H7V19H9V21H11V23H13V21H15V19H17V17H19V15H21V13H23V11H21V9H19V7H17V5H15V3H13V1ZM13 3V5H15V7H17V9H19V11H21V13H19V15H17V17H15V19H13V21H11V19H9V17H7V15H5V13H3V11H5V9H7V7H9V5H11V3H13ZM13 7H11V13H13V7ZM13 15H11V17H13V15Z"
                    fill="white"
                  />
                </Svg>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={() => router.push("/(driver)/notifications")}
              >
                <View style={{ position: "relative" }}>
                  <MaterialCommunityIcons
                    name="bell-badge-outline"
                    size={24}
                    color="white"
                  />
                  {unread_count > 0 ? (
                    <View
                      style={{
                        position: "absolute",
                        top: -4,
                        right: -6,
                        minWidth: 18,
                        height: 18,
                        borderRadius: 9,
                        backgroundColor: "#FF3B30",
                        alignItems: "center",
                        justifyContent: "center",
                        paddingHorizontal: 4,
                      }}
                    >
                      <Text
                        style={{
                          color: "#FFFFFF",
                          fontSize: 11,
                          fontWeight: "700",
                        }}
                      >
                        {unread_count > 9 ? "9+" : unread_count}
                      </Text>
                    </View>
                  ) : null}
                </View>
              </TouchableOpacity>
            </View>
          </View>

          <TouchableOpacity
            disabled={Object.keys(ride).length === 0}
            onPress={() => {
              newRideSheetRef?.current?.open();
            }}
            style={tw.style(
              `flex-row gap-x-4 justify-center items-center mx-6 my-4 px-5 py-3 bg-white border border-base-green rounded-[20px]`
            )}
          >
            <Image
              resizeMode="contain"
              source={require("@images/demand-svg.png")}
              style={tw`w-[28px] h-[28px]`}
            />
            <Text
              style={tw.style(`text-base text-black shrink`, {
                fontFamily: "RobotoBold",
              })}
            >
              {hasActiveRide ? "Active ride" : demandText}
            </Text>
          </TouchableOpacity>
        </View>
      </View>
    </>
  );
}
