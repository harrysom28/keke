import axios, { AxiosInstance, AxiosRequestConfig } from 'axios';
import Constants from 'expo-constants';
import { getUniqueId } from 'react-native-device-info';
import * as Sentry from '@sentry/react-native';
import { getApiUrlWithOverride } from './apiUrlOverride';
import AppStore from '@/store';
import { updateRefreshToken, updateToken } from '@/store/AuthSlice';
import { REFRESH_TOKEN } from '@/constants';
import { getErrorMessage } from '@/utils/errorHandler';
import { rememberInviteFromAuth } from '@/utils/inviteCache';
import { reportFailure, reportResponse } from '@/utils/connectivity';

/**
 * Configured Axios instance for API requests
 * Handles Sucuri CloudProxy compatibility and proper headers
 */

// Get API URL (supports runtime override)
const getApiUrl = (): string => {
  return getApiUrlWithOverride();
};

const API_BASE_URL = `${getApiUrl()}api/`;

// Debug: Log the resolved API URL on import
if (__DEV__) {
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('🔧 API CLIENT INITIALIZATION');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('📋 Resolved API Base URL:', API_BASE_URL);
  console.log('📋 Full API URL (base):', getApiUrl());
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
}

/**
 * Create axios instance with proper headers for Sucuri CloudProxy and ngrok compatibility
 */
const isNgrokUrl = API_BASE_URL.includes('ngrok');
const apiClient: AxiosInstance = axios.create({
  baseURL: API_BASE_URL,
  timeout: 30000,
  headers: {
    'Accept': 'application/json',
    'Content-Type': 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
    // User-Agent for Sucuri whitelisting (customize in production)
    'User-Agent': `KekeApp/${Constants.expoConfig?.version || '1.0.0'}`,
    // Additional headers to help bypass Sucuri CloudProxy
    'X-Request-Source': 'mobile-app',
    'X-API-Version': '1.0',
    // Cache control to prevent caching issues
    'Cache-Control': 'no-cache',
    // Skip ngrok free-tier browser warning so API requests get through (not the HTML interstitial)
    ...(isNgrokUrl ? { 'ngrok-skip-browser-warning': 'true' } : {}),
  },
  // Follow redirects normally (Laravel handles redirects correctly)
  maxRedirects: 5,
});

let refreshPromise: Promise<string | null> | null = null;

/** Normalize request URL for logs when callers pass absolute https URLs instead of relative paths. */
function stripApiUrlForLog(url: string | undefined): string {
  if (!url || typeof url !== 'string') return 'unknown';
  if (/^https?:\/\//i.test(url)) {
    try {
      const u = new URL(url);
      let path = u.pathname + u.search;
      if (path.startsWith('/api/')) path = path.slice(5);
      else if (path.startsWith('/api')) path = path.slice(4).replace(/^\//, '') || '';
      return path || url;
    } catch {
      return url;
    }
  }
  return url;
}

// Request interceptor for debugging and Sucuri bypass
apiClient.interceptors.request.use(
  (config) => {
    // Attach bearer token from redux (for protected endpoints)
    try {
      const { token } = AppStore.getState().Auth;
      if (token) {
        config.headers = config.headers ?? {};
        (config.headers as any).Authorization = `Bearer ${token}`;
      }
    } catch {
      // ignore
    }

    // FormData on React Native: never send a Content-Type header.
    //
    // Deleting Content-Type is not enough. axios dispatchRequest() then does:
    //   headers.setContentType('application/x-www-form-urlencoded', false)
    // for every POST, and that `false` rewrite flag only skips the default
    // when a value is already set. A missing header therefore becomes
    // urlencoded (or stays application/json from instance defaults).
    //
    // Android XHR treats FormData + json/urlencoded (no multipart boundary)
    // as a failed send — axios reports ERR_NETWORK with no response. iOS
    // Simulator is more lenient, which is why driver/create can 201 there
    // and show "Can't reach Keke Ride" on a physical device.
    //
    // Setting Content-Type to boolean `false` both blocks that urlencoded
    // default and is omitted from AxiosHeaders.toJSON(), so the native
    // stack attaches multipart/form-data with a boundary.
    const data = config.data as { append?: unknown; _parts?: unknown } | undefined;
    const isFormDataBody =
      !!data &&
      ((typeof FormData !== 'undefined' && data instanceof FormData) ||
        (typeof data.append === 'function' && Array.isArray((data as { _parts?: unknown })._parts)));
    if (isFormDataBody) {
      const headers = config.headers as {
        setContentType?: (value: unknown) => void;
        set?: (key: string, value: unknown) => void;
        delete?: (key: string) => void;
      };
      if (headers) {
        if (typeof headers.setContentType === 'function') {
          headers.setContentType(false);
        } else if (typeof headers.set === 'function') {
          headers.set('Content-Type', false);
        } else {
          delete (headers as Record<string, unknown>)['Content-Type'];
          delete (headers as Record<string, unknown>)['content-type'];
        }
      }
      // Don't let axios stringify FormData just because a JSON content-type
      // leaked through from instance defaults.
      config.transformRequest = [(body) => body];
      (config as { __isFormData?: boolean }).__isFormData = true;
    }

    // Ensure we're using the correct API URL (check for production domain)
    const url = config.url || '';
    const fullUrl = /^https?:\/\//i.test(url) ? url : (config.baseURL || '') + url;
    if (__DEV__) {
      console.log(`📤 API Request: ${config.method?.toUpperCase()} ${fullUrl}`);
      if (config.params) {
        console.log('   Params:', config.params);
      }
      
      // Warn if hitting production domain in development
      if (fullUrl.includes('api.yourdomain.com') || fullUrl.includes('yourdomain.com')) {
        console.warn('⚠️  WARNING: Hitting production domain in development!');
        console.warn('   Expected: http://10.0.2.2:8000');
        console.warn('   Current:', config.baseURL);
        console.warn('   Solution: Reload app to pick up app.json changes');
      }
    }
    return config;
  },
  (error) => {
    if (__DEV__) {
      console.error('📤 Request Error:', error);
    }
    return Promise.reject(error);
  }
);

// Response interceptor for error handling
apiClient.interceptors.response.use(
  (response) => {
    reportResponse();
    // Success response logging
    if (__DEV__) {
      const url = stripApiUrlForLog(response.config.url);
      console.log('📥 API Response:', response.status, url);
    }
    return response;
  },
  async (error) => {
    reportFailure(error);
    const originalRequest = error.config;
    const status = error?.response?.status;
    const hasToken = AppStore.getState().Auth.token;
    
    const message = error?.response?.data?.message || error?.response?.data?.error?.message || '';
    const errorMsgLower = typeof message === 'string' ? message.toLowerCase() : '';

    // Check if this is a token error that will be retried
    const isRetryableTokenError = 
      status === 401 && 
      hasToken && 
      originalRequest &&
      !originalRequest.__isRetryRequest &&
      (
        errorMsgLower.includes('token') && 
        (errorMsgLower.includes('expired') || 
         errorMsgLower.includes('invalid') || 
         errorMsgLower.includes('unauthorized') ||
         errorMsgLower.includes('authentication'))
      );

    // Define which 401s are expected (don't log these)
    const isExpected401 = 
      status === 401 && 
      (!hasToken || 
       originalRequest?.url?.includes('auth/user/me') || 
       originalRequest?.url?.includes('recent-places') ||
       originalRequest?.url?.includes('booking/active-ride') ||
       originalRequest?.url?.includes('maps/places/autocomplete') ||
       originalRequest?.url?.includes('schedule/latest/booking') ||
       originalRequest?.url?.includes('locations/drivers-passengers') ||
       originalRequest?.url?.includes('notifications/unread-count'));
    
    // 404 on driver/availability = driver profile not found (user needs to complete registration)
    const isDriverProfileNotFound =
      status === 404 && originalRequest?.url?.includes('driver/availability');
    
    // Public config endpoint can be absent on some environments; app falls back to app.json
    const isPublicConfigNotFound =
      status === 404 && originalRequest?.url?.includes('config/public');

    // Define which errors should be silently handled
    const isExpectedError =
      isExpected401 ||
      isRetryableTokenError || // Don't log token errors that will be retried
      status === 429 || // Rate limits are expected, handled gracefully
      isDriverProfileNotFound ||
      isPublicConfigNotFound;

    // Only log unexpected errors in development
    if (__DEV__ && !isExpectedError) {
      const url = error.config?.url ?? 'unknown';
      const status = error.response?.status;

      // No response = network error (server unreachable, connection refused, etc.)
      if (error.response == null) {
        const now = Date.now();
        const throttleMs = 10000;
        const lastLog = (apiClient as any).__lastNetworkErrorLog ?? 0;
        const code = (error as any).code;
        const msg = error.message || 'Network Error';
        const isTimeout = code === 'ECONNABORTED';
        const isErrNetwork =
          code === 'ERR_NETWORK' ||
          String(msg).includes('ERR_NETWORK') ||
          String(msg).toLowerCase() === 'network error';
        const isNonCritical =
          typeof url === 'string' &&
          (url.includes('nearby-count') ||
            url.includes('special/offers') ||
            url.includes('notifications/unread-count') ||
            // Driver dashboard polls
            url.includes('driver/earnings') ||
            url.includes('booking/active-ride') ||
            url.includes('schedule/latest/booking') ||
            url.includes('locations/drivers-passengers') ||
            url.includes('auth/user/me'));

        if (isNonCritical && (isTimeout || isErrNetwork)) {
          if (now - lastLog >= throttleMs) {
            (apiClient as any).__lastNetworkErrorLog = now;
            if (__DEV__) {
              console.warn(
                `📥 ${isTimeout ? 'Timeout' : 'Network'} – ${url} (non-critical; tunnel or backend may be unreachable)`
              );
            }
          }
        } else if (now - lastLog >= throttleMs) {
          (apiClient as any).__lastNetworkErrorLog = now;
          const ngrokLines = isNgrokUrl
            ? [
                '📡 Using ngrok: no HTTP response usually means the tunnel is down, Mac slept, ngrok agent stopped, or forward port ≠ backend port.',
                '→ Keep `ngrok http 8000` running; `Forwarding` URL must match mobile/.env (restart Metro after edits).',
                '→ iOS Simulator: EXPO_PUBLIC_API_URL=http://127.0.0.1:8000 avoids ngrok entirely.',
              ]
            : [
                '→ Backend may be stopped or unreachable.',
                '1. Is the API server running? (npm run dev in backend/)',
                '2. URL: Simulator http://localhost:8000  Android http://10.0.2.2:8000',
                '3. Physical device? Set PHYSICAL_DEVICE_API_URL to your computer IP',
              ];
          const lines = [
            `📥 Network Error: ${msg}${code ? ` (${code})` : ''} – ${url}`,
            ...ngrokLines,
            `Current base URL: ${API_BASE_URL}`,
          ];
          if (isNgrokUrl && __DEV__) {
            console.warn(lines.join('\n'));
          } else {
            // In RN dev, console.error triggers a red screen. Network-down is expected while developing.
            console.warn(lines.join('\n'));
          }
        }
      } else {
        const baseFromConfig =
          typeof error.config?.baseURL === 'string' ? error.config.baseURL : API_BASE_URL;
        const rawData = error.response?.data;
        const dataStr =
          typeof rawData === 'string'
            ? rawData
            : rawData != null
              ? JSON.stringify(rawData)
              : '';
        const requestUsesNgrok =
          isNgrokUrl ||
          baseFromConfig.includes('ngrok') ||
          (typeof error.config?.url === 'string' && error.config.url.includes('ngrok'));
        const ngrokBodySuggestsTunnelIssue =
          dataStr.includes('ERR_NGROK') ||
          dataStr.includes('is offline') ||
          (dataStr.includes('Tunnel') && dataStr.includes('not found'));

        // Client (4xx) failures are shown to the user via flash messages /
        // getErrorMessage. Never console.error them — in RN that surfaces a
        // LogBox toast with raw "Response body: {JSON…}" which looks like a crash.
        const clientMessage =
          typeof rawData === 'object' &&
          rawData != null &&
          typeof (rawData as { message?: unknown }).message === 'string'
            ? (rawData as { message: string }).message
            : '';

        if (status === 400 && typeof url === 'string' && url.includes('driver/availability')) {
          if (__DEV__) console.warn('📥 Response 400 driver/availability (driver may need to be verified to go online)');
        } else if (status === 404 && typeof url === 'string' && url.includes('config/public')) {
          // Not a fatal error; hook falls back to bundled config
          if (__DEV__) console.warn('📥 Response 404 config/public (using fallback public config)');
        } else if (
          status === 409 &&
          typeof url === 'string' &&
          url.includes('booking/confirm-ride') &&
          (dataStr.toLowerCase().includes('active ride') ||
            dataStr.toLowerCase().includes('already have an active ride'))
        ) {
          if (__DEV__) console.warn('📥 Response 409 booking/confirm-ride (active ride already exists)');
        } else if (
          typeof url === 'string' &&
          url.includes('booking/confirm-ride') &&
          typeof rawData === 'object' &&
          rawData != null &&
          (rawData as { code?: string }).code === 'INSUFFICIENT_BALANCE'
        ) {
          if (__DEV__) {
            console.warn('📥 booking/confirm-ride INSUFFICIENT_BALANCE (user needs top-up)');
          }
        } else if (
          status === 404 &&
          requestUsesNgrok &&
          typeof url === 'string' &&
          !url.includes('config/public')
        ) {
          if (__DEV__) {
            const detail = ngrokBodySuggestsTunnelIssue
              ? ' (ngrok error page in response body)'
              : '';
            console.warn(
              `📡 HTTP 404 via ngrok${detail} — the app is not reaching your Express API. Typical causes: ngrok not running, tunnel URL changed, or ngrok points at the wrong port.\n` +
                '→ Run: ngrok http 8000 (must match backend port; your server log shows which port).\n' +
                '→ Copy the current https://….ngrok-free.app into mobile/.env as EXPO_PUBLIC_API_URL and EXPO_PUBLIC_PHYSICAL_DEVICE_API_URL (origin only, no /api). Restart Metro.\n' +
                '→ iOS Simulator without ngrok: EXPO_PUBLIC_API_URL=http://127.0.0.1:8000\n' +
                `   Base: ${baseFromConfig} | Path: ${url}`
            );
          }
        } else if (typeof status === 'number' && status >= 400 && status < 500) {
          if (__DEV__) {
            console.warn(
              '📥 HTTP',
              status,
              stripApiUrlForLog(url),
              clientMessage || (dataStr ? dataStr.slice(0, 200) : '')
            );
          }
        } else if (typeof status === 'number' && status >= 500) {
          // Server faults: log once without dumping JSON (Sentry already captures).
          console.warn('📥 Server Error:', status, stripApiUrlForLog(url));
        } else if (__DEV__) {
          console.warn('📥 Response Error:', status, stripApiUrlForLog(url));
        }
      }

      // Check if it's a Sucuri redirect (307 or HTML response)
      if (error.response?.status === 307 ||
          (error.response?.headers?.['content-type']?.includes('text/html') &&
           typeof error.response?.data === 'string' && error.response.data.includes('sucuri'))) {
        console.error('🚨 SUCURI FIREWALL DETECTED - API request blocked');
        console.error('   This usually means:');
        console.error('   1. Your IP is flagged by security');
        console.error('   2. Request pattern looks suspicious');
        console.error('   3. Rate limiting by firewall');
        console.error('   Current API URL:', API_BASE_URL);
        console.error('   Solution: Check app.json "extra.apiUrl" and reload app');
      }
    }

    // Report server errors and network failures to Sentry (skips 4xx client errors,
    // which are usually expected/business-rule failures). Sentry is a no-op in dev
    // because Sentry.init() sets enabled: !__DEV__.
    if (!error.response || error.response?.status >= 500) {
      Sentry.captureException(error, {
        extra: {
          url: error.config?.url,
          method: error.config?.method,
          status: error.response?.status,
        },
      });
    }

    // Handle 429 rate limiting gracefully
    if (status === 429) {
      if (__DEV__) {
        console.warn('⚠️  Rate limit (429) - request will be queued or cached');
      }
      // Don't retry, just reject - let the calling code handle it
      return Promise.reject(error);
    }

    // Auto-refresh access token once when it expires, then retry original request.
    // Check for 401 with token-related errors (expired, invalid, etc.)
    if (isRetryableTokenError) {
      try {
        originalRequest.__isRetryRequest = true;

        if (__DEV__) {
          console.log('🔄 Token expired, attempting refresh...');
        }

        if (!refreshPromise) {
          refreshPromise = (async () => {
            try {
              const { refreshToken } = AppStore.getState().Auth;
              if (!refreshToken) {
                if (__DEV__) {
                  console.warn('⚠️  No refresh token available, user needs to re-login');
                }
                // No refresh token persisted (e.g. old session). Force re-login.
                AppStore.dispatch(updateToken(null));
                AppStore.dispatch(updateRefreshToken(null));
                return null;
              }

              const deviceId = await getUniqueId().catch(() => 'legacy');

              const resp = await axios.post(
                REFRESH_TOKEN,
                { refresh_token: refreshToken, device_id: deviceId },
                {
                  headers: {
                    Accept: 'application/json',
                    'Content-Type': 'application/json',
                  },
                }
              );

              const newToken = resp?.data?.authorisation?.token || resp?.data?.data?.authorisation?.token || null;
              const newRefreshToken = resp?.data?.authorisation?.refresh_token || resp?.data?.data?.authorisation?.refresh_token;

              if (newToken) {
                AppStore.dispatch(updateToken(newToken));
                if (newRefreshToken) {
                  AppStore.dispatch(updateRefreshToken(newRefreshToken));
                }
                void rememberInviteFromAuth(resp?.data);
                if (__DEV__) {
                  console.log('✅ Token refreshed successfully');
                }
                return newToken;
              } else {
                if (__DEV__) {
                  console.error('❌ Token refresh failed: No token in response');
                }
                return null;
              }
            } catch (refreshError: any) {
              if (__DEV__) {
                console.error('❌ Token refresh error:', refreshError?.response?.data || refreshError?.message);
              }
              
              // If refresh token is also expired/invalid, clear auth state
              const refreshErrorMsg = refreshError?.response?.data?.message || refreshError?.response?.data?.error?.message || '';
              if (refreshErrorMsg.toLowerCase().includes('expired') || 
                  refreshErrorMsg.toLowerCase().includes('invalid') ||
                  refreshError?.response?.status === 401) {
                if (__DEV__) {
                  console.warn('⚠️  Refresh token expired, user needs to re-login');
                }
                AppStore.dispatch(updateToken(null));
                AppStore.dispatch(updateRefreshToken(null));
              }
              return null;
            }
          })().finally(() => {
            refreshPromise = null;
          });
        }

        const newToken = await refreshPromise;
        if (newToken) {
          originalRequest.headers = originalRequest.headers ?? {};
          originalRequest.headers.Authorization = `Bearer ${newToken}`;
          // Do NOT auto-retry multipart uploads. RN FormData image parts are
          // often unreadable after the first send attempt — retrying them
          // fails with a raw "Network Error" even though the token is now
          // valid. Reject so the caller can rebuild FormData and submit again
          // (driver registration preflight + second Continue tap).
          const isFormDataRetry =
            (originalRequest as { __isFormData?: boolean }).__isFormData === true ||
            (typeof FormData !== 'undefined' &&
              originalRequest.data instanceof FormData) ||
            (originalRequest.data &&
              typeof originalRequest.data === 'object' &&
              typeof (originalRequest.data as { append?: unknown }).append === 'function');
          if (isFormDataRetry) {
            if (__DEV__) {
              console.log('🔄 Token refreshed; skipping FormData auto-retry (rebuild body and resubmit)');
            }
            const formDataAuthError = new Error(
              'Your session was refreshed. Please tap Continue again to finish.'
            );
            (formDataAuthError as any).response = error.response;
            (formDataAuthError as any).config = error.config;
            (formDataAuthError as any).status = 401;
            (formDataAuthError as any).isAuthError = false;
            (formDataAuthError as any).needsFormDataRetry = true;
            return Promise.reject(formDataAuthError);
          }
          if (__DEV__) {
            console.log('🔄 Retrying original request with new token');
          }
          return apiClient(originalRequest);
        } else {
          // Refresh failed, reject with a clearer error
          if (__DEV__) {
            console.error('❌ Token refresh failed, rejecting request');
          }
          const authError = new Error('Authentication failed. Please log in again.');
          (authError as any).isAuthError = true;
          (authError as any).status = 401;
          return Promise.reject(authError);
        }
      } catch (refreshErr) {
        // If refresh itself fails, reject with auth error
        if (__DEV__) {
          console.error('❌ Token refresh exception:', refreshErr);
        }
        const authError = new Error('Authentication failed. Please log in again.');
        (authError as any).isAuthError = true;
        (authError as any).status = 401;
        return Promise.reject(authError);
      }
    }

    const safeErrorMessage = getErrorMessage(error);

    const safeError = new Error(safeErrorMessage);
    
    // Preserve important error properties
    (safeError as any).response = error.response;
    (safeError as any).code = error?.code;
    (safeError as any).config = error.config;
    (safeError as any).status = error?.response?.status || error?.status;
    (safeError as any).isAuthError = error?.isAuthError || false;
    
    return Promise.reject(safeError);
  }
);

export default apiClient;

/**
 * Multipart POST via fetch instead of axios XHR.
 *
 * Use this for driver KYC photos: RN fetch lets the native stack set the
 * multipart boundary, and it does not run axios's POST → urlencoded default.
 * Callers still go through the same base URL and bearer token as apiClient.
 */
export async function postFormData(
  path: string,
  formData: FormData,
  options?: { timeout?: number }
): Promise<{ status: number; data: unknown }> {
  const relative = path.replace(/^\//, '');
  const url = `${API_BASE_URL}${relative}`;
  const timeout = options?.timeout ?? 180000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
    'X-Request-Source': 'mobile-app',
    'X-API-Version': '1.0',
    'User-Agent': `KekeApp/${Constants.expoConfig?.version || '1.0.0'}`,
  };
  try {
    const { token } = AppStore.getState().Auth;
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
  } catch {
    // ignore
  }

  if (__DEV__) {
    console.log(`📤 API Request: POST ${url} (multipart)`);
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: formData,
      signal: controller.signal,
    });
    const text = await res.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { message: text };
      }
    }
    if (__DEV__) {
      console.log('📥 API Response:', res.status, stripApiUrlForLog(relative));
    }
    if (!res.ok) {
      const payload = data as { message?: string } | null;
      const err = new Error(payload?.message || `Request failed (${res.status})`) as Error & {
        response?: { status: number; data: unknown };
        status?: number;
      };
      err.response = { status: res.status, data };
      err.status = res.status;
      throw err;
    }
    return { status: res.status, data };
  } catch (e: unknown) {
    const err = e as { name?: string; message?: string; response?: unknown };
    if (err?.name === 'AbortError') {
      const timeoutErr = new Error(`timeout of ${timeout}ms exceeded`) as Error & {
        code?: string;
      };
      timeoutErr.code = 'ECONNABORTED';
      throw timeoutErr;
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

