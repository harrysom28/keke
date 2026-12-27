import "react-native-reanimated";
import "@/lib/firebaseMessagingBackground";
import "@/lib/i18n";

import * as SplashScreen from "expo-splash-screen";

import AppStore, { persistor } from "@/store";
import NotificationAlert from "@/components/NotificationAlert";
import NotificationBanner from "@/components/NotificationBanner";
import { OfflineBanner } from "@/components/OfflineBanner";
import { LocationDisclosureHost } from "@/components/LocationDisclosureHost";
import notificationManager, {
  NotificationPayload,
} from "@/services/notificationManager";
import * as Notifications from "expo-notifications";
import { useNotificationSocket } from "@/hooks/useNotificationSocket";
import { AppContext } from "./context";
import { addIncomingNotification, setLatestNotification, setUnreadCount } from "@/store/AppSlice";
import { setAuthData } from "@/store/AuthSlice";
import { getStoredTokens, setStoredTokens } from "@/utils/secureTokenStorage";
import React, { useContext, useEffect, useRef, useState } from "react";
import { AppState, LogBox } from "react-native";
import { resetNotificationPermissionSession, tryPromptAndRegisterNotifications } from "@/utils/notifications";

LogBox.ignoreLogs([
  "Location update failed",
  "Non-serializable values were found in the navigation state",
  "VirtualizedLists should never be nested",
]);

import FlashMessage, { showMessage } from "react-native-flash-message";
import apiClient from "@/utils/apiClient";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import GlobalContext from "./context";
import {
  TOAST_COLORS,
  TOAST_STYLE,
  getStatusBarOffset,
} from "@/constants/toastTheme";
import { PersistGate } from "redux-persist/es/integration/react";
import { BottomSheetModalProvider } from "@gorhom/bottom-sheet";
import { PortalProvider } from "@gorhom/portal";
import { Provider } from "react-redux";
import {
  router,
  Stack,
  useNavigationContainerRef,
  useSegments,
} from "expo-router";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { useFonts } from "expo-font";
import SplashLoading from "@/components/SplashLoading";
import { requestManager } from "@/utils/requestManager";
import { pusherManager } from "@/utils/pusherManager";
import { stopCurrentLocationWatch } from "@/hooks/useCurrentLocation";
import { LocationEngine } from "@/src/engines/locationEngine";
import { useDispatch, useSelector } from "react-redux";
import { AuthState } from "@/store/AuthSlice";
import { bootstrapI18n } from "@/lib/i18n";
import { isRunningInExpoGo } from "expo";
import * as Updates from "expo-updates";
import * as Sentry from '@sentry/react-native';

// Tracks navigation transactions for performance monitoring in Expo Router.
const navigationIntegration = Sentry.reactNavigationIntegration({
  enableTimeToInitialDisplay: !isRunningInExpoGo(),
});

const sentryDsn = process.env.EXPO_PUBLIC_SENTRY_DSN?.trim();
if (sentryDsn) {
  Sentry.init({
    dsn: sentryDsn,
    enabled: !__DEV__,
    tracesSampleRate: 0.1,
    integrations: [navigationIntegration],
    enableNativeFramesTracking: !isRunningInExpoGo(),
  });
  Sentry.setTag("expoUpdateId", Updates.updateId ?? "embedded");
  Sentry.setContext("expo-updates", { updateId: Updates.updateId });
}

// Prevent the splash screen from auto-hiding before asset loading is complete.
SplashScreen.preventAutoHideAsync();

// Apply a downloaded OTA update only while this cold launch is still behind splash.
// Once the real UI is up (mid-ride, etc.) we leave the new bundle for the next launch.
const allowColdLaunchReload = { current: true };

function disableColdLaunchReload() {
  allowColdLaunchReload.current = false;
}

// TODO: anything touching payments, pricing, or ride-matching should ship with
// `eas update --rollout-percentage` staged rather than at 100%
// (`npm run update:production` / `update:preview` / `update:development`).
// That's a Harrison/Samuel release-discipline decision, not hardcoded here.
async function applyAvailableUpdateOnColdLaunch() {
  if (__DEV__) return;
  try {
    if (!Updates.isEnabled) return;
    const result = await Updates.checkForUpdateAsync();
    if (!result.isAvailable) return;
    await Updates.fetchUpdateAsync();
    if (!allowColdLaunchReload.current) return;
    await Updates.reloadAsync();
  } catch {
    // Stay on the cached/embedded bundle.
  }
}

void applyAvailableUpdateOnColdLaunch();

// Suppress non-critical font loading errors from @expo/vector-icons in development
if (__DEV__) {
  const originalError = console.error;
  console.error = (...args: any[]) => {
    const errorMessage = args[0]?.toString() || '';
    // Suppress ExpoAsset.downloadAsync errors for vector-icons fonts (non-critical in dev)
    if (
      errorMessage.includes('ExpoAsset.downloadAsync') &&
      errorMessage.includes('@expo/vector-icons')
    ) {
      // Silently ignore - fonts will work in production builds
      return;
    }
    originalError(...args);
  };
}

/** Hide native splash only after persisted state is ready (avoids a blank white screen that looks "stuck"). */
function HideSplashWhenAppMounts() {
  useEffect(() => {
    disableColdLaunchReload();
    SplashScreen.hideAsync().catch(() => {});
  }, []);
  return null;
}

const Navigation = () => {
  return (
    <Stack screenOptions={{ headerShown: false }}>
      <Stack.Screen name="index" />
      <Stack.Screen name="(auth)" />
      <Stack.Screen name="(app)" />
      <Stack.Screen name="(driver)" />
      <Stack.Screen name="+not-found" />
    </Stack>
  );
};

const GlobalAuthGuard = () => {
  const { token, refreshToken } = useSelector(AuthState);
  const segments = useSegments();
  const isAuthRoute = segments[0] === "(auth)";
  const previousTokenRef = useRef<string | null>(token);

  useEffect(() => {
    if (token) {
      previousTokenRef.current = token;
      return;
    }

    if (!previousTokenRef.current) {
      return;
    }

    // A failed refresh clears both tokens. Intentional logout currently clears
    // the access token first, so wait for the complete session-death signal.
    if (refreshToken) {
      return;
    }

    previousTokenRef.current = null;

    if (isAuthRoute) {
      return;
    }

    pusherManager.unsubscribeAll();
    stopCurrentLocationWatch();
    LocationEngine.stop();

    showMessage({
      type: "warning",
      message: "Your session has expired. Please log in again.",
    });
    router.replace("/(auth)/login");
  }, [isAuthRoute, refreshToken, token]);

  return null;
};

const NotificationBootstrap = () => {
  const dispatch = useDispatch();
  const { pusherReady } = useContext(AppContext);
  const { token, user } = useSelector(AuthState);
  const userId = user?.profile?.user_id;
  const [alertPayload, setAlertPayload] = useState<NotificationPayload | null>(
    null
  );
  const [alertVisible, setAlertVisible] = useState(false);
  const [bannerPayload, setBannerPayload] =
    useState<NotificationPayload | null>(null);
  const [bannerVisible, setBannerVisible] = useState(false);

  const syncIncomingNotification = React.useCallback(
    (payload: NotificationPayload) => {
      dispatch(
        addIncomingNotification({
          id: payload.id,
          notification_id: payload.notification_id,
          title: payload.title,
          message: payload.message,
          type: payload.event_key || payload.type,
          priority: payload.priority,
          screen: payload.screen,
          action_type: payload.action_type,
          action_payload: payload.action_payload,
          ride_id: payload.ride_id,
          duration_ms: payload.duration_ms,
          image_url: payload.image_url,
          delivered_at: payload.delivered_at,
          event_key: payload.event_key,
          created_at: payload.delivered_at || new Date().toISOString(),
          related_ride_id: payload.ride_id ?? null,
        })
      );
      dispatch(setLatestNotification(payload));
    },
    [dispatch]
  );

  const fetchUnreadCount = React.useCallback(async () => {
    if (!token) {
      dispatch(setUnreadCount(0));
      return;
    }

    try {
      const { data } = await apiClient.get("notifications/unread-count");
      dispatch(setUnreadCount(Number(data?.data?.count || 0)));
    } catch {
      // Silent: unread sync should never interrupt app flow.
    }
  }, [dispatch, token]);

  useEffect(() => {
    notificationManager.registerAlertHandler((payload) => {
      syncIncomingNotification(payload);
      setAlertPayload(payload);
      setAlertVisible(true);
    });
    notificationManager.registerBannerHandler((payload) => {
      syncIncomingNotification(payload);
      setBannerPayload(payload);
      setBannerVisible(true);
    });
    notificationManager.registerInboxHandler((payload) => {
      syncIncomingNotification(payload);
    });
  }, [syncIncomingNotification]);

  useEffect(() => {
    notificationManager.initFirebaseListeners();
    import("@/lib/expoNotificationsSetup")
      .then(({ initExpoNotifications }) => initExpoNotifications())
      .catch(() => {});
  }, []);

  // If already granted at sign-in, register silently. Otherwise show the OS dialog once
  // the app is confirmed active — retried on AppState changes since a fixed timer can
  // fire while the app is still transitioning between routes on cold start.
  useEffect(() => {
    if (!token) {
      resetNotificationPermissionSession();
      return;
    }

    let cancelled = false;
    let settledTimer: ReturnType<typeof setTimeout> | null = null;

    const attempt = async () => {
      if (cancelled || AppState.currentState !== "active") {
        return;
      }
      try {
        await tryPromptAndRegisterNotifications(() =>
          notificationManager.registerFcmToken()
        );
      } catch (error) {
        if (__DEV__) {
          console.warn("Notification permission bootstrap failed:", error);
        }
      }
    };

    const scheduleAttempt = (delayMs: number) => {
      if (settledTimer) clearTimeout(settledTimer);
      settledTimer = setTimeout(() => {
        void attempt();
      }, delayMs);
    };

    // Initial attempt once the JS thread + navigation have settled after sign-in.
    scheduleAttempt(1500);

    // Fallback for devices where the first attempt races with location disclosure
    // or another permission dialog and AppState does not fire again.
    scheduleAttempt(5000);

    // Retry shortly after the app becomes active again (covers cold start still
    // transitioning routes, or the app resuming from a permission dialog stack).
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        scheduleAttempt(500);
      }
    });

    return () => {
      cancelled = true;
      if (settledTimer) clearTimeout(settledTimer);
      sub.remove();
    };
  }, [token]);

  useEffect(() => {
    const receivedSub = Notifications.addNotificationReceivedListener(
      (notification) => {
        // Route all foreground deliveries through notificationManager (deduped).
        // OS banners are suppressed in expoNotificationsSetup; FCM onMessage and
        // Expo received can both fire for the same push when both SDKs are linked.
        notificationManager.handle(
          notificationManager.mapExpoNotificationRequestToPayload(
            notification.request
          )
        );
      }
    );
    const responseSub =
      Notifications.addNotificationResponseReceivedListener((response) => {
        notificationManager.handleNavigation(
          notificationManager.mapExpoNotificationRequestToPayload(
            response.notification.request
          )
        );
      });
    return () => {
      receivedSub.remove();
      responseSub.remove();
    };
  }, []);

  useEffect(() => {
    if (!userId || !pusherReady) {
      return;
    }

    notificationManager.initPusherListener(userId);
    return () => notificationManager.stopPusherListener();
  }, [pusherReady, userId]);

  useNotificationSocket(userId, token ?? undefined);

  useEffect(() => {
    fetchUnreadCount();
    if (!token) {
      return;
    }

    const interval = setInterval(fetchUnreadCount, 60000);
    return () => clearInterval(interval);
  }, [fetchUnreadCount, token]);

  return (
    <>
      <NotificationBanner
        visible={bannerVisible}
        payload={bannerPayload}
        onDismiss={() => setBannerVisible(false)}
      />
      <NotificationAlert
        visible={alertVisible}
        payload={alertPayload}
        onDismiss={() => setAlertVisible(false)}
        onAction={(payload) => {
          setAlertVisible(false);
          notificationManager.handleNavigation(payload);
        }}
      />
    </>
  );
};

function RootLayout() {
  const navigationRef = useNavigationContainerRef();
  const splashForceHideRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [loaded, fontError] = useFonts({
    RobotoThin: require("../assets/fonts/Roboto-Thin.ttf"),
    RobotoLight: require("../assets/fonts/Roboto-Light.ttf"),
    RobotoRegular: require("../assets/fonts/Roboto-Regular.ttf"),
    RobotoMedium: require("../assets/fonts/Roboto-Medium.ttf"),
    RobotoBold: require("../assets/fonts/Roboto-Bold.ttf"),
    RobotoBlack: require("../assets/fonts/Roboto-Black.ttf"),
  });

  const fontsReady = loaded || !!fontError;

  useEffect(() => {
    if (navigationRef?.current) {
      navigationIntegration.registerNavigationContainer(navigationRef);
    }
  }, [navigationRef]);

  useEffect(() => {
    bootstrapI18n().catch(() => {});
  }, []);

  // Last-resort: never leave the native splash up if fonts/persist stall on device.
  useEffect(() => {
    splashForceHideRef.current = setTimeout(() => {
      SplashScreen.hideAsync().catch(() => {});
    }, 6000);
    return () => {
      if (splashForceHideRef.current) {
        clearTimeout(splashForceHideRef.current);
      }
    };
  }, []);

  // Apply custom toast colors to match app theme
  useEffect(() => {
    FlashMessage.setColorTheme({
      success: TOAST_COLORS.success,
      danger: TOAST_COLORS.danger,
      warning: TOAST_COLORS.warning,
      info: TOAST_COLORS.info,
    });
  }, []);

  // Global cleanup on unmount
  useEffect(() => {
    return () => {
      if (__DEV__) {
        console.log('🧹 Cleaning up global state on app unmount');
      }
      requestManager.clearAll();
      pusherManager.unsubscribeAll();
    };
  }, []);

  // Optional: Log stats in development
  useEffect(() => {
    if (__DEV__) {
      const interval = setInterval(() => {
        const requestStats = requestManager.getStats();
        const pusherStats = pusherManager.getStats();
        
        if (requestStats.pending > 0 || requestStats.cached > 0 || pusherStats.activeSubscriptions > 0) {
          console.log('📊 Stats:', {
            cachedRequests: requestStats.cached,
            pendingRequests: requestStats.pending,
            activePusherSubs: pusherStats.activeSubscriptions,
          });
        }
      }, 30000); // Log every 30 seconds

      return () => clearInterval(interval);
    }
  }, []);

  if (!fontsReady) {
    return null;
  }

  return (
    <>
      <SafeAreaProvider>
        <GestureHandlerRootView style={{ flex: 1 }}>
          <Provider store={AppStore}>
            <PersistGate
              persistor={persistor}
              loading={<SplashLoading />}
              onBeforeLift={async () => {
                const stored = await Promise.race([
                  getStoredTokens(),
                  new Promise<Awaited<ReturnType<typeof getStoredTokens>>>((resolve) =>
                    setTimeout(
                      () => resolve({ token: null, refreshToken: null }),
                      3000
                    )
                  ),
                ]);
                const state = AppStore.getState();
                const auth = state?.Auth;
                const fromState =
                  auth && typeof auth === "object"
                    ? {
                        token: (auth as { token?: string | null }).token ?? null,
                        refreshToken: (auth as { refreshToken?: string | null }).refreshToken ?? null,
                      }
                    : { token: null, refreshToken: null };
                if (stored.token || stored.refreshToken) {
                  AppStore.dispatch(
                    setAuthData({
                      token: stored.token ?? null,
                      refreshToken: stored.refreshToken ?? null,
                    })
                  );
                } else if (fromState.token || fromState.refreshToken) {
                  setStoredTokens(fromState);
                }
              }}
            >
              <HideSplashWhenAppMounts />
              <GlobalContext>
                <BottomSheetModalProvider>
                  <PortalProvider>
                    <Navigation />
                    <LocationDisclosureHost />
                    <GlobalAuthGuard />
                    <NotificationBootstrap />
                  </PortalProvider>
                  <OfflineBanner />
                </BottomSheetModalProvider>
              </GlobalContext>
            </PersistGate>
          </Provider>
        </GestureHandlerRootView>
      </SafeAreaProvider>
      <FlashMessage
        position="top"
        floating
        icon="auto"
        style={{
          ...TOAST_STYLE.container,
          elevation: 1000,
          marginTop: getStatusBarOffset(),
          zIndex: 1000000,
        }}
        duration={3000}
        animationDuration={250}
        titleStyle={TOAST_STYLE.title}
        textStyle={TOAST_STYLE.text}
      />
    </>
  );
}

export default sentryDsn ? Sentry.wrap(RootLayout) : RootLayout;
