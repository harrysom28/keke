import {
  AppDetailsState,
  changeRideStatus,
  setAppData,
  setRideData,
  setRideUtils,
} from "@/store/AppSlice";
import {
  BackHandler,
  Keyboard,
  StatusBar,
  useWindowDimensions,
  StyleSheet,
  View,
} from "react-native";
import BottomSheet, { BottomSheetMethods } from "@devvie/bottom-sheet";
import { AntDesign } from "@expo/vector-icons";
import React, { useCallback, useContext, useEffect, useState, useMemo, useRef } from "react";
import { useDispatch, useSelector } from "react-redux";

import { AppContext } from "@/app/context";
import { ConfirmPaymentView } from "@/components/find-ride/confirmPayment";
import { DriverInfoView } from "@/components/find-ride/driverInfo";
import { DriverView } from "@/components/find-ride/driver";
import { LocationView } from "@/components/find-ride/location";
import { SearchView } from "@/components/find-ride/search";
import { SelectVehicleView } from "@/components/find-ride/selectVehicle";
import { SelectedView } from "@/components/find-ride/selected";
import { TVehicle } from "@/types";
import { TouchableOpacity } from "react-native-gesture-handler";
import { WalletPay } from "@/components/find-ride/walletPay";
import axios from "axios";
import { showMessage } from "react-native-flash-message";
import tw from "@/lib/tailwind";
import { useFocusEffect } from "expo-router";
import { getErrorMessage, showErrorMessage } from "@/utils/errorHandler";
import { requestManager } from "@/utils/requestManager";
import apiClient from "@/utils/apiClient";
import { mapUiPaymentToApi } from "@/utils/paymentMethods";
import {
  cancelUnpaidCardRide,
  collectRideCardPayment,
} from "@/utils/openRideCardPayment";
import { useKeyboardSheetLayout } from "@/hooks/useKeyboardInset";
import { useCombinedSafeInsets } from "@/hooks/useCombinedSafeInsets";
import { useSheetHeight } from "@/hooks/useSheetHeight";

/**
 * Handle (~25) + back/close row (~36) + sheet padding and gap (~24), all outside the measured
 * step. Under-counting this pushes the step's button into the system navigation area.
 */
const SHEET_CHROME_PX = 84;

interface Props {
  bottomSheetRef: React.RefObject<BottomSheetMethods>;
  getActiveRide: () => void;
  /** Called immediately after a ride is confirmed so the parent can activate its
   *  grace-period guard and hydrate from the API payload (same shape as active-ride). */
  onRideBooked?: (confirmedRide?: Record<string, unknown> | null) => void;
  onSheetClose?: () => void;
  /** Location step is 1. Home uses this to frame pickup and dropoff on the map. */
  onStepChange?: (step: number) => void;
  /** Reports how much of the screen the open sheet covers (0 when closed), so the map can frame above it. */
  onHeightChange?: (height: number) => void;
  /** True while the find-ride bottom sheet is open — gates GPS + keyboard focus. */
  sheetOpen?: boolean;
  initialDropoff?: {
    name: string;
    lat: number | null;
    lng: number | null;
  } | null;
}

const FindRideSheet = ({ bottomSheetRef, getActiveRide, onRideBooked, onSheetClose, onStepChange, sheetOpen = false, onHeightChange, initialDropoff }: Props) => {
  const { apiConfig } = useContext(AppContext);
  const { ride } = useSelector(AppDetailsState);
  const dispatch = useDispatch();
  // Reactive: a one-shot Dimensions read goes stale across rotation, multi-window
  // and OEM insets, leaving the cap computed against the wrong screen.
  const { height: screenHeight } = useWindowDimensions();
  const insets = useCombinedSafeInsets();
  const [height, setHeight] = useState<number>(Math.round(screenHeight * 0.6));
  const [measuredContent, setMeasuredContent] = useState<number | null>(null);
  const [locationSearchActive, setLocationSearchActive] = useState(false);
  const locationSearchActiveRef = useRef(false);
  const keyboardPadRef = useRef(0);
  locationSearchActiveRef.current = locationSearchActive;
  const [step, setStep] = useState<number>(1);
  const stepRef = useRef(step);
  stepRef.current = step;
  // Step 2 stays within 75% of the visible area (map stays above) and shrinks
  // to the measured vehicle list when that is shorter than the cap.
  const vehicleSheetCap = useSheetHeight({ cap: 0.75 });
  const vehicleSheet = useSheetHeight({
    // Share step 2's measured-content wiring with step 3 so the sheet
    // shrinks to fit the actual driver list instead of sitting at the full
    // 75% cap and leaving a large empty gap below a short list.
    measuredContent: step === 2 || step === 3 ? measuredContent : null,
    cap: 0.75,
  });
  const contentMaxHeight = Math.max(240, vehicleSheetCap.height - SHEET_CHROME_PX);
  const contentHeightRef = useRef(0);
  // True content height of the location step, kept even after we cap the sheet
  // so a second (smaller) layout from the scroll viewport cannot shrink it again.
  const locationNaturalRef = useRef(0);
  const locationOverflowRef = useRef(false);
  const [locationOverflows, setLocationOverflows] = useState(false);
  const criteriaSignatureRef = useRef("");
  const rideData = ride?.data as any;
  const pickupLat = rideData?.origin?.lat ?? rideData?.origin?.latitude ?? null;
  const pickupLng = rideData?.origin?.long ?? rideData?.origin?.lng ?? rideData?.origin?.longitude ?? null;
  const dropoffLat = rideData?.destination?.lat ?? rideData?.destination?.latitude ?? null;
  const dropoffLng = rideData?.destination?.long ?? rideData?.destination?.lng ?? rideData?.destination?.longitude ?? null;
  const vehicleTypeId = rideData?.vehicle_type_id ?? null;

  const handleContentLayout = useCallback((event: any) => {
    if (locationSearchActiveRef.current || keyboardPadRef.current > 0) return;
    const measured = event?.nativeEvent?.layout?.height;
    if (!measured || measured <= 50) return;

    if (stepRef.current === 2 || stepRef.current === 3) {
      const next = Math.round(measured + SHEET_CHROME_PX);
      setMeasuredContent((prev) =>
        prev != null && Math.abs(prev - next) <= 8 ? prev : next
      );
      return;
    }

    if (stepRef.current === 1) {
      // Ignore the shorter layout we get after pinning the body to scroll.
      if (
        locationOverflowRef.current &&
        measured < locationNaturalRef.current - 24
      ) {
        return;
      }
      locationNaturalRef.current = measured;
      // Handle (~40) + sheet gap/padding (~20) + close row (~36) sit outside
      // this measured view. The footer already pads for the nav bar, so do
      // not subtract that inset again — that was clipping Continue.
      const chrome = 104;
      const cap = Math.round(screenHeight * 0.92);
      const raw = Math.round(measured + chrome);
      const overflows = raw > cap + 8;
      locationOverflowRef.current = overflows;
      setLocationOverflows(overflows);
      const capped = Math.max(240, Math.min(raw, cap));
      if (Math.abs(capped - contentHeightRef.current) > 8) {
        contentHeightRef.current = capped;
        setHeight(capped);
      }
      return;
    }

    const next = Math.round(measured + 48);
    const capped = Math.max(200, Math.min(next, Math.round(screenHeight * 0.92)));
    if (Math.abs(capped - contentHeightRef.current) > 8) {
      contentHeightRef.current = capped;
      setHeight(capped);
    }
  }, [screenHeight]);

  const clearDropoffDraft = useCallback(() => {
    dispatch(
      setRideData({
        destination: { name: "", lat: "", long: "" },
        driver_id: "",
      } as any)
    );
    dispatch(setRideUtils({ drivers: [] }));
  }, [dispatch]);

  const handleSheetClosed = useCallback(() => {
    Keyboard.dismiss();
    contentHeightRef.current = 0;
    locationNaturalRef.current = 0;
    locationOverflowRef.current = false;
    setLocationOverflows(false);
    setMeasuredContent(null);
    setHeight(Math.round(screenHeight * 0.6));
    setStep(1);
    setLocationSearchActive(false);
    dispatch(setAppData({ isBooking: false }));
    clearDropoffDraft();
    onSheetClose?.();
  }, [clearDropoffDraft, dispatch, onSheetClose, screenHeight]);

  const handleBack = useCallback(() => {
    console.log('🔙 handleBack called, current step:', step);
    
    if (step > 1) {
      // For decimal steps (like 4.1), go back to the integer step (4)
      if (!Number.isInteger(step)) {
        const integerStep = Math.floor(step);
        console.log('🔙 Going back from decimal step', step, 'to integer step', integerStep);
        setStep(integerStep);
      } else {
        // For integer steps, go back by 1
        const newStep = step - 1;
        console.log('🔙 Going back from step', step, 'to step', newStep);
        setStep(newStep);
      }
    } else {
      // On first step, close the modal — clear dropoff immediately so map/route update without waiting for sheet animation
      console.log('🔙 Closing modal from step 1');
      setStep(1);
      clearDropoffDraft();
      bottomSheetRef?.current?.close();
    }
  }, [step, bottomSheetRef, clearDropoffDraft]);

  useEffect(() => {
    onStepChange?.(step);
  }, [onStepChange, step]);

  useEffect(() => {
    contentHeightRef.current = 0;
    locationNaturalRef.current = 0;
    locationOverflowRef.current = false;
    setLocationOverflows(false);
    setMeasuredContent(null);
    if (step !== 2) {
      setHeight(Math.round(screenHeight * 0.6));
    }
    setLocationSearchActive(false);
  }, [step, ride.status, screenHeight]);

  useEffect(() => {
    const signature = [
      pickupLat ?? "",
      pickupLng ?? "",
      dropoffLat ?? "",
      dropoffLng ?? "",
      vehicleTypeId ?? "",
    ].join(":");

    if (signature === criteriaSignatureRef.current) {
      return;
    }

    criteriaSignatureRef.current = signature;
    dispatch(setRideUtils({ drivers: [] }));
    dispatch(setRideData({ driver_id: "" } as any));
  }, [dispatch, dropoffLat, dropoffLng, pickupLat, pickupLng, vehicleTypeId]);

  useFocusEffect(
    useCallback(() => {
      // Closed: let Android's back button do its normal job.
      if (!sheetOpen) return;
      const backAction = () => {
        handleBack();
        return true;
      };

      const backHandler = BackHandler.addEventListener(
        "hardwareBackPress",
        backAction
      );

      return () => {
        backHandler.remove();
      };
    }, [handleBack, sheetOpen])
  );

  const createRide = async (
    loading: React.Dispatch<React.SetStateAction<boolean>>,
    payment_type = "",
    /** Pass explicitly when booking from driver picker — Redux may not have flushed yet. */
    preferredDriverId?: string
  ) => {
    loading(true);
    
    try {
      // Transform frontend data structure to match backend validation
      const finalPaymentType =
        payment_type.length > 0 ? payment_type : (rideData?.payment_type || "Cash");

      const paymentMethod = mapUiPaymentToApi(finalPaymentType);
      
      // Log ride data for debugging
      console.log('🔍 Ride data before validation:', {
        hasOrigin: !!rideData?.origin,
        hasDestination: !!rideData?.destination,
        origin: rideData?.origin,
        destination: rideData?.destination,
        fullRideData: rideData,
      });

      // Transform data to backend format
      const pickupName = rideData?.origin?.name || '';
      const pickupAddress = rideData?.origin?.formatted_address || rideData?.origin?.address || rideData?.origin?.name || '';
      
      const dropoffName = rideData?.destination?.name || '';
      const dropoffAddress = rideData?.destination?.formatted_address || rideData?.destination?.address || rideData?.destination?.name || '';
      
      // Validate coordinates - must be valid GPS coordinates (not 0,0 or default values)
      const pickupLat = parseFloat(String(rideData?.origin?.lat || rideData?.origin?.latitude || '0'));
      const pickupLng = parseFloat(String(rideData?.origin?.long || rideData?.origin?.longitude || '0'));
      const dropoffLat = parseFloat(String(rideData?.destination?.lat || rideData?.destination?.latitude || '0'));
      const dropoffLng = parseFloat(String(rideData?.destination?.long || rideData?.destination?.longitude || '0'));

      console.log('📍 Parsed coordinates:', {
        pickup: { lat: pickupLat, lng: pickupLng },
        dropoff: { lat: dropoffLat, lng: dropoffLng },
      });

      // Validate coordinates are valid GPS coordinates
      if (pickupLat === 0 || pickupLng === 0 || isNaN(pickupLat) || isNaN(pickupLng)) {
        console.error('❌ Invalid pickup coordinates:', { pickupLat, pickupLng, origin: rideData?.origin });
        showMessage({
          type: "warning",
          message: "Please select a valid pickup location first.",
        });
        throw new Error('Invalid pickup location coordinates. Please select a valid pickup location.');
      }
      
      if (!rideData?.destination) {
        console.error('❌ Missing destination in ride data');
        showMessage({
          type: "warning",
          message: "Please select a destination location first.",
        });
        throw new Error('Destination location is required. Please go back and select a destination.');
      }
      
      if (dropoffLat === 0 || dropoffLng === 0 || isNaN(dropoffLat) || isNaN(dropoffLng)) {
        console.error('❌ Invalid dropoff coordinates:', { dropoffLat, dropoffLng, destination: rideData?.destination });
        showMessage({
          type: "warning",
          message: "Please select a valid destination location first.",
        });
        throw new Error('Invalid dropoff location coordinates. Please select a valid destination.');
      }
      if (Math.abs(pickupLat) > 90 || Math.abs(pickupLng) > 180) {
        throw new Error('Pickup coordinates are out of valid range.');
      }
      if (Math.abs(dropoffLat) > 90 || Math.abs(dropoffLng) > 180) {
        throw new Error('Dropoff coordinates are out of valid range.');
      }

      console.log('📍 Creating ride with exact GPS coordinates:', {
        pickup: { lat: pickupLat, lng: pickupLng, address: pickupAddress },
        dropoff: { lat: dropoffLat, lng: dropoffLng, address: dropoffAddress },
      });

      const driverIdForRequest =
        (typeof preferredDriverId === 'string' && preferredDriverId.trim()) ||
        (typeof rideData?.driver_id === 'string' && String(rideData.driver_id).trim()) ||
        '';

      const requestData: any = {
        pickupLocation: {
          lat: pickupLat,
          lng: pickupLng,
          name: pickupName,
          address: pickupAddress,
        },
        dropoffLocation: {
          lat: dropoffLat,
          lng: dropoffLng,
          name: dropoffName,
          address: dropoffAddress,
        },
        vehicleTypeId: rideData?.vehicle_type_id || '',
        paymentMethod: paymentMethod,
        promoCode: rideData?.promo_code || null,
        ...(driverIdForRequest ? { driverId: driverIdForRequest } : {}),
      };

      // Add scheduledAt if provided
      if (rideData?.scheduledAt || rideData?.scheduled_at) {
        const scheduledTime = rideData?.scheduledAt || rideData?.scheduled_at;
        requestData.scheduledAt = scheduledTime;
        console.log('📅 Scheduling ride for:', scheduledTime);
      }

      console.log('📤 Creating ride:', requestData);

      console.log(
        'Submitting ride request with driverId:',
        driverIdForRequest || 'none - will broadcast to nearby drivers'
      );

      // Use apiClient instead of axios for automatic token refresh
      // Use 'booking/confirm-ride' which is the correct endpoint (alias for request-ride)
      const response = await apiClient.post('booking/confirm-ride', requestData);
      
      console.log('✅ Ride created successfully:', response.data?.data);

      const confirmedRide = response.data?.data?.ride ?? null;
      const paymentRequired = Boolean(response.data?.data?.payment_required);
      const rideIdForPay = String(
        confirmedRide?.ride_id || confirmedRide?._id || confirmedRide?.id || ""
      ).trim();
      const isScheduledRide = Boolean(
        confirmedRide?.is_scheduled ||
          confirmedRide?.scheduled_at ||
          requestData.scheduledAt
      );

      // Card: charge via Paystack before entering waiting / matching UI.
      // Wallet and cash skip this block entirely.
      if (paymentRequired && rideIdForPay) {
        const paid = await collectRideCardPayment(rideIdForPay, showMessage);
        if (!paid) {
          await cancelUnpaidCardRide(rideIdForPay, isScheduledRide);
          showMessage({
            type: "warning",
            message: "Card payment was not completed. Ride was cancelled.",
            duration: 4500,
          });
          return;
        }
      }

      // Grace period + immediate hydration from confirm response (GET active-ride can lag).
      onRideBooked?.(confirmedRide);

      bottomSheetRef?.current?.close();

      // Clear booking draft only — do NOT set isBooking:false here: that triggers Home's
      // effect that wipes the map before temp/waiting exist. Active ride keeps isBooking true.
      dispatch(
        setRideData({
          origin: { name: "", lat: "", long: "" },
          destination: { name: "", lat: "", long: "" },
          driver_id: "",
          vehicle_type_id: "",
          payment_type: "",
          promo_code: "",
        } as any)
      );
      dispatch(setRideUtils({ drivers: [] }));

      getActiveRide();
      
      showMessage({ 
        type: "success", 
        message: paymentRequired
          ? "Payment confirmed. Finding a driver…"
          : "Ride created successfully" 
      });
      
      // Reset step
      setStep(1);
      
    } catch (err: any) {
      // Handle 409 - Active ride already exists
      if (err?.response?.status === 409 || err?.status === 409) {
        console.log('🔄 Active ride exists, fetching it...');
        getActiveRide();
        showMessage({
          type: "info",
          message: "You already have an active ride. Opening it now…",
        });
        
        // Close modal
        bottomSheetRef?.current?.close();
        // Important: don't clear ride state; we want to resume the existing trip.
        dispatch(setAppData({ isBooking: false }));
        setStep(1);
        return;
      }

      const respBody = err?.response?.data;
      if (respBody?.code === 'INSUFFICIENT_BALANCE') {
        showMessage({
          type: 'warning',
          message:
            'Insufficient wallet balance. Switch to Cash in payment options or top up your wallet.',
          duration: 5500,
        });
        return;
      }

      console.error('❌ Create ride error:', err?.response?.data || err?.message);

      // Handle validation errors
      const validationErrors = err?.response?.data?.error?.errors || 
                              err?.response?.data?.errors;
      
      if (validationErrors) {
        let errorMessages: string[] = [];
        
        if (Array.isArray(validationErrors)) {
          errorMessages = validationErrors.map((e: any) => 
            typeof e === 'string' ? e : (e?.msg || e?.message || 'Validation error')
          );
        } else if (typeof validationErrors === 'object') {
          Object.entries(validationErrors).forEach(([field, errors]: [string, any]) => {
            if (Array.isArray(errors)) {
              errors.forEach((errMsg: any) => {
                const msg = typeof errMsg === 'string' ? errMsg : (errMsg?.msg || errMsg?.message || 'Validation error');
                errorMessages.push(`${field}: ${msg}`);
              });
            } else if (typeof errors === 'string') {
              errorMessages.push(`${field}: ${errors}`);
            }
          });
        }
        
        const errorMessage = errorMessages.length > 0 
          ? errorMessages.join(', ') 
          : 'Validation failed. Please check your input.';
        
        showMessage({
          type: "danger",
          message: errorMessage,
        });
        return;
      }
      
      // Handle other errors using centralized error handler
      showErrorMessage(err, {
        fallback: 'Failed to create ride. Please try again.',
        type: 'danger',
        duration: 5000,
      });
      
    } finally {
      loading(false);
    }
  };

  const locationBodyHeight =
    step === 1 && locationOverflows
      ? Math.max(180, Math.round(height - 104))
      : undefined;

  const RenderView = useCallback(() => {
    switch (step) {
      case 1:
        // Location selection
        return (
          <LocationView
            action={() => setStep(2)}
            back={() => handleBack()}
            initialDropoff={initialDropoff}
            locationSheetActive={sheetOpen}
            onSearchFocusChange={setLocationSearchActive}
            bodyHeight={locationBodyHeight}
          />
        );
        
      case 2:
        // Vehicle selection with payment and promo
        return (
          <SelectVehicleView
            maxContentHeight={contentMaxHeight}
            footerReserve={vehicleSheet.footerReserve}
            action={(vehicle: TVehicle, paymentMethod: string, promoCode?: string) => {
              // Extract pricing data
              const vehicleWithPricing = vehicle as any;
              // What the rider will pay: fare after any promo, plus the service charge.
              const cost = vehicleWithPricing?.amount_due || vehicleWithPricing?.cost;
              const distance = vehicleWithPricing?.distance;
              const duration = vehicleWithPricing?.duration;
              
              console.log('🚗 Vehicle selected:', {
                id: vehicle?.vehicle_id,
                type: vehicle?.vehicle_type,
                cost,
                payment: paymentMethod,
                promo: promoCode,
              });
              
              // Store vehicle and pricing data
              dispatch(setRideUtils({ 
                vehicle,
                distanceTime: {
                  cost: cost?.toString() || cost || '0',
                  distance: typeof distance === 'object' ? distance : (distance || { text: '0 km', value: 0, unit: 'km' }),
                  duration: typeof duration === 'object' ? duration : (duration || { text: '0 min', value: 0, unit: 'minutes' }),
                }
              }));
              
              dispatch(
                setRideData({
                  vehicle_type_id: vehicle?.vehicle_id?.toString(),
                  payment_type: paymentMethod,
                  promo_code: promoCode || "",
                  // Note: cost is stored in distanceTime, not directly in ride data
                } as any)
              );
              
              dispatch(changeRideStatus(true));
              
              // Move to driver selection
              setStep(3);
            }}
            back={() => handleBack()}
          />
        );
        
      case 3:
        // Driver selection and search — controlled-child pattern (mirrors step 2):
        // parent owns the sheet height, child fills maxContentHeight with a
        // scrollable list + inset-aware sticky Request footer. No more
        // onHeightChange round-trips, no step-specific insets.bottom subtraction.
        return (
          <DriverView
            action={() => {
              // Optional: view driver details
            }}
            request={(driverId: string, loading: React.Dispatch<React.SetStateAction<boolean>>) => {
              console.log('🚗 Requesting ride with driver:', driverId);
              dispatch(setRideData({ driver_id: driverId }));
              createRide(loading, rideData?.payment_type || "Cash", driverId);
            }}
            onChangeLocation={() => setStep(1)}
            maxContentHeight={contentMaxHeight}
            footerReserve={vehicleSheet.footerReserve}
          />
        );
        
      default:
        return null;
    }
  }, [step, handleBack, dispatch, bottomSheetRef, ride, sheetOpen, initialDropoff, contentMaxHeight, vehicleSheet.footerReserve, locationBodyHeight]);

  // Ensure height is always a valid number (pixels)
  const getValidHeight = (): number => {
    let heightValue: number;
    
    // Height should now always be a number, but handle edge cases
    if (typeof height === 'number') {
      heightValue = height;
    } else {
      // Fallback if somehow it's not a number
      heightValue = 600;
    }
    
    // Validate the final value
    if (isNaN(heightValue) || !isFinite(heightValue) || heightValue <= 0) {
      heightValue = 600;
    }
    
    // Ensure it's a reasonable value (between 200px and screen height)
    heightValue = Math.max(200, Math.min(heightValue, screenHeight));
    return Math.round(heightValue);
  };

  // Steps 2 and 3 both use the controlled-child pattern: parent owns the sheet
  // height via useSheetHeight (which already excludes the safe area), child
  // fills maxContentHeight and provides its own inset-aware sticky footer.
  // Step 1 (location) still measures its own content.
  const baseHeight =
    step === 2 || step === 3 ? vehicleSheet.height : getValidHeight();
  // Resizes only once the keyboard reports real coverage; otherwise this returns
  // `baseHeight` and no padding, so the sheet keeps its measured content height.
  const { height: sheetHeight, paddingBottom: keyboardPad } =
    useKeyboardSheetLayout(
      Number.isFinite(baseHeight) && baseHeight > 0 ? baseHeight : 600,
      sheetOpen
    );
  keyboardPadRef.current = keyboardPad;
  // All steps now use a sheet height that already accounts for the safe area
  // (steps 2 and 3 via useSheetHeight, step 1 via content that already pads for
  // the nav bar). No step-specific insets.bottom subtraction.
  const sheetHeightAboveNav = Math.max(200, Math.round(sheetHeight));

  useEffect(() => {
    onHeightChange?.(sheetOpen ? sheetHeightAboveNav : 0);
  }, [onHeightChange, sheetOpen, sheetHeightAboveNav]);

  // Don't render the BottomSheet at all if there's no valid content
  const content = useMemo(() => RenderView(), [RenderView]);
  
  // If there's no content, don't render anything
  if (!content) return null;

  const sheetStyle = {
    ...StyleSheet.flatten(
      tw`gap-y-2 px-6 pt-1 pb-2 rounded-t-[40px] bg-white`
    ),
    ...(keyboardPad > 0 ? { paddingBottom: 8 + keyboardPad } : null),
  };

  const sheetCloseButton = (
    <View style={[tw`flex-row items-center mb-1`, { justifyContent: step > 1 ? "flex-start" : "flex-end" }]}>
      <TouchableOpacity
        accessibilityRole="button"
        accessibilityLabel={step > 1 ? "Back" : "Close"}
        onPress={handleBack}
        style={tw`h-[32px] w-[32px] items-center justify-center bg-black rounded-full`}
        activeOpacity={0.7}
        hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
      >
        <AntDesign name={step > 1 ? "arrow-left" : "close"} size={18} color="white" />
      </TouchableOpacity>
    </View>
  );

  if (!sheetHeight || sheetHeight <= 0 || isNaN(sheetHeight) || !isFinite(sheetHeight)) {
    const fallbackHeight = Math.max(200, 600 - insets.bottom);
    return (
      <BottomSheet
        height={fallbackHeight}
        ref={bottomSheetRef}
        animationType="spring"
        backdropMaskColor="#19191900"
        openDuration={1000}
        closeDuration={1000}
        disableKeyboardHandling={true}
        // Android: PanResponder on the sheet body steals/conflicts with TextInput & ScrollView touches
        // on some devices (e.g. Samsung). Drag-to-close still works via the handle bar.
        disableBodyPanning={true}
        style={sheetStyle}
        closeOnDragDown={true}
        android_closeOnBackPress={false}
        onClose={handleSheetClosed}
      >
        {sheetCloseButton}
        <View onLayout={handleContentLayout} collapsable={false} style={{ flexGrow: 0 }}>
          {content}
        </View>
      </BottomSheet>
    );
  }

  return (
      <BottomSheet
        height={sheetHeightAboveNav}
      ref={bottomSheetRef}
      animationType="spring"
      backdropMaskColor="#19191900"
      openDuration={1000}
      closeDuration={1000}
      disableKeyboardHandling={true}
      disableBodyPanning={true}
      style={sheetStyle}
      closeOnDragDown={true}
      android_closeOnBackPress={false}
      onClose={handleSheetClosed}
    >
      {sheetCloseButton}
      <View onLayout={handleContentLayout} collapsable={false} style={{ flexGrow: 0 }}>
        {content}
      </View>
    </BottomSheet>
  );
};

export default FindRideSheet;
