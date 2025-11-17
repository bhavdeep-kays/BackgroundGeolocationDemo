import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  AppState,
  AppStateStatus,
  SafeAreaView,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import BackgroundGeolocation from 'react-native-background-geolocation';
import {
  heightPercentageToDP as hp,
  widthPercentageToDP as wp,
} from 'react-native-responsive-screen';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import Colors from './Colors';

// Custom moderateScale function for better font scaling
// Uses widthPercentageToDP to scale based on screen width
const moderateScale = (size: number, factor: number = 0.5) => {
  const baseWidth = 375; // iPhone X/11/12 base width
  const scale = wp(100) / baseWidth;
  return size + (size * scale - size) * factor;
};

interface Location {
  latitude: number;
  longitude: number;
  accuracy: number;
  timestamp: string;
  speed?: number;
  heading?: number;
}

interface ActivityInfo {
  type: string;
  confidence: number;
}

interface TripCoordinate {
  latitude: number;
  longitude: number;
  accuracy: number;
  timestamp: number;
  speed?: number;
  heading?: number;
}

interface CompletedTrip {
  id: string;
  title: string;
  mode: 'auto' | 'manual';
  startTime: number;
  endTime: number;
  distanceMeters: number;
  distanceMiles: number;
  distanceKm: number;
  coordinates: Array<{ latitude: number; longitude: number }>;
  startLocation: { latitude: number; longitude: number };
  endLocation: { latitude: number; longitude: number };
}

interface IncompleteTrip {
  id: string;
  startTime: number;
  mode: 'auto' | 'manual';
  coordinates: Array<{ latitude: number; longitude: number }>;
  startLocation: { latitude: number; longitude: number };
  lastUpdateTime?: number;
}

type TrackingMode = 'auto' | 'manual';

const STORAGE_KEY = 'pending_trip_coordinates';
const TRIP_HISTORY_KEY = 'trip_history';
const ACTIVE_TRIP_KEY = 'active_trip_state';
const TRACKING_MODE_KEY = 'tracking_mode'; // Store tracking mode separately
const AUTO_START_SPEED_MPH = 5; // 5 mph = ~2.24 m/s
const MAX_ACCURACY_METERS = 100; // Only trust speed if GPS accuracy is better than 100 meters
const AUTO_START_CONFIRMATION_COUNT = 3; // Require 3 consecutive readings >= 5 mph over 10 seconds before starting
const AUTO_START_MIN_DURATION_MS = 10000; // Require speed >= 5 mph for at least 10 seconds
const AUTO_START_MIN_DISTANCE_METERS = 20; // Require movement of at least 20 meters to confirm actual movement

const MIN_COORDINATES_FOR_STOP = 6; // Need at least 6 coordinates within 50m to auto-stop
const STATIONARY_RADIUS_METERS = 50; // Consider stationary if all coordinates within 50 meters
const STATIONARY_SPEED_MPH = 1; // Consider stationary if speed < 1 mph

// Helper function to calculate distance between two coordinates (Haversine formula)
function calculateDistanceBetweenCoords(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const R = 6371000; // Earth radius in meters
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

// Helper function to format activity type for display
function formatActivityType(activityType: string): string {
  const activityMap: { [key: string]: string } = {
    still: 'Still',
    walking: 'Walking',
    on_foot: 'On Foot',
    running: 'Running',
    on_bicycle: 'On Bicycle',
    in_vehicle: 'In Vehicle',
    unknown: 'Unknown',
  };
  return activityMap[activityType] || activityType;
}

// Format duration in milliseconds to a human-readable string (e.g., "2m 20s", "1h 2m 20s")
function formatDuration(durationMs: number): string {
  const totalSeconds = Math.floor(durationMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    // For trips >= 1 hour, show hours, minutes, and seconds
    if (seconds > 0) {
      return `${hours}h ${minutes}m ${seconds}s`;
    }
    return `${hours}h ${minutes}m`;
  } else if (minutes > 0) {
    // For trips < 1 hour, show minutes and seconds
    if (seconds > 0) {
      return `${minutes}m ${seconds}s`;
    }
    return `${minutes}m`;
  } else {
    // For trips < 1 minute, show only seconds
    return `${seconds}s`;
  }
}

// Check if last N coordinates are within a small radius (vehicle is stationary)
// Requires ALL coordinates to be within radius (100% - 6 out of 6 must be within 50m)
function areCoordinatesStationary(
  coordinates: Array<{ latitude: number; longitude: number }>,
  minCount: number,
  radiusMeters: number,
): boolean {
  if (!coordinates || coordinates.length < minCount) {
    return false; // Not enough coordinates yet
  }

  // Get last N coordinates
  const lastCoordinates = coordinates.slice(-minCount);

  // Calculate average position to account for GPS drift
  let totalLat = 0;
  let totalLon = 0;
  for (let i = 0; i < lastCoordinates.length; i++) {
    totalLat += lastCoordinates[i].latitude;
    totalLon += lastCoordinates[i].longitude;
  }
  const avgLat = totalLat / lastCoordinates.length;
  const avgLon = totalLon / lastCoordinates.length;

  // Count how many coordinates are within radius of average position
  let withinRadiusCount = 0;
  for (let i = 0; i < lastCoordinates.length; i++) {
    const distance = calculateDistanceBetweenCoords(
      avgLat,
      avgLon,
      lastCoordinates[i].latitude,
      lastCoordinates[i].longitude,
    );
    if (distance <= radiusMeters) {
      withinRadiusCount++;
    }
  }

  // Require ALL coordinates to be within radius (6 out of 6 must be within 50m)
  // This ensures the vehicle is truly stationary before auto-stopping
  const requiredCount = lastCoordinates.length; // All coordinates must be within 50m
  const isStationary = withinRadiusCount >= requiredCount;

  // Enhanced debugging log
  console.log(
    '[Stationary Check] Count:',
    lastCoordinates.length,
    'Within Radius:',
    withinRadiusCount,
    'Required:',
    requiredCount,
    'Is Stationary:',
    isStationary,
  );

  return isStationary;
}

function App() {
  const [currentLocation, setCurrentLocation] = useState<Location | null>(null);
  const [locationHistory, setLocationHistory] = useState<Location[]>([]);
  const [currentActivity, setCurrentActivity] = useState<ActivityInfo | null>(
    null,
  );

  // Trip tracking states
  const [trackingMode, setTrackingMode] = useState<TrackingMode>('auto');
  const [isTripActive, setIsTripActive] = useState(false);
  const [tripStartTime, setTripStartTime] = useState<number | null>(null);
  // NOTE: stationaryStartTime and stationaryCountdown removed - using location-based auto-stop instead
  const [isAutoTripStarted, setIsAutoTripStarted] = useState(false);
  const [isOnline, setIsOnline] = useState(true);
  const [backgroundTrackingVerified, setBackgroundTrackingVerified] =
    useState(false);
  const [lastLocationUpdateTime, setLastLocationUpdateTime] = useState<
    number | null
  >(null);
  const [licenseStatus, setLicenseStatus] = useState<{
    isValid: boolean;
    message: string;
  }>({ isValid: true, message: 'Checking...' });

  // Map and trip route states
  const [tripRouteCoordinates, setTripRouteCoordinates] = useState<
    Array<{ latitude: number; longitude: number }>
  >([]);
  const [tripStartLocation, setTripStartLocation] = useState<{
    latitude: number;
    longitude: number;
  } | null>(null);
  const [tripHistory, setTripHistory] = useState<CompletedTrip[]>([]);
  const [activeTripData, setActiveTripData] = useState<{
    startTime: number;
    mode: 'auto' | 'manual';
    coordinates: Array<{ latitude: number; longitude: number }>;
    startLocation: { latitude: number; longitude: number };
  } | null>(null);
  const [incompleteTrips, setIncompleteTrips] = useState<
    Array<{
      id: string;
      startTime: number;
      mode: 'auto' | 'manual';
      coordinates: Array<{ latitude: number; longitude: number }>;
      startLocation: { latitude: number; longitude: number };
      lastUpdateTime?: number;
    }>
  >([]);

  // NOTE: Timer refs removed - using location-based auto-stop instead
  const checkAutoStartRef = useRef<
    | ((
        speedMps: number | undefined,
        accuracy?: number,
        latitude?: number,
        longitude?: number,
      ) => void)
    | null
  >(null);
  const stopTripRef = useRef<(() => Promise<void>) | null>(null);
  const lastLocationTimeRef = useRef<number>(Date.now());
  const appStateRef = useRef<AppStateStatus>(AppState.currentState);
  const restoreStateCalledRef = useRef<boolean>(false);
  const lastRestoreTimeRef = useRef<number>(0);
  const lastCoordinateUpdateTimeRef = useRef<number>(0);
  const isMountedRef = useRef<boolean>(false);
  const isInitializedRef = useRef<boolean>(false);
  const bgReadyCalledRef = useRef<boolean>(false); // Track if BackgroundGeolocation.ready has been called
  // Track recent speed readings for auto-start confirmation
  const recentSpeedReadingsRef = useRef<
    Array<{
      speedMph: number;
      timestamp: number;
      latitude: number;
      longitude: number;
    }>
  >([]);
  // Track first location when speed >= 5 mph detected (to verify movement)
  const autoStartFirstLocationRef = useRef<{
    latitude: number;
    longitude: number;
    timestamp: number;
  } | null>(null);

  // Refs to track current trip state (for reliable saving when app is killed)
  const tripStateRef = useRef<{
    isTripActive: boolean;
    tripStartTime: number | null;
    trackingMode: TrackingMode;
    isAutoTripStarted: boolean;
    tripStartLocation: { latitude: number; longitude: number } | null;
  }>({
    isTripActive: false,
    tripStartTime: null,
    trackingMode: 'auto', // Default to 'auto' to match initial state
    isAutoTripStarted: false,
    tripStartLocation: null,
  });

  // Calculate distance between two coordinates (Haversine formula)
  const calculateDistance = useCallback(
    (
      lat1: number,
      lon1: number,
      lat2: number,
      lon2: number,
    ): { meters: number; miles: number; km: number } => {
      const R = 6371000; // Earth's radius in meters
      const dLat = ((lat2 - lat1) * Math.PI) / 180;
      const dLon = ((lon2 - lon1) * Math.PI) / 180;
      const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos((lat1 * Math.PI) / 180) *
          Math.cos((lat2 * Math.PI) / 180) *
          Math.sin(dLon / 2) *
          Math.sin(dLon / 2);
      const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      const meters = R * c;
      const km = meters / 1000;
      const miles = meters / 1609.34;
      return { meters, km, miles };
    },
    [],
  );

  // Calculate total distance from coordinates array
  const calculateTotalDistance = useCallback(
    (
      coordinates: Array<{ latitude: number; longitude: number }>,
    ): { meters: number; miles: number; km: number } => {
      if (coordinates.length < 2) {
        return { meters: 0, miles: 0, km: 0 };
      }

      let totalMeters = 0;
      for (let i = 1; i < coordinates.length; i++) {
        const prev = coordinates[i - 1];
        const curr = coordinates[i];
        const dist = calculateDistance(
          prev.latitude,
          prev.longitude,
          curr.latitude,
          curr.longitude,
        );
        totalMeters += dist.meters;
      }

      return {
        meters: totalMeters,
        km: totalMeters / 1000,
        miles: totalMeters / 1609.34,
      };
    },
    [calculateDistance],
  );

  // Load trip history from storage
  const loadTripHistory = useCallback(async () => {
    try {
      const data = await AsyncStorage.getItem(TRIP_HISTORY_KEY);
      if (data) {
        const trips: CompletedTrip[] = JSON.parse(data);
        setTripHistory(trips);
      }
    } catch (error) {
      console.error('[Trip History] Error loading:', error);
    }
  }, []);

  // Save trip to history
  const saveTripToHistory = useCallback(async (trip: CompletedTrip) => {
    try {
      // Get current trips from storage first to ensure we have the latest
      const existingData = await AsyncStorage.getItem(TRIP_HISTORY_KEY);
      const existingTrips: CompletedTrip[] = existingData
        ? JSON.parse(existingData)
        : [];

      // Add new trip
      const updatedTrips = [...existingTrips, trip];

      // Save to storage
      await AsyncStorage.setItem(
        TRIP_HISTORY_KEY,
        JSON.stringify(updatedTrips),
      );

      // Update state immediately so UI reflects the change
      setTripHistory(updatedTrips);
    } catch (error) {
      console.error('[Trip History] Error saving:', error);
    }
  }, []);

  // Save active trip state to storage
  const saveActiveTripState = useCallback(
    async (
      updatedCoordinates?: Array<{ latitude: number; longitude: number }>,
    ) => {
      try {
        if (isTripActive && tripStartTime) {
          const tripState = {
            isTripActive: true,
            tripStartTime,
            trackingMode,
            isAutoTripStarted,
            tripStartLocation,
            tripRouteCoordinates: updatedCoordinates || tripRouteCoordinates,
          };
          await AsyncStorage.setItem(
            ACTIVE_TRIP_KEY,
            JSON.stringify(tripState),
          );
        } else {
          // Clear active trip state if no active trip
          await AsyncStorage.removeItem(ACTIVE_TRIP_KEY);
        }
      } catch (error) {
        console.error('[Trip State] Error saving:', error);
      }
    },
    [
      isTripActive,
      tripStartTime,
      trackingMode,
      isAutoTripStarted,
      tripStartLocation,
      tripRouteCoordinates,
    ],
  );

  // Restore active trip state from storage
  const restoreActiveTripState = useCallback(async () => {
    // Throttle: Only allow restore once per 5 seconds to prevent infinite loops
    const now = Date.now();
    if (now - lastRestoreTimeRef.current < 5000) {
      // Silently throttle - don't log to prevent spam
      return;
    }
    lastRestoreTimeRef.current = now;

    try {
      const data = await AsyncStorage.getItem(ACTIVE_TRIP_KEY);
      if (data) {
        const tripState = JSON.parse(data);

        // Check if trip was stopped by headless task (has tripEndTime but isTripActive is false)
        if (
          !tripState.isTripActive &&
          tripState.tripEndTime &&
          tripState.tripStartTime
        ) {
          // Trip was stopped while app was killed - save it to history
          try {
            // Restore trip data to save it
            setTripStartTime(tripState.tripStartTime);
            if (tripState.tripStartLocation) {
              setTripStartLocation(tripState.tripStartLocation);
            }
            if (
              tripState.tripRouteCoordinates &&
              tripState.tripRouteCoordinates.length > 0
            ) {
              setTripRouteCoordinates(tripState.tripRouteCoordinates);
            }

            // Calculate distance and save to history
            const distance = calculateTotalDistance(
              tripState.tripRouteCoordinates || [],
            );
            const completedTrip: CompletedTrip = {
              id: `trip_${tripState.tripStartTime}`,
              title: `Auto Trip - ${new Date(
                tripState.tripStartTime,
              ).toLocaleDateString()}`,
              mode: (tripState.trackingMode || 'auto') as 'auto' | 'manual',
              startTime: tripState.tripStartTime,
              endTime: tripState.tripEndTime,
              distanceMeters: distance.meters,
              distanceKm: distance.km,
              distanceMiles: distance.miles,
              coordinates: tripState.tripRouteCoordinates || [],
              startLocation: tripState.tripStartLocation || {
                latitude: 0,
                longitude: 0,
              },
              endLocation:
                tripState.tripRouteCoordinates &&
                tripState.tripRouteCoordinates.length > 0
                  ? {
                      latitude:
                        tripState.tripRouteCoordinates[
                          tripState.tripRouteCoordinates.length - 1
                        ].latitude,
                      longitude:
                        tripState.tripRouteCoordinates[
                          tripState.tripRouteCoordinates.length - 1
                        ].longitude,
                    }
                  : {
                      latitude: 0,
                      longitude: 0,
                    },
            };

            await saveTripToHistory(completedTrip);

            // Clear the active trip state and update UI
            await AsyncStorage.removeItem(ACTIVE_TRIP_KEY);
            setIsTripActive(false);
            setTripStartTime(null);
            setTripRouteCoordinates([]);
            setTripStartLocation(null);
            setIsAutoTripStarted(false);

            // Update refs
            tripStateRef.current = {
              ...tripStateRef.current,
              isTripActive: false,
              tripStartTime: null,
              isAutoTripStarted: false,
            };
          } catch (error) {
            console.error(
              '[Trip State] Error saving trip from headless task:',
              error,
            );
            // Clear the state anyway
            await AsyncStorage.removeItem(ACTIVE_TRIP_KEY);
            setIsTripActive(false);
            setTripStartTime(null);
            setTripRouteCoordinates([]);
            setTripStartLocation(null);
            setIsAutoTripStarted(false);
          }
        } else if (tripState.isTripActive && tripState.tripStartTime) {
          // Check if trip is still valid (not too old - e.g., not more than 24 hours)
          const tripAge = Date.now() - tripState.tripStartTime;
          const maxTripAge = 24 * 60 * 60 * 1000; // 24 hours

          if (tripAge > maxTripAge) {
            console.log('[Trip State] Trip is too old, clearing state');
            await AsyncStorage.removeItem(ACTIVE_TRIP_KEY);
            return;
          }

          setIsTripActive(true);
          setTripStartTime(tripState.tripStartTime);
          setTrackingMode(tripState.trackingMode || 'manual');
          setIsAutoTripStarted(tripState.isAutoTripStarted || false);
          if (tripState.tripStartLocation) {
            setTripStartLocation(tripState.tripStartLocation);
          }
          if (
            tripState.tripRouteCoordinates &&
            tripState.tripRouteCoordinates.length > 0
          ) {
            setTripRouteCoordinates(tripState.tripRouteCoordinates);
          }

          // Update ref with restored trip state
          tripStateRef.current = {
            isTripActive: true,
            tripStartTime: tripState.tripStartTime,
            trackingMode: tripState.trackingMode || 'manual',
            isAutoTripStarted: tripState.isAutoTripStarted || false,
            tripStartLocation: tripState.tripStartLocation || null,
          };

          // For auto trips: When app is restored, the first location update will
          // trigger stationary detection via onLocation callback's fallback detection.
          // This ensures auto-stop works even if the app was killed/backgrounded.
          if (tripState.trackingMode === 'auto') {
            console.log(
              '[Trip State] Auto trip restored - stationary detection will trigger on next location update',
            );
          }

          console.log(
            '[Trip State] Restored active trip from',
            new Date(tripState.tripStartTime).toLocaleString(),
            'with',
            tripState.tripRouteCoordinates?.length || 0,
            'coordinates',
          );
        } else {
          console.log('[Trip State] Trip state found but invalid, clearing');
          await AsyncStorage.removeItem(ACTIVE_TRIP_KEY);
        }
      } else {
        console.log('[Trip State] No saved trip state found');
      }

      // Restore tracking mode (even if no active trip)
      try {
        const savedMode = await AsyncStorage.getItem(TRACKING_MODE_KEY);
        if (savedMode && (savedMode === 'auto' || savedMode === 'manual')) {
          setTrackingMode(savedMode as TrackingMode);
          tripStateRef.current.trackingMode = savedMode as TrackingMode;
          console.log('[Tracking Mode] Restored mode:', savedMode);
        } else {
          // Default to 'auto' if no saved mode
          setTrackingMode('auto');
          tripStateRef.current.trackingMode = 'auto';
          await AsyncStorage.setItem(TRACKING_MODE_KEY, 'auto');
          console.log('[Tracking Mode] Using default mode: auto');
        }
      } catch (error) {
        console.error('[Tracking Mode] Error restoring:', error);
        // Default to 'auto' on error
        setTrackingMode('auto');
        tripStateRef.current.trackingMode = 'auto';
      }

      const restoredMode = tripStateRef.current.trackingMode;
      const hasActiveTrip = tripStateRef.current.isTripActive;

      if (restoredMode === 'auto' && !hasActiveTrip) {
        // Only check for missed trips if we're in auto mode and don't have an active trip
        // Throttle this check to prevent excessive calls
        const checkTime = Date.now();
        if (checkTime - lastRestoreTimeRef.current > 10000) {
          // Only check every 10 seconds
          console.log(
            '[Auto Start] App restored in auto mode - checking for missed trips...',
          );

          setTimeout(async () => {
            try {
              // Get current position to check speed
              const location = await BackgroundGeolocation.getCurrentPosition({
                timeout: 30,
                maximumAge: 30000, // Accept location up to 30 seconds old for iOS fallback
              });

              console.log(
                '[Auto Start] Got current location after restore, checking speed...',
                'Speed:',
                (location.coords.speed || 0) * 2.23694,
                'mph',
              );

              // Use ref to get latest function (avoids stale closure)
              const latestCheckAutoStart = checkAutoStartRef.current;
              if (latestCheckAutoStart) {
                latestCheckAutoStart(
                  location.coords.speed,
                  location.coords.accuracy,
                  location.coords.latitude,
                  location.coords.longitude,
                );
              }

              // iOS-specific: Check if we should retroactively start a trip
              // This handles the case where headless task didn't execute on iOS
              if (location.coords.speed) {
                const speedMph = (location.coords.speed || 0) * 2.23694;
                if (speedMph >= 5) {
                  console.log(
                    '[Auto Start] iOS Fallback: Speed >= 5 mph detected after restore.',
                    'This suggests a trip should have started while app was killed.',
                    'Auto-start will be triggered by checkAutoStart above.',
                  );
                }
              }
            } catch (error) {
              console.error(
                '[Auto Start] Error getting current position after restore:',
                error,
              );
              // Location will be checked on next onLocation callback anyway
            }
          }, 2000); // Wait 2 seconds for BackgroundGeolocation to be ready (iOS needs more time)
        }
      }
    } catch (error) {
      console.error('[Trip State] Error restoring:', error);
    }
  }, [calculateTotalDistance, saveTripToHistory]); // Added dependencies for headless task trip saving

  // Save coordinates to local storage
  const saveCoordinateToStorage = useCallback(
    async (coordinate: TripCoordinate) => {
      try {
        const existingData = await AsyncStorage.getItem(STORAGE_KEY);
        const coordinates: TripCoordinate[] = existingData
          ? JSON.parse(existingData)
          : [];
        coordinates.push(coordinate);
        await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(coordinates));
        console.log('[Storage] Saved coordinate, total:', coordinates.length);
      } catch (error) {
        console.error('[Storage] Error saving coordinate:', error);
      }
    },
    [],
  );

  // Sync stored coordinates to API
  // const syncCoordinatesToAPI = useCallback(async () => {
  //   try {
  //     const data = await AsyncStorage.getItem(STORAGE_KEY);
  //     if (!data) return;

  //     const coordinates: TripCoordinate[] = JSON.parse(data);
  //     if (coordinates.length === 0) return;

  //     // TODO: Replace with your actual API endpoint
  //     const API_ENDPOINT = 'https://your-api-endpoint.com/trips/sync';

  //     const response = await fetch(API_ENDPOINT, {
  //       method: 'POST',
  //       headers: {
  //         'Content-Type': 'application/json',
  //       },
  //       body: JSON.stringify({ coordinates }),
  //     });

  //     if (response.ok) {
  //       // Clear stored coordinates after successful sync
  //       await AsyncStorage.removeItem(STORAGE_KEY);
  //       console.log(
  //         '[Sync] Successfully synced',
  //         coordinates.length,
  //         'coordinates',
  //       );
  //     } else {
  //       console.error('[Sync] API error:', response.status);
  //     }
  //   } catch (error) {
  //     console.error('[Sync] Error syncing coordinates:', error);
  //   }
  // }, []);

  // Start a trip
  const startTrip = useCallback(async () => {
    // Check and request permissions first
    try {
      const permissionStatus = await BackgroundGeolocation.requestPermission();
      console.log('[Start Trip] Permission status:', permissionStatus);

      if (
        permissionStatus !==
          BackgroundGeolocation.AUTHORIZATION_STATUS_ALWAYS &&
        permissionStatus !==
          BackgroundGeolocation.AUTHORIZATION_STATUS_WHEN_IN_USE
      ) {
        Alert.alert(
          'Location Permission Required',
          'Please grant location permission to start a trip. You can enable it in Settings.',
          [{ text: 'OK' }],
        );
        return;
      }
    } catch (error) {
      console.error('[Start Trip] Permission error:', error);
      // Continue anyway - BackgroundGeolocation.start() will handle it
    }

    // Ensure tracking is enabled
    try {
      const state = await BackgroundGeolocation.getState();
      console.log('[Start Trip] BackgroundGeolocation state:', {
        enabled: state.enabled,
        trackingMode: state.trackingMode,
      });
      if (!state.enabled) {
        await BackgroundGeolocation.start();
        console.log('[Start Trip] BackgroundGeolocation started');
      } else {
        console.log('[Start Trip] BackgroundGeolocation already enabled');
      }
    } catch (error) {
      console.error(
        '[Start Trip] Error starting BackgroundGeolocation:',
        error,
      );
      Alert.alert(
        'Error',
        'Failed to start location tracking. Please check your location permissions.',
        [{ text: 'OK' }],
      );
      return;
    }

    setIsTripActive(true);
    const startTime = Date.now();
    setTripStartTime(startTime);

    // Preserve isAutoTripStarted if it was already set (for auto trips)
    // Only reset it if it's a manual trip
    const shouldBeAutoTrip =
      trackingMode === 'auto' && tripStateRef.current.isAutoTripStarted;
    if (!shouldBeAutoTrip) {
      setIsAutoTripStarted(false);
    }

    // Set start location from current location if available
    const startLocation = currentLocation
      ? {
          latitude: currentLocation.latitude,
          longitude: currentLocation.longitude,
        }
      : null;

    // Clear previous route and reset start/end locations
    // For manual trips, always add start location as first coordinate to ensure distance calculation works
    // For auto trips, also add start location to ensure we have at least one coordinate
    const initialCoordinates = startLocation ? [startLocation] : [];
    if (startLocation && trackingMode === 'manual') {
      setTripRouteCoordinates(initialCoordinates);
      lastCoordinateUpdateTimeRef.current = startTime;
    } else {
      setTripRouteCoordinates(initialCoordinates);
      lastCoordinateUpdateTimeRef.current = startTime;
    }

    if (startLocation) {
      setTripStartLocation(startLocation);
    }

    // Update ref with current trip state
    tripStateRef.current = {
      isTripActive: true,
      tripStartTime: startTime,
      trackingMode: trackingMode,
      isAutoTripStarted: shouldBeAutoTrip,
      tripStartLocation: startLocation,
    };

    // Save trip state immediately (include initial coordinate so it's not lost)
    setTimeout(async () => {
      try {
        const tripState = {
          isTripActive: true,
          tripStartTime: startTime,
          trackingMode: trackingMode,
          isAutoTripStarted: shouldBeAutoTrip,
          tripStartLocation: startLocation,
          tripRouteCoordinates: initialCoordinates, // Include start location coordinate
        };
        await AsyncStorage.setItem(ACTIVE_TRIP_KEY, JSON.stringify(tripState));
        console.log(
          '[Trip State] Saved trip start state',
          shouldBeAutoTrip ? '(Auto trip)' : '(Manual trip)',
          'with',
          initialCoordinates.length,
          'initial coordinate(s)',
        );
      } catch (error) {
        console.error('[Trip State] Error saving trip start:', error);
      }
    }, 100);

    console.log('[Trip] Started at', new Date().toISOString());
  }, [currentLocation, trackingMode]);

  // Stop a trip
  const stopTrip = useCallback(async () => {
    const endTime = Date.now();
    const endLocation = currentLocation
      ? {
          latitude: currentLocation.latitude,
          longitude: currentLocation.longitude,
        }
      : tripRouteCoordinates.length > 0
      ? tripRouteCoordinates[tripRouteCoordinates.length - 1]
      : tripStartLocation || null;

    console.log('[Stop Trip] Data check:', {
      tripStartTime: !!tripStartTime,
      tripRouteCoordinatesCount: tripRouteCoordinates.length,
      tripStartLocation: !!tripStartLocation,
      endLocation: !!endLocation,
    });

    // Save trip even with minimal data
    if (tripStartTime) {
      // For manual trips, ensure we have at least start and end coordinates for distance calculation
      let coordinatesForDistance = tripRouteCoordinates;
      if (trackingMode === 'manual' && endLocation) {
        // Check if end location is already the last coordinate
        const lastCoord =
          tripRouteCoordinates.length > 0
            ? tripRouteCoordinates[tripRouteCoordinates.length - 1]
            : null;

        // If end location is different from last coordinate, add it
        if (
          !lastCoord ||
          lastCoord.latitude !== endLocation.latitude ||
          lastCoord.longitude !== endLocation.longitude
        ) {
          coordinatesForDistance = [...tripRouteCoordinates, endLocation];
        }

        // If no coordinates collected, use start and end locations
        if (tripRouteCoordinates.length === 0 && tripStartLocation) {
          coordinatesForDistance = [tripStartLocation, endLocation];
        }
      }

      const distance =
        coordinatesForDistance.length > 1
          ? calculateTotalDistance(coordinatesForDistance)
          : { meters: 0, miles: 0, km: 0 };

      // Use ref to get current tracking mode (more reliable)
      const currentMode = tripStateRef.current.trackingMode || trackingMode;

      const tripTitle = `Trip ${new Date(
        tripStartTime,
      ).toLocaleDateString()} ${new Date(tripStartTime).toLocaleTimeString()}`;

      const completedTrip: CompletedTrip = {
        id: `trip_${tripStartTime}_${endTime}`,
        title: tripTitle,
        mode: currentMode, // Use current mode from ref
        startTime: tripStartTime,
        endTime: endTime,
        distanceMeters: distance.meters,
        distanceMiles: distance.miles,
        distanceKm: distance.km,
        coordinates:
          coordinatesForDistance.length > 0 ? [...coordinatesForDistance] : [],
        startLocation: tripStartLocation ||
          endLocation || { latitude: 0, longitude: 0 },
        endLocation: endLocation ||
          tripStartLocation || { latitude: 0, longitude: 0 },
      };

      console.log('[Stop Trip] Saving trip to history:', {
        id: completedTrip.id,
        mode: completedTrip.mode,
        isAutoTrip: tripStateRef.current.isAutoTripStarted,
        distance: distance.meters,
        coordinatesCount: completedTrip.coordinates.length,
      });
      await saveTripToHistory(completedTrip);
      console.log('[Stop Trip] Trip saved successfully to history');
    } else {
      console.warn('[Stop Trip] Cannot save trip - no start time');
    }

    setIsTripActive(false);
    setTripStartTime(null);
    setIsAutoTripStarted(false);

    // Update ref to clear trip state
    tripStateRef.current = {
      isTripActive: false,
      tripStartTime: null,
      trackingMode: trackingMode,
      isAutoTripStarted: false,
      tripStartLocation: null,
    };

    // Clear headless stationary timer if exists
    try {
      await AsyncStorage.removeItem('headless_stationary_start');
    } catch {
      // Ignore errors
    }
    // Clear active trip state
    await AsyncStorage.removeItem(ACTIVE_TRIP_KEY);
    console.log('[Trip] Stopped at', new Date().toISOString());
  }, [
    currentLocation,
    tripStartTime,
    tripRouteCoordinates,
    tripStartLocation,
    trackingMode,
    calculateTotalDistance,
    saveTripToHistory,
  ]);

  // Check and handle auto-start based on speed with accuracy validation
  const checkAutoStart = useCallback(
    (
      speedMps: number | undefined,
      accuracy?: number,
      latitude?: number,
      longitude?: number,
    ) => {
      // Use ref to check current state (not stale closure values)
      const currentState = tripStateRef.current;
      if (currentState.trackingMode !== 'auto' || currentState.isTripActive) {
        return;
      }

      // Convert m/s to mph (1 m/s = 2.23694 mph)
      const speedMph = speedMps ? speedMps * 2.23694 : 0;

      // Validate accuracy - only trust speed if GPS accuracy is good
      const accuracyMeters = accuracy || 999; // Default to poor accuracy if not provided
      const isAccuracyGood = accuracyMeters <= MAX_ACCURACY_METERS;

      // Get location from parameter or current location state
      const locLat =
        latitude !== undefined ? latitude : currentLocation?.latitude || 0;
      const locLon =
        longitude !== undefined ? longitude : currentLocation?.longitude || 0;

      console.log(
        '[Auto Start] Checking speed:',
        speedMph.toFixed(2),
        'mph (threshold:',
        AUTO_START_SPEED_MPH,
        'mph), Accuracy:',
        accuracyMeters.toFixed(1),
        'm',
        isAccuracyGood ? '(Good)' : '(Poor - ignoring)',
      );

      // Only process if accuracy is good
      if (!isAccuracyGood) {
        // Clear recent readings if accuracy is poor
        recentSpeedReadingsRef.current = [];
        return;
      }

      // Add current reading to recent readings (keep last 30 seconds to ensure we can get 3 readings at 10s intervals)
      const currentTime = Date.now();
      recentSpeedReadingsRef.current = recentSpeedReadingsRef.current.filter(
        (reading: {
          speedMph: number;
          timestamp: number;
          latitude: number;
          longitude: number;
        }) => currentTime - reading.timestamp < 30000, // Keep last 30 seconds (allows 3 readings at 10s intervals)
      );

      // If speed >= threshold, add to recent readings
      if (speedMph >= AUTO_START_SPEED_MPH) {
        // Track first location when speed >= 5 mph is detected
        if (!autoStartFirstLocationRef.current) {
          autoStartFirstLocationRef.current = {
            latitude: locLat,
            longitude: locLon,
            timestamp: currentTime,
          };
        }

        recentSpeedReadingsRef.current.push({
          speedMph,
          timestamp: currentTime,
          latitude: locLat,
          longitude: locLon,
        });

        console.log(
          '[Auto Start] Speed >= 5 mph detected. Confirmations:',
          recentSpeedReadingsRef.current.length,
          '/',
          AUTO_START_CONFIRMATION_COUNT,
        );

        // Check if we have enough confirmations AND verify actual movement
        if (
          recentSpeedReadingsRef.current.length >=
            AUTO_START_CONFIRMATION_COUNT &&
          !currentState.isAutoTripStarted
        ) {
          // Safety check: autoStartFirstLocationRef must be set
          if (!autoStartFirstLocationRef.current) {
            console.error(
              '[Auto Start] Error: autoStartFirstLocationRef not set despite having readings',
            );
            return; // Skip this check, will retry on next reading
          }

          const firstReading = recentSpeedReadingsRef.current[0];
          const lastReading =
            recentSpeedReadingsRef.current[
              recentSpeedReadingsRef.current.length - 1
            ];
          const duration = lastReading.timestamp - firstReading.timestamp;

          // Calculate distance moved
          const distanceMoved = calculateDistanceBetweenCoords(
            autoStartFirstLocationRef.current.latitude,
            autoStartFirstLocationRef.current.longitude,
            lastReading.latitude,
            lastReading.longitude,
          );

          // Verify: Must have readings over minimum duration AND moved minimum distance
          const hasMinDuration = duration >= AUTO_START_MIN_DURATION_MS;
          const hasMinDistance =
            distanceMoved >= AUTO_START_MIN_DISTANCE_METERS;

          console.log(
            '[Auto Start] Auto-start validation - Duration:',
            duration,
            'ms (min:',
            AUTO_START_MIN_DURATION_MS,
            '), Distance:',
            distanceMoved.toFixed(1),
            'm (min:',
            AUTO_START_MIN_DISTANCE_METERS,
            '), Valid:',
            hasMinDuration && hasMinDistance,
          );

          // Only start if both conditions are met (prevents false starts when stationary)
          if (hasMinDuration && hasMinDistance) {
            console.log(
              '[Auto Start] ✅ Confirmed! Starting auto trip after',
              AUTO_START_CONFIRMATION_COUNT,
              'readings >= 5 mph,',
              duration,
              'ms duration,',
              distanceMoved.toFixed(1),
              'm movement',
            );
            setIsAutoTripStarted(true);
            // Update ref before starting trip
            tripStateRef.current.isAutoTripStarted = true;
            // Clear confirmations after starting
            recentSpeedReadingsRef.current = [];
            autoStartFirstLocationRef.current = null;
            startTrip();
          } else {
            console.log(
              '[Auto Start] Auto-start not confirmed - need more time/distance',
            );
          }
        }
      } else {
        // Speed dropped below threshold - clear confirmations
        recentSpeedReadingsRef.current = [];
        autoStartFirstLocationRef.current = null;
      }
    },
    [startTrip, currentLocation], // Include currentLocation for location fallback
  );

  // Update ref whenever checkAutoStart changes
  useEffect(() => {
    checkAutoStartRef.current = checkAutoStart;
  }, [checkAutoStart]);

  useEffect(() => {
    stopTripRef.current = stopTrip;
  }, [stopTrip]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', nextAppState => {
      console.log(
        '[AppState] Changed from',
        appStateRef.current,
        'to',
        nextAppState,
      );

      if (
        appStateRef.current.match(/inactive|background/) &&
        nextAppState === 'active'
      ) {
        // App came to foreground - check if tracking persisted
        console.log(
          '[AppState] App came to foreground - verifying tracking status...',
        );
        BackgroundGeolocation.getState().then(state => {
          if (state.enabled) {
            console.log(
              '[Background Tracking Verified] Tracking persisted after app was in background!',
            );
            setBackgroundTrackingVerified(true);

            AsyncStorage.setItem(
              'background_tracking_verified',
              Date.now().toString(),
            );
          } else {
            console.warn(
              '[Background Tracking] Tracking was stopped when app went to background',
            );
            setBackgroundTrackingVerified(false);
          }
        });
      } else if (nextAppState.match(/inactive|background/)) {
        // App went to background
        console.log(
          '[AppState] App went to background - tracking should continue...',
        );
      }

      appStateRef.current = nextAppState;
    });

    // Check if tracking was verified previously (after app restart)
    AsyncStorage.getItem('background_tracking_verified').then(timestamp => {
      if (timestamp) {
        const verifiedTime = parseInt(timestamp, 10);
        const timeSince = Date.now() - verifiedTime;
        if (timeSince < 24 * 60 * 60 * 1000) {
          // Within 24 hours
          setBackgroundTrackingVerified(true);
          console.log(
            '[Background Tracking] Previously verified',
            Math.floor(timeSince / 1000),
            'seconds ago',
          );
        }
      }
    });

    return () => subscription.remove();
  }, []);

  // Monitor network connectivity
  useEffect(() => {
    const unsubscribe = NetInfo.addEventListener(state => {
      const wasOffline = !isOnline;
      setIsOnline(state.isConnected ?? false);

      // If we just came online, sync pending coordinates
      if (state.isConnected && wasOffline) {
        console.log('[Network] Connection restored, syncing coordinates...');
        // syncCoordinatesToAPI();
      }
    });

    // Initial network state
    NetInfo.fetch().then(state => {
      setIsOnline(state.isConnected ?? false);
      if (state.isConnected) {
        // syncCoordinatesToAPI();
      }
    });

    return () => unsubscribe();
  }, [isOnline]);

  // Load trip history and restore active trip on mount (only once)
  useEffect(() => {
    // Mark component as mounted
    isMountedRef.current = true;

    if (restoreStateCalledRef.current) {
      return; // Already called, skip
    }
    restoreStateCalledRef.current = true;
    loadTripHistory();
    restoreActiveTripState();

    // Cleanup: Mark as unmounted when component unmounts
    return () => {
      isMountedRef.current = false;
      isInitializedRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []); // Empty deps - only run once on mount

  useEffect(() => {
    // Prevent multiple calls to ready() (React StrictMode in dev can cause double calls)
    if (bgReadyCalledRef.current) {
      console.log(
        '[BackgroundGeolocation] ready() already called, skipping...',
      );
      return;
    }
    bgReadyCalledRef.current = true;

    // Configure BackgroundGeolocation
    BackgroundGeolocation.ready(
      {
        // Geolocation Options
        desiredAccuracy: BackgroundGeolocation.DESIRED_ACCURACY_HIGH,
        distanceFilter: 0,
        locationUpdateInterval: 10000,

        stopTimeout: 5, // Stop tracking after 5 minutes of inactivity

        stopOnTerminate: false,
        startOnBoot: true,

        preventSuspend: true,
        heartbeatInterval: 30, // Reduced from 60 for faster stationary checks (~5 min detection)

        url: undefined,
        debug: __DEV__,
        logLevel: BackgroundGeolocation.LOG_LEVEL_VERBOSE,

        pausesLocationUpdatesAutomatically: false,
        useSignificantChangesOnly: false,

        foregroundService: true,
        notificationTitle: 'Background Location Tracking',
        notificationText: 'Tracking your location in the background',
        enableHeadless: true,
      },
      async state => {
        console.log('[BackgroundGeolocation] ready:', state);
        console.log('[License Status] State:', {
          enabled: state.enabled,
          schedulerEnabled: state.schedulerEnabled,
        });

        // Check license status
        try {
          await BackgroundGeolocation.getState();
          console.log('[License] Service is ready and active');
          setLicenseStatus({ isValid: true, message: 'Active' });
        } catch (error: any) {
          console.error('[License] Error:', error);
          // Check if error is license-related
          const errorMessage = error?.message || String(error);
          if (
            errorMessage.toLowerCase().includes('license') ||
            errorMessage.toLowerCase().includes('unauthorized') ||
            errorMessage.toLowerCase().includes('invalid')
          ) {
            setLicenseStatus({
              isValid: false,
              message: 'Invalid License',
            });
          } else {
            // Other errors might not be license-related, assume valid
            setLicenseStatus({ isValid: true, message: 'Active' });
          }
        }

        // Request permissions before starting
        try {
          const permissionStatus =
            await BackgroundGeolocation.requestPermission();
          console.log('[Permission] Status:', permissionStatus);

          if (
            permissionStatus ===
              BackgroundGeolocation.AUTHORIZATION_STATUS_ALWAYS ||
            permissionStatus ===
              BackgroundGeolocation.AUTHORIZATION_STATUS_WHEN_IN_USE
          ) {
            console.log('[Permission] Granted, starting tracking...');

            // Mark as initialized after permissions are granted
            // Use a small delay to ensure component is fully ready before processing location updates
            setTimeout(() => {
              isInitializedRef.current = true;
              console.log(
                '[Permission] Component initialized and ready for location updates',
              );
              // Automatically fetch current position when app loads/restores
              getCurrentPosition().catch(error => {
                console.error('[Auto Get Position] Error:', error);
              });
            }, 200);

            // Auto-start tracking if not already enabled
            if (!state.enabled) {
              await BackgroundGeolocation.start();
              console.log('[BackgroundGeolocation] Started successfully');
            }
          } else {
            console.warn('[Permission] Not granted:', permissionStatus);
            // Show alert to user
            Alert.alert(
              'Location Permission Required',
              'Please grant location permission to use this app. You can enable it in Settings.',
              [{ text: 'OK' }],
            );
          }
        } catch (error) {
          console.error('[Permission] Error requesting:', error);
          // Mark as initialized even on error (to prevent blocking location updates)
          setTimeout(() => {
            isInitializedRef.current = true;
            console.log('[Permission] Component initialized after error');
            // Try to get current position even if permission request had an error
            getCurrentPosition().catch(err => {
              console.error('[Auto Get Position] Error:', err);
            });
          }, 200);

          // Try to start anyway - BackgroundGeolocation will handle permission request
          if (!state.enabled) {
            try {
              await BackgroundGeolocation.start();
            } catch (startError) {
              console.error(
                '[BackgroundGeolocation] Error starting:',
                startError,
              );
            }
          }
        }

        // Restore active trip after tracking is ready (only if not already called)
        // Note: restoreActiveTripState is already called on mount, so this is a fallback
        if (!restoreStateCalledRef.current) {
          setTimeout(() => {
            restoreActiveTripState();
          }, 500);
        }
      },
    );

    // Listen to location updates
    const onLocation = BackgroundGeolocation.onLocation(location => {
      // Debug: Always log when callback is called (even if we skip processing)
      console.log('[Location] ⚡ onLocation callback fired!', {
        hasLocation: !!location,
        hasCoords: !!(location && location.coords),
        isMounted: isMountedRef.current,
        isInitialized: isInitializedRef.current,
      });

      // Guard: Only process location updates if component is mounted and initialized
      if (!isMountedRef.current || !isInitializedRef.current) {
        console.log(
          '[Location] Skipping location update - component not ready',
          {
            isMounted: isMountedRef.current,
            isInitialized: isInitializedRef.current,
          },
        );
        return;
      }

      try {
        // Validate location data
        if (!location || !location.coords) {
          console.warn('[Location] Invalid location data received');
          return;
        }

        console.log('[Location]', location);
        const updateTime = Date.now();
        const newLocation: Location = {
          latitude: location.coords.latitude,
          longitude: location.coords.longitude,
          accuracy: location.coords.accuracy || 0,
          timestamp: new Date(location.timestamp).toLocaleTimeString(),
          speed: location.coords.speed,
          heading: location.coords.heading,
        };
        setCurrentLocation(newLocation);
        setLocationHistory(prev => [newLocation, ...prev].slice(0, 50)); // Keep last 50 locations
        lastLocationTimeRef.current = updateTime;
        setLastLocationUpdateTime(updateTime);

        // Update activity if available in location
        if ((location as any).activity) {
          const activity = (location as any).activity;
          setCurrentActivity({
            type: activity.type || 'unknown',
            confidence: activity.confidence || 0,
          });
        }

        // Verify background tracking - if we get location updates when app is in background, tracking works!
        if (appStateRef.current !== 'active') {
          console.log(
            '[Background Tracking Verified] Location received while app in background!',
          );
          setBackgroundTrackingVerified(true);
          // Save verification timestamp
          AsyncStorage.setItem(
            'background_tracking_verified',
            updateTime.toString(),
          );
        }

        const currentState = tripStateRef.current;
        if (
          currentState.trackingMode === 'auto' &&
          !currentState.isTripActive
        ) {
          const latestCheckAutoStart = checkAutoStartRef.current;
          if (latestCheckAutoStart) {
            latestCheckAutoStart(
              location.coords.speed,
              location.coords.accuracy,
              location.coords.latitude,
              location.coords.longitude,
            );
          }
        }

        const tripState = tripStateRef.current;
        if (tripState.isTripActive && tripState.tripStartTime) {
          const tripCoordinate: TripCoordinate = {
            latitude: location.coords.latitude,
            longitude: location.coords.longitude,
            accuracy: location.coords.accuracy || 0,
            timestamp:
              typeof location.timestamp === 'number'
                ? location.timestamp
                : Date.now(),
            speed: location.coords.speed,
            heading: location.coords.heading,
          };

          setTripRouteCoordinates(prev => {
            const currentTripState = tripStateRef.current;
            const isManualTrip = currentTripState.trackingMode === 'manual';

            // For manual trips: Collect coordinates more frequently (every 5 seconds or 5 meters)
            // This ensures better distance calculation even when moving slowly
            // For auto trips: Use throttling (10 seconds or 10 meters) to reduce battery usage
            const throttleTime = isManualTrip ? 5000 : 10000; // 5s for manual, 10s for auto
            const throttleDistance = isManualTrip ? 5 : 10; // 5m for manual, 10m for auto

            // Add coordinate if:
            // 1. No previous coordinates exist, OR
            // 2. Throttle time has passed, OR
            // 3. Device moved more than throttle distance
            const lastCoord = prev.length > 0 ? prev[prev.length - 1] : null;

            const shouldAddCoord =
              !lastCoord ||
              updateTime - lastCoordinateUpdateTimeRef.current >=
                throttleTime ||
              (lastCoord &&
                calculateDistanceBetweenCoords(
                  lastCoord.latitude,
                  lastCoord.longitude,
                  location.coords.latitude,
                  location.coords.longitude,
                ) > throttleDistance);

            // Only add coordinate if conditions are met
            if (!shouldAddCoord) {
              // Log that coordinate was skipped (for debugging)
              if (prev.length > 0 && prev.length % 5 === 0) {
                // Log every 5th skipped coordinate to avoid spam
                console.log(
                  `[Location] Coordinate skipped (throttle - ${
                    isManualTrip ? 'manual' : 'auto'
                  } mode). Current count:`,
                  prev.length,
                  'Time since last:',
                  updateTime - lastCoordinateUpdateTimeRef.current,
                  'ms',
                  `(threshold: ${throttleTime}ms or ${throttleDistance}m)`,
                );
              }
              // Even if not adding coordinate, check auto-stop if we have enough coordinates
              const latestTripState = tripStateRef.current;
              // IMPORTANT: Verify trip is still active and coordinates belong to current trip
              // Use standard min coordinates for all trips
              const minCoordinatesForStopEarly = MIN_COORDINATES_FOR_STOP;
              if (
                latestTripState.trackingMode === 'auto' &&
                latestTripState.isTripActive &&
                latestTripState.tripStartTime &&
                prev.length >= minCoordinatesForStopEarly
              ) {
                // Validate coordinates belong to current trip (prevent using stale data from previous trips)
                // Check if tripStartTime matches (ensures we're checking coordinates from current trip)
                const coordinatesBelongToCurrentTrip =
                  tripStateRef.current.tripStartTime ===
                  latestTripState.tripStartTime;

                if (!coordinatesBelongToCurrentTrip) {
                  console.log(
                    '[Auto Stop] Trip startTime mismatch, skipping auto-stop check',
                  );
                  return prev; // Don't check auto-stop if coordinates are from different trip
                }
                const rawSpeed = location.coords.speed;
                const speedMps = rawSpeed && rawSpeed >= 0 ? rawSpeed : 0;
                const speedMph = speedMps * 2.23694;

                const speedIsZero =
                  speedMph < STATIONARY_SPEED_MPH ||
                  (rawSpeed !== undefined && rawSpeed < 0);

                // Use standard min coordinates for all trips
                const minCoordinatesForStop = MIN_COORDINATES_FOR_STOP;

                // Calculate coordinates stationary first (needed for vehicleIsStationary calculation)
                const coordinatesStationary = areCoordinatesStationary(
                  prev,
                  minCoordinatesForStop,
                  STATIONARY_RADIUS_METERS,
                );

                // SIMPLIFIED RELIABLE LOGIC: Remove isMoving dependency completely
                // Vehicle is stationary if speed is 0 (or negative) AND coordinates are stationary
                // This is the most reliable indicator - no dependency on isMoving or activity
                // Same logic as headlessTask.js for consistency
                const vehicleIsStationary =
                  (speedIsZero && coordinatesStationary) || // Primary: speed 0 + coords stationary
                  (rawSpeed !== undefined &&
                    rawSpeed < 0 &&
                    coordinatesStationary); // Fallback: invalid speed + coords stationary
                // Auto-stop: vehicle must be stationary (speed 0 AND coordinates stationary)
                const shouldStop = vehicleIsStationary; // vehicleIsStationary already requires both speedIsZero AND coordinatesStationary

                console.log(
                  '[Auto Stop Check] Coords:',
                  prev.length,
                  'Min Required:',
                  minCoordinatesForStop,
                  'Speed:',
                  speedMph.toFixed(2),
                  'mph, Raw Speed:',
                  rawSpeed,
                  'Speed Is Zero:',
                  speedIsZero,
                  'Vehicle Stationary:',
                  vehicleIsStationary,
                  'Coords Stationary:',
                  coordinatesStationary,
                  'Should Stop:',
                  shouldStop,
                );

                if (shouldStop) {
                  console.log(
                    `[Auto Stop] ✅ Trip stopped: ${minCoordinatesForStop} coordinates within 50m, speed=0, stationary`,
                  );
                  // Stop the trip
                  setTimeout(async () => {
                    const latestStopTrip = stopTripRef.current;
                    if (latestStopTrip) {
                      await latestStopTrip();
                    } else {
                      // Fallback: Call stopTrip directly
                      try {
                        await stopTrip();
                      } catch (error) {
                        console.error('[Auto Stop] Error:', error);
                      }
                    }
                  }, 0);
                }
              }
              return prev; // Don't add coordinate, return previous state
            }

            const updated = [
              ...prev,
              {
                latitude: location.coords.latitude,
                longitude: location.coords.longitude,
              },
            ];

            // Update last coordinate update time
            lastCoordinateUpdateTimeRef.current = updateTime;

            // Log coordinate addition for debugging
            console.log(
              '[Location] ✅ Added coordinate. Total:',
              updated.length,
              'Need:',
              MIN_COORDINATES_FOR_STOP,
            );

            const latestTripState = tripStateRef.current;

            // IMPORTANT: Verify trip is still active and coordinates belong to current trip
            if (
              latestTripState.trackingMode === 'auto' &&
              latestTripState.isTripActive &&
              latestTripState.tripStartTime
            ) {
              const rawSpeed = location.coords.speed;
              const speedMps = rawSpeed && rawSpeed >= 0 ? rawSpeed : 0;
              const speedMph = speedMps * 2.23694;

              const speedIsZero =
                speedMph < STATIONARY_SPEED_MPH ||
                (rawSpeed !== undefined && rawSpeed < 0);

              // Use standard min coordinates for all trips
              const minCoordinatesForStopEarly = MIN_COORDINATES_FOR_STOP;
              // Check if we have enough coordinates for auto-stop detection
              const hasEnoughCoordinates =
                updated.length >= minCoordinatesForStopEarly;

              // Validate coordinates belong to current trip (prevent using stale data from previous trips)
              // In App.tsx, we can trust the state since we're in the same process, but still validate
              const coordinatesBelongToCurrentTrip =
                tripStateRef.current.tripStartTime ===
                latestTripState.tripStartTime;

              if (!coordinatesBelongToCurrentTrip) {
                console.log(
                  '[Auto Stop] Trip startTime mismatch, skipping auto-stop check',
                );
                // Continue to add coordinate but don't check auto-stop
              } else if (hasEnoughCoordinates) {
                // Only check auto-stop if coordinates belong to current trip
                // Use standard min coordinates for all trips
                const minCoordinatesForStop = MIN_COORDINATES_FOR_STOP;
                // Calculate coordinates stationary early (needed for vehicleIsStationary calculation)
                const coordinatesStationary = areCoordinatesStationary(
                  updated,
                  minCoordinatesForStop,
                  STATIONARY_RADIUS_METERS,
                );

                // SIMPLIFIED RELIABLE LOGIC: Remove isMoving dependency completely
                // Vehicle is stationary if speed is 0 (or negative) AND coordinates are stationary
                // This is the most reliable indicator - no dependency on isMoving or activity
                const vehicleIsStationary =
                  (speedIsZero && coordinatesStationary) || // Primary: speed 0 + coords stationary
                  (rawSpeed !== undefined &&
                    rawSpeed < 0 &&
                    coordinatesStationary); // Fallback: invalid speed + coords stationary
                // Auto-stop: vehicle must be stationary (speed 0 AND coordinates stationary)
                const shouldStop = vehicleIsStationary; // vehicleIsStationary already requires both speedIsZero AND coordinatesStationary

                console.log(
                  '[Auto Stop Check] Coords:',
                  updated.length,
                  'Min Required:',
                  minCoordinatesForStop,
                  'Speed:',
                  speedMph.toFixed(2),
                  'mph, Raw Speed:',
                  rawSpeed,
                  'Speed Is Zero:',
                  speedIsZero,
                  'Vehicle Stationary:',
                  vehicleIsStationary,
                  'Coords Stationary:',
                  coordinatesStationary,
                  'Should Stop:',
                  shouldStop,
                );

                if (shouldStop) {
                  console.log(
                    `[Auto Stop] ✅ Trip stopped: ${minCoordinatesForStop} coordinates within 50m, speed=0, stationary`,
                  );
                  // Stop the trip
                  setTimeout(async () => {
                    const latestStopTrip = stopTripRef.current;
                    if (latestStopTrip) {
                      await latestStopTrip();
                    } else {
                      // Fallback: Call stopTrip directly
                      try {
                        await stopTrip();
                      } catch (error) {
                        console.error('[Auto Stop] Error:', error);
                      }
                    }
                  }, 0);
                }
              }

              // NOTE: Timer-based detection removed - location-based auto-stop handles this
            }

            setTimeout(async () => {
              try {
                const savedState = tripStateRef.current;

                if (savedState.isTripActive && savedState.tripStartTime) {
                  const stateToSave = {
                    isTripActive: true,
                    tripStartTime: savedState.tripStartTime,
                    trackingMode: savedState.trackingMode,
                    isAutoTripStarted: savedState.isAutoTripStarted,
                    tripStartLocation: savedState.tripStartLocation,
                    tripRouteCoordinates: updated,
                  };
                  await AsyncStorage.setItem(
                    ACTIVE_TRIP_KEY,
                    JSON.stringify(stateToSave),
                  );
                  console.log(
                    '[Trip State] Saved active trip state with',
                    updated.length,
                    'coordinates',
                  );
                }
              } catch (error) {
                console.error(
                  '[Trip State] Error saving in onLocation:',
                  error,
                );
              }
            }, 100);
            return updated;
          });

          // Set start location if not set yet (will be handled by startTrip callback)

          // Save to storage (offline) or sync to API (online)
          if (isOnline) {
            // Try to sync immediately if online
            // For batch sync, we'll still save to storage and sync periodically
            saveCoordinateToStorage(tripCoordinate);
          } else {
            // Save to local storage when offline
            saveCoordinateToStorage(tripCoordinate);
          }
        }
      } catch (error) {
        // Catch any errors in location callback to prevent crashes
        console.error('[Location] Error processing location update:', error);
        // Don't rethrow - prevent app crash
      }
    });

    // Listen to motion changes
    const onMotionChange = BackgroundGeolocation.onMotionChange(event => {
      console.log('[MotionChange]', event);
      // NOTE: Timer-based stationary detection removed - location-based auto-stop in onLocation handles this
    });

    // Listen to activity changes
    const onActivityChange = BackgroundGeolocation.onActivityChange(
      activityChangeEvent => {
        console.log(
          '[ActivityChange]',
          activityChangeEvent.activity,
          activityChangeEvent.confidence,
        );
        setCurrentActivity({
          type: activityChangeEvent.activity || 'unknown',
          confidence: activityChangeEvent.confidence || 0,
        });
      },
    );

    // Listen to provider changes
    const onProviderChange = BackgroundGeolocation.onProviderChange(event => {
      console.log('[ProviderChange]', event);
    });

    // Listen to HTTP errors (which may include license validation failures)
    const onHttp = BackgroundGeolocation.onHttp(response => {
      console.log('[HTTP]', response);
      if (response.status >= 400) {
        const errorText = response.responseText || '';
        if (
          errorText.toLowerCase().includes('license') ||
          errorText.toLowerCase().includes('unauthorized') ||
          response.status === 401 ||
          response.status === 403
        ) {
          // License validation failed
          setLicenseStatus({
            isValid: false,
            message: 'License Invalid',
          });
        }
      }
    });

    // Listen to power save mode changes (which may indicate license issues)
    const onPowerSaveChange = BackgroundGeolocation.onPowerSaveChange(
      isPowerSaveMode => {
        console.log('[PowerSaveChange]', isPowerSaveMode);
        if (isPowerSaveMode) {
        }
      },
    );

    const onHeartbeat = BackgroundGeolocation.onHeartbeat(async event => {
      console.log('[Heartbeat] ⚡ Heartbeat fired! Tracking is active:', {
        hasLocation: !!event.location,
        hasCoords: !!(event.location && event.location.coords),
        timestamp: new Date().toISOString(),
      });
      setBackgroundTrackingVerified(true);
      setLastLocationUpdateTime(Date.now());

      AsyncStorage.setItem(
        'background_tracking_verified',
        Date.now().toString(),
      );

      if (event.location && event.location.coords) {
        const location = event.location;

        // Get trip state from ref first, but also check AsyncStorage as fallback
        // (important for kill mode scenarios where ref might not be updated yet)
        let tripState = tripStateRef.current;
        try {
          const savedState = await AsyncStorage.getItem(ACTIVE_TRIP_KEY);
          if (savedState) {
            const parsed = JSON.parse(savedState);
            // Use AsyncStorage state if ref is empty or if saved state is more recent
            if (
              !tripState?.isTripActive ||
              (parsed.isTripActive && parsed.tripStartTime)
            ) {
              tripState = {
                ...tripState,
                isTripActive: parsed.isTripActive,
                tripStartTime: parsed.tripStartTime,
                trackingMode:
                  parsed.trackingMode || tripState?.trackingMode || 'auto',
                isAutoTripStarted: parsed.isAutoTripStarted || false,
                tripStartLocation:
                  parsed.tripStartLocation || tripState?.tripStartLocation,
              };
            }
          }
        } catch (error) {
          console.error(
            '[Heartbeat] Error reading trip state from AsyncStorage:',
            error,
          );
          // Continue with ref state if AsyncStorage read fails
        }

        // Debug: Log trip state to verify it's being checked
        console.log('[Heartbeat] Trip state check:', {
          isTripActive: tripState?.isTripActive,
          tripStartTime: !!tripState?.tripStartTime,
          trackingMode: tripState?.trackingMode,
          source: tripState?.isTripActive ? 'AsyncStorage/Ref' : 'Ref only',
        });

        // If trip is active, process heartbeat location
        // For auto trips: Check auto-stop
        // For manual trips: Add coordinates (heartbeat helps ensure coordinates are collected)
        if (tripState?.isTripActive && tripState?.tripStartTime) {
          const isManualTrip = tripState.trackingMode === 'manual';
          // Use ref to get latest coordinates (more reliable than state)
          // Also read from AsyncStorage to ensure we have the latest
          let currentCoords = tripRouteCoordinates;
          try {
            const savedState = await AsyncStorage.getItem(ACTIVE_TRIP_KEY);
            if (savedState) {
              const parsed = JSON.parse(savedState);
              if (
                parsed.isTripActive &&
                parsed.tripStartTime === tripState.tripStartTime
              ) {
                currentCoords =
                  parsed.tripRouteCoordinates || tripRouteCoordinates;
              }
            }
          } catch (error) {
            console.error('[Heartbeat] Error reading saved state:', error);
          }

          const updatedCoords = [
            ...currentCoords,
            {
              latitude: location.coords.latitude,
              longitude: location.coords.longitude,
            },
          ];

          console.log(
            '[Heartbeat] Added coordinate. Total:',
            updatedCoords.length,
            'Need:',
            MIN_COORDINATES_FOR_STOP,
          );

          // Check auto-stop with heartbeat location data
          const rawSpeed = location.coords.speed;
          const speedMps = rawSpeed && rawSpeed >= 0 ? rawSpeed : 0;
          const speedMph = speedMps * 2.23694;
          const speedIsZero =
            speedMph < STATIONARY_SPEED_MPH ||
            (rawSpeed !== undefined && rawSpeed < 0);

          // Use standard min coordinates for all trips
          const minCoordinatesForStopEarly = MIN_COORDINATES_FOR_STOP;
          const hasEnoughCoordinates =
            updatedCoords.length >= minCoordinatesForStopEarly;

          // Calculate coordinates stationary early (needed for vehicleIsStationary calculation)
          const coordinatesStationary = hasEnoughCoordinates
            ? areCoordinatesStationary(
                updatedCoords,
                minCoordinatesForStopEarly,
                STATIONARY_RADIUS_METERS,
              )
            : false;

          // SIMPLIFIED RELIABLE LOGIC: Remove isMoving dependency completely (same as headlessTask.js)
          // Vehicle is stationary if speed is 0 (or negative) AND coordinates are stationary
          // This is the most reliable indicator - no dependency on isMoving or activity
          const vehicleIsStationary =
            (speedIsZero && coordinatesStationary) || // Primary: speed 0 + coords stationary
            (rawSpeed !== undefined && rawSpeed < 0 && coordinatesStationary); // Fallback: invalid speed + coords stationary

          // For manual trips: Always add coordinates (no auto-stop check)
          // For auto trips: Check auto-stop if we have enough coordinates
          if (isManualTrip) {
            // Manual trip: Just add coordinates, no auto-stop
            console.log(
              '[Heartbeat] Manual trip - Adding coordinate. Current count:',
              currentCoords.length,
              'New count:',
              updatedCoords.length,
            );
            setTripRouteCoordinates(updatedCoords);
            // Save to AsyncStorage
            try {
              const stateToSave = {
                ...tripState,
                tripRouteCoordinates: updatedCoords,
              };
              await AsyncStorage.setItem(
                ACTIVE_TRIP_KEY,
                JSON.stringify(stateToSave),
              );
              console.log(
                '[Heartbeat] Manual trip - Saved coordinate to AsyncStorage. Total:',
                updatedCoords.length,
              );
            } catch (error) {
              console.error('[Heartbeat] Error saving state:', error);
            }
          } else {
            // Auto trip: Check auto-stop if we have enough coordinates
            if (hasEnoughCoordinates) {
              // Validate coordinates belong to current trip
              const coordinatesBelongToCurrentTrip =
                tripStateRef.current.tripStartTime === tripState.tripStartTime;

              if (!coordinatesBelongToCurrentTrip) {
                console.log(
                  '[Auto Stop] Heartbeat - Trip startTime mismatch, skipping auto-stop check',
                );
                // Continue to add coordinate but don't check auto-stop
                setTripRouteCoordinates(updatedCoords);
                return;
              }

              // Auto-stop: vehicle must be stationary (speed 0 AND coordinates stationary)
              const shouldStop = vehicleIsStationary;

              if (shouldStop) {
                console.log(
                  `[Auto Stop] ✅ Trip stopped: ${minCoordinatesForStopEarly} coordinates within 50m, speed=0, stationary`,
                );
                // Add coordinate first, then stop trip
                setTripRouteCoordinates(updatedCoords);
                // Stop the trip
                setTimeout(async () => {
                  const latestStopTrip = stopTripRef.current;
                  if (latestStopTrip) {
                    await latestStopTrip();
                  } else {
                    try {
                      await stopTrip();
                    } catch (error) {
                      console.error('[Auto Stop] Error:', error);
                    }
                  }
                }, 0);
              } else {
                // Not stopping yet - add the coordinate
                setTripRouteCoordinates(updatedCoords);
                // Save to AsyncStorage for headless mode
                try {
                  const stateToSave = {
                    ...tripState,
                    tripRouteCoordinates: updatedCoords,
                  };
                  await AsyncStorage.setItem(
                    ACTIVE_TRIP_KEY,
                    JSON.stringify(stateToSave),
                  );
                } catch (error) {
                  console.error('[Heartbeat] Error saving coordinates:', error);
                }
              }
            } else {
              // Not enough coordinates yet - add coordinate from heartbeat
              setTripRouteCoordinates(updatedCoords);
              // Save to AsyncStorage for headless mode
              try {
                const stateToSave = {
                  ...tripState,
                  tripRouteCoordinates: updatedCoords,
                };
                await AsyncStorage.setItem(
                  ACTIVE_TRIP_KEY,
                  JSON.stringify(stateToSave),
                );
                console.log(
                  '[Heartbeat] Saved coordinate. Total:',
                  updatedCoords.length,
                  'Need:',
                  minCoordinatesForStopEarly,
                );
              } catch (error) {
                console.error('[Heartbeat] Error saving coordinates:', error);
              }
            }
          }
        }
      }
    });

    // Cleanup
    return () => {
      onLocation.remove();
      onMotionChange.remove();
      onActivityChange.remove();
      onProviderChange.remove();
      onHttp.remove();
      onPowerSaveChange.remove();
      onHeartbeat.remove();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    trackingMode,
    isTripActive,
    isOnline,
    checkAutoStart,

    tripStartTime,
    saveCoordinateToStorage,
    saveActiveTripState,
    // restoreActiveTripState removed from deps - it's only called on mount
  ]);

  // Periodic sync when online
  // useEffect(() => {
  //   if (!isOnline) return;

  //   const syncInterval = setInterval(() => {
  //     syncCoordinatesToAPI();
  //   }, 60000); // Sync every minute when online

  //   return () => clearInterval(syncInterval);
  // }, [isOnline, syncCoordinatesToAPI]);

  // NOTE: Stationary countdown useEffect removed - using location-based auto-stop instead

  // Sync active trip data for display in trip history
  useEffect(() => {
    if (isTripActive && tripStartTime && tripStartLocation) {
      setActiveTripData({
        startTime: tripStartTime,
        mode: trackingMode,
        coordinates: tripRouteCoordinates,
        startLocation: tripStartLocation,
      });
    } else {
      setActiveTripData(null);
    }
  }, [
    isTripActive,
    tripStartTime,
    tripStartLocation,
    trackingMode,
    tripRouteCoordinates,
  ]);

  // Also check AsyncStorage for active trips (for kill mode scenarios)
  useEffect(() => {
    const checkActiveTrip = async () => {
      try {
        const data = await AsyncStorage.getItem(ACTIVE_TRIP_KEY);
        if (data) {
          const tripState = JSON.parse(data);
          if (tripState.isTripActive && tripState.tripStartTime) {
            setActiveTripData({
              startTime: tripState.tripStartTime,
              mode: (tripState.trackingMode || 'auto') as 'auto' | 'manual',
              coordinates: tripState.tripRouteCoordinates || [],
              startLocation: tripState.tripStartLocation || {
                latitude: 0,
                longitude: 0,
              },
            });
          } else if (!tripState.isTripActive) {
            // Trip was stopped, clear active trip data
            setActiveTripData(null);
          }
        } else {
          setActiveTripData(null);
        }
      } catch (error) {
        console.error('[Active Trip] Error checking:', error);
      }
    };
    checkActiveTrip();
    // Check every 5 seconds for active trips and update coordinates
    const interval = setInterval(checkActiveTrip, 5000);
    return () => clearInterval(interval);
  }, []);

  // Force re-render every second to update active trip duration
  const [, setUpdateTrigger] = useState(0);
  useEffect(() => {
    if (activeTripData) {
      const interval = setInterval(() => {
        setUpdateTrigger(prev => prev + 1);
      }, 1000);
      return () => clearInterval(interval);
    }
  }, [activeTripData]);

  // Detect and display incomplete/stuck trips
  useEffect(() => {
    const checkIncompleteTrips = async () => {
      try {
        const data = await AsyncStorage.getItem(ACTIVE_TRIP_KEY);
        if (data) {
          const tripState = JSON.parse(data);
          // Check if trip is stuck (active but no recent updates, or very old)
          if (tripState.isTripActive && tripState.tripStartTime) {
            const tripAge = Date.now() - tripState.tripStartTime;
            const lastUpdate =
              tripState.lastUpdateTime || tripState.tripStartTime;
            const timeSinceUpdate = Date.now() - lastUpdate;

            // Consider trip stuck if:
            // 1. Trip is older than 1 hour AND no updates in last 30 minutes, OR
            // 2. Trip is older than 24 hours (definitely stuck)
            const isStuck =
              (tripAge > 3600000 && timeSinceUpdate > 1800000) || // 1 hour old, 30 min no update
              tripAge > 86400000; // 24 hours old

            if (isStuck && !activeTripData) {
              // This is a stuck trip that's not currently active in UI
              const incompleteTrip: IncompleteTrip = {
                id: `incomplete_${tripState.tripStartTime}`,
                startTime: tripState.tripStartTime,
                mode: (tripState.trackingMode || 'auto') as 'auto' | 'manual',
                coordinates: tripState.tripRouteCoordinates || [],
                startLocation: tripState.tripStartLocation || {
                  latitude: 0,
                  longitude: 0,
                },
                lastUpdateTime: lastUpdate,
              };

              setIncompleteTrips(prev => {
                // Check if this trip already exists
                const exists = prev.find(t => t.id === incompleteTrip.id);
                if (exists) {
                  return prev.map(t =>
                    t.id === incompleteTrip.id ? incompleteTrip : t,
                  );
                }
                return [...prev, incompleteTrip];
              });
            } else if (!isStuck) {
              // Trip is not stuck, remove from incomplete list if present
              setIncompleteTrips(prev =>
                prev.filter(
                  t => t.id !== `incomplete_${tripState.tripStartTime}`,
                ),
              );
            }
          } else {
            // No active trip, clear incomplete trips
            setIncompleteTrips([]);
          }
        } else {
          // No trip data, clear incomplete trips
          setIncompleteTrips([]);
        }
      } catch (error) {
        console.error('[Incomplete Trips] Error checking:', error);
      }
    };

    checkIncompleteTrips();
    // Check every 30 seconds for stuck trips
    const interval = setInterval(checkIncompleteTrips, 30000);
    return () => clearInterval(interval);
  }, [activeTripData]);

  // Handle manual trip start/stop
  const handleTripControl = async () => {
    if (trackingMode === 'manual') {
      if (isTripActive) {
        await stopTrip();
      } else {
        await startTrip();
      }
    } else if (trackingMode === 'auto' && isAutoTripStarted) {
      // In auto mode, allow manual stop
      await stopTrip();
    }
  };

  // Change tracking mode
  const changeMode = async (mode: TrackingMode) => {
    if (isTripActive) {
      Alert.alert(
        'Stop Trip First',
        'Please stop the current trip before changing modes.',
      );
      return;
    }
    setTrackingMode(mode);
    // Update ref immediately
    tripStateRef.current.trackingMode = mode;
    // Save tracking mode to AsyncStorage so it persists across app restarts
    try {
      await AsyncStorage.setItem(TRACKING_MODE_KEY, mode);
      console.log('[Tracking Mode] Saved mode:', mode);
    } catch (error) {
      console.error('[Tracking Mode] Error saving:', error);
    }
  };

  const getCurrentPosition = async () => {
    try {
      const location = await BackgroundGeolocation.getCurrentPosition({
        timeout: 30,
        maximumAge: 5000,
        desiredAccuracy: 10,
        samples: 1,
      });
      const newLocation: Location = {
        latitude: location.coords.latitude,
        longitude: location.coords.longitude,
        accuracy: location.coords.accuracy || 0,
        timestamp: new Date(location.timestamp).toLocaleTimeString(),
        speed: location.coords.speed,
        heading: location.coords.heading,
      };
      setCurrentLocation(newLocation);

      // Update activity if available in location
      if ((location as any).activity) {
        const activity = (location as any).activity;
        setCurrentActivity({
          type: activity.type || 'unknown',
          confidence: activity.confidence || 0,
        });
      }
    } catch (error) {
      console.error('[getCurrentPosition] error:', error);
    }
  };

  // Force location updates when trip is active and no updates received recently
  // This ensures coordinates are collected even when device is stationary
  useEffect(() => {
    if (!isTripActive || !tripStartTime) {
      return; // No active trip, don't poll
    }

    const tripState = tripStateRef.current;
    const isManualTrip = tripState.trackingMode === 'manual';

    // Poll interval: 5 seconds for manual trips, 10 seconds for auto trips
    const pollInterval = isManualTrip ? 5000 : 10000;

    // Check if we've received a location update recently
    const checkAndForceUpdate = async () => {
      const timeSinceLastUpdate =
        Date.now() - (lastLocationTimeRef.current || tripStartTime);

      // If no location update in last 15 seconds (for manual) or 20 seconds (for auto),
      // force a location update by calling getCurrentPosition
      const maxTimeWithoutUpdate = isManualTrip ? 15000 : 20000;

      if (timeSinceLastUpdate > maxTimeWithoutUpdate) {
        console.log(
          `[Force Update] No location update in ${Math.floor(
            timeSinceLastUpdate / 1000,
          )}s, forcing update...`,
        );
        try {
          const location = await BackgroundGeolocation.getCurrentPosition({
            timeout: 15,
            maximumAge: 0, // Force fresh location
            desiredAccuracy: 20,
            samples: 1,
          });

          // Process this location as if it came from onLocation callback
          if (location && location.coords) {
            const updateTime = Date.now();

            setTripRouteCoordinates(prev => {
              const currentTripState = tripStateRef.current;
              if (
                !currentTripState.isTripActive ||
                currentTripState.tripStartTime !== tripStartTime
              ) {
                return prev; // Trip stopped, don't add coordinate
              }

              const lastCoord = prev.length > 0 ? prev[prev.length - 1] : null;
              const shouldAddCoord =
                !lastCoord ||
                updateTime - lastCoordinateUpdateTimeRef.current >=
                  pollInterval ||
                (lastCoord &&
                  calculateDistanceBetweenCoords(
                    lastCoord.latitude,
                    lastCoord.longitude,
                    location.coords.latitude,
                    location.coords.longitude,
                  ) > (isManualTrip ? 5 : 10));

              if (!shouldAddCoord) {
                return prev;
              }

              const updated = [
                ...prev,
                {
                  latitude: location.coords.latitude,
                  longitude: location.coords.longitude,
                },
              ];

              lastCoordinateUpdateTimeRef.current = updateTime;
              lastLocationTimeRef.current = updateTime;

              console.log(
                '[Force Update] ✅ Added coordinate. Total:',
                updated.length,
              );

              // Save to AsyncStorage
              setTimeout(async () => {
                try {
                  const savedState = tripStateRef.current;
                  if (
                    savedState.isTripActive &&
                    savedState.tripStartTime === tripStartTime
                  ) {
                    const stateToSave = {
                      isTripActive: true,
                      tripStartTime: savedState.tripStartTime,
                      trackingMode: savedState.trackingMode,
                      isAutoTripStarted: savedState.isAutoTripStarted,
                      tripStartLocation: savedState.tripStartLocation,
                      tripRouteCoordinates: updated,
                    };
                    await AsyncStorage.setItem(
                      ACTIVE_TRIP_KEY,
                      JSON.stringify(stateToSave),
                    );
                  }
                } catch (error) {
                  console.error('[Force Update] Error saving:', error);
                }
              }, 100);

              return updated;
            });
          }
        } catch (error) {
          console.error('[Force Update] Error getting location:', error);
        }
      }
    };

    // Check immediately, then periodically
    checkAndForceUpdate();
    const interval = setInterval(checkAndForceUpdate, pollInterval);

    return () => clearInterval(interval);
  }, [isTripActive, tripStartTime, trackingMode]);

  const clearHistory = () => {
    setLocationHistory([]);
  };

  // Navy blue theme - always use navy background
  const backgroundColor = Colors.navyDark;
  const cardColor = Colors.white;
  const buttonColor = Colors.primaryBlue;

  return (
    <SafeAreaProvider>
      <SafeAreaView style={[styles.container, { backgroundColor }]}>
        <StatusBar
          barStyle="light-content"
          backgroundColor={backgroundColor}
          translucent={false}
        />
        <ScrollView
          style={styles.scrollView}
          contentContainerStyle={styles.scrollContent}
        >
          <View style={styles.headerContainer}>
            <Text style={styles.title}>REProphet Mileage Tracker</Text>
          </View>

          {/* Current Location Card */}
          <View
            style={[
              styles.card,
              styles.cardElevated,
              { backgroundColor: cardColor },
            ]}
          >
            {/* <Text
              style={[styles.cardTitle, { color: Colors.primaryDarkBlue }]}
            >
              Current Location
            </Text> */}
            <TouchableOpacity
              style={[
                styles.button,
                styles.buttonSecondary,
                { backgroundColor: buttonColor },
              ]}
              onPress={getCurrentPosition}
            >
              <Text style={styles.buttonText}>Get Current Position</Text>
            </TouchableOpacity>
            {currentLocation && (
              <View style={styles.locationGrid}>
                <View style={styles.locationItem}>
                  <Text
                    style={[
                      styles.locationLabel,
                      { color: Colors.textSecondary },
                    ]}
                  >
                    Latitude
                  </Text>
                  <Text
                    style={[
                      styles.locationValue,
                      { color: Colors.textPrimary },
                    ]}
                  >
                    {currentLocation.latitude.toFixed(6)}
                  </Text>
                </View>
                <View style={styles.locationItem}>
                  <Text
                    style={[
                      styles.locationLabel,
                      { color: Colors.textSecondary },
                    ]}
                  >
                    Longitude
                  </Text>
                  <Text
                    style={[
                      styles.locationValue,
                      { color: Colors.textPrimary },
                    ]}
                  >
                    {currentLocation.longitude.toFixed(6)}
                  </Text>
                </View>
                <View style={styles.locationItem}>
                  <Text
                    style={[
                      styles.locationLabel,
                      { color: Colors.textSecondary },
                    ]}
                  >
                    Accuracy
                  </Text>
                  <Text
                    style={[
                      styles.locationValue,
                      { color: Colors.textPrimary },
                    ]}
                  >
                    {currentLocation.accuracy.toFixed(1)}m
                  </Text>
                </View>
                <View style={styles.locationItem}>
                  <Text
                    style={[
                      styles.locationLabel,
                      { color: Colors.textSecondary },
                    ]}
                  >
                    Speed
                  </Text>
                  <Text
                    style={[
                      styles.locationValue,
                      { color: Colors.primaryBlue },
                    ]}
                  >
                    {currentLocation.speed !== undefined &&
                    currentLocation.speed >= 0
                      ? (currentLocation.speed * 2.23694).toFixed(2)
                      : '0.00'}{' '}
                    mph
                  </Text>
                </View>
                {currentActivity && (
                  <>
                    <View style={styles.locationItem}>
                      <Text
                        style={[
                          styles.locationLabel,
                          { color: Colors.textSecondary },
                        ]}
                      >
                        Activity Type
                      </Text>
                      <Text
                        style={[
                          styles.locationValue,
                          { color: Colors.greenPrimary },
                        ]}
                      >
                        {formatActivityType(currentActivity.type)}
                      </Text>
                    </View>
                    <View style={styles.locationItem}>
                      <Text
                        style={[
                          styles.locationLabel,
                          { color: Colors.textSecondary },
                        ]}
                      >
                        Confidence
                      </Text>
                      <Text
                        style={[
                          styles.locationValue,
                          { color: Colors.textPrimary },
                        ]}
                      >
                        {currentActivity.confidence}%
                      </Text>
                    </View>
                  </>
                )}
                <View style={styles.locationItem}>
                  <Text
                    style={[
                      styles.locationLabel,
                      { color: Colors.textSecondary },
                    ]}
                  >
                    License Status
                  </Text>
                  <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                    <View
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: 4,
                        backgroundColor: licenseStatus.isValid
                          ? Colors.greenPrimary
                          : '#FF3B30',
                        marginRight: 8,
                      }}
                    />
                    <Text
                      style={[
                        styles.locationValue,
                        {
                          color: licenseStatus.isValid
                            ? Colors.greenPrimary
                            : '#FF3B30',
                        },
                      ]}
                    >
                      {licenseStatus.message}
                    </Text>
                  </View>
                </View>
              </View>
            )}
            {/* <Text
              style={[
                styles.cardText,
                styles.locationTimestamp,
                { color: Colors.textSecondary },
              ]}
            >
              {currentLocation?.timestamp}
            </Text> */}
          </View>

          {/* Mode Selector */}
          <View
            style={[
              styles.card,
              styles.cardElevated,
              { backgroundColor: cardColor },
            ]}
          >
            <Text style={[styles.cardTitle, { color: Colors.primaryDarkBlue }]}>
              Tracking Mode
            </Text>
            <View style={styles.modeSelector}>
              <TouchableOpacity
                style={[
                  styles.modeButton,
                  {
                    backgroundColor:
                      trackingMode === 'manual'
                        ? Colors.primaryBlue
                        : 'transparent',
                    borderColor:
                      trackingMode === 'manual'
                        ? Colors.primaryBlue
                        : Colors.chineseSilver,
                  },
                ]}
                onPress={() => changeMode('manual')}
              >
                <Text
                  style={[
                    styles.modeButtonText,
                    {
                      color:
                        trackingMode === 'manual'
                          ? Colors.white
                          : Colors.textPrimary,
                    },
                  ]}
                >
                  Manual
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[
                  styles.modeButton,
                  {
                    backgroundColor:
                      trackingMode === 'auto'
                        ? Colors.greenPrimary
                        : 'transparent',
                    borderColor:
                      trackingMode === 'auto'
                        ? Colors.greenPrimary
                        : Colors.chineseSilver,
                  },
                ]}
                onPress={() => changeMode('auto')}
              >
                <Text
                  style={[
                    styles.modeButtonText,
                    {
                      color:
                        trackingMode === 'auto'
                          ? Colors.white
                          : Colors.textPrimary,
                    },
                  ]}
                >
                  Auto
                </Text>
              </TouchableOpacity>
            </View>
            {trackingMode === 'auto' && (
              <View style={styles.modeDescriptionContainer}>
                <Text
                  style={[
                    styles.modeDescription,
                    { color: Colors.textSecondary },
                  ]}
                >
                  Auto starts at 5+ mph, stops after ~4 min stationary
                </Text>
              </View>
            )}
          </View>

          {/* Background Tracking Verification Card */}
          <View
            style={[
              styles.card,
              styles.cardElevated,
              { backgroundColor: cardColor },
            ]}
          >
            <View style={styles.cardHeaderRow}>
              <Text
                style={[
                  styles.cardTitle,
                  { color: Colors.primaryDarkBlue, width: '80%' },
                ]}
              >
                Background Tracking Permissions
              </Text>
              <View
                style={[
                  styles.statusBadge,
                  {
                    backgroundColor: backgroundTrackingVerified
                      ? Colors.greenSuccess
                      : Colors.orangeWarning,
                  },
                ]}
              >
                <Text style={styles.statusBadgeText}>
                  {backgroundTrackingVerified ? 'VERIFIED' : 'PENDING'}
                </Text>
              </View>
            </View>

            {lastLocationUpdateTime && (
              <Text style={[styles.cardText, { color: Colors.textSecondary }]}>
                Last Update:{' '}
                {Math.floor((Date.now() - lastLocationUpdateTime) / 1000)}s ago
              </Text>
            )}
            <View style={styles.cardHeaderRow}>
              <Text
                style={[styles.cardTitle, { color: Colors.primaryDarkBlue }]}
              >
                Trip Status
              </Text>
              <View
                style={[
                  styles.statusBadge,
                  {
                    backgroundColor: isTripActive
                      ? Colors.greenSuccess
                      : Colors.red,
                  },
                ]}
              >
                <Text style={styles.statusBadgeText}>
                  {isTripActive ? 'ACTIVE' : 'INACTIVE'}
                </Text>
              </View>
            </View>
            {isTripActive && tripStartTime && (
              <View style={styles.infoRow}>
                <Text
                  style={[styles.infoLabel, { color: Colors.textSecondary }]}
                >
                  Started:
                </Text>
                <Text style={[styles.infoValue, { color: Colors.textPrimary }]}>
                  {new Date(tripStartTime).toLocaleTimeString()}
                </Text>
              </View>
            )}
            {isAutoTripStarted && (
              <View style={styles.warningBox}>
                <Text
                  style={[styles.warningText, { color: Colors.orangeWarning }]}
                >
                  ⚠ Auto trip started - Click to stop immediately
                </Text>
              </View>
            )}
            <View style={styles.infoRow}>
              <Text style={[styles.infoLabel, { color: Colors.textSecondary }]}>
                Connection:
              </Text>
              <Text
                style={[
                  styles.infoValue,
                  { color: isOnline ? Colors.greenSuccess : Colors.redAlert },
                ]}
              >
                {isOnline ? 'Online' : 'Offline'}
              </Text>
            </View>
          </View>

          <View style={styles.buttonContainer}>
            {/* Trip Control Button (Manual Mode or Auto Trip Active) */}
            {(trackingMode === 'manual' || isAutoTripStarted) && (
              <TouchableOpacity
                style={[
                  styles.button,
                  styles.buttonPrimary,
                  {
                    backgroundColor: isTripActive
                      ? Colors.red
                      : Colors.greenSuccess,
                  },
                ]}
                onPress={handleTripControl}
              >
                <Text style={styles.buttonText}>
                  {isTripActive ? 'Stop Trip' : 'Start Trip'}
                </Text>
              </TouchableOpacity>
            )}
          </View>

          {/* Location History */}
          {/* {locationHistory.length > 0 && (
            <View
              style={[
                styles.card,
                styles.cardElevated,
                { backgroundColor: cardColor },
              ]}
            >
              <View style={styles.historyHeader}>
                <Text
                  style={[styles.cardTitle, { color: Colors.primaryDarkBlue }]}
                >
                  Location History ({locationHistory.length})
                </Text>
                <TouchableOpacity onPress={clearHistory}>
                  <Text
                    style={[styles.clearButton, { color: Colors.redAlert }]}
                  >
                    Clear
                  </Text>
                </TouchableOpacity>
              </View>
              <ScrollView style={styles.historyScroll} nestedScrollEnabled>
                {locationHistory.map((loc, index) => (
                  <View key={index} style={styles.historyItem}>
                    <Text
                      style={[
                        styles.historyText,
                        { color: Colors.textPrimary },
                      ]}
                    >
                      {index + 1}. {loc.timestamp} - {loc.latitude.toFixed(4)},{' '}
                      {loc.longitude.toFixed(4)}
                    </Text>
                  </View>
                ))}
              </ScrollView>
            </View>
          )} */}

          {/* Trip History */}
          {(tripHistory.length > 0 ||
            activeTripData ||
            incompleteTrips.length > 0) && (
            <View
              style={[
                styles.card,
                styles.cardElevated,
                { backgroundColor: cardColor },
              ]}
            >
              <Text
                style={[styles.cardTitle, { color: Colors.primaryDarkBlue }]}
              >
                Trip History (
                {tripHistory.length +
                  (activeTripData ? 1 : 0) +
                  incompleteTrips.length}
                )
              </Text>
              <View style={{ marginTop: hp(1.2) }}>
                {/* Active Trip (if any) */}
                {activeTripData && (
                  <View key="active-trip" style={styles.tripItem}>
                    <View style={styles.tripHeader}>
                      <View style={styles.activeTripTitleContainer}>
                        <View style={styles.activeTripIndicator} />
                        <Text
                          style={[
                            styles.tripTitle,
                            { color: Colors.greenPrimary, fontWeight: '800' },
                          ]}
                        >
                          Active Trip
                        </Text>
                      </View>
                      <View style={styles.activeTripBadgeContainer}>
                        <Text
                          style={[
                            styles.activeTripBadge,
                            {
                              backgroundColor: Colors.greenPrimary,
                              color: Colors.white,
                            },
                          ]}
                        >
                          ACTIVE
                        </Text>
                        <Text
                          style={[
                            styles.tripMode,
                            {
                              backgroundColor:
                                activeTripData.mode === 'auto'
                                  ? Colors.greenPrimary
                                  : Colors.primaryBlue,
                              color: Colors.white,
                              marginLeft: wp(1.5),
                            },
                          ]}
                        >
                          {activeTripData.mode.toUpperCase()}
                        </Text>
                      </View>
                    </View>
                    <View style={styles.tripDetails}>
                      <View style={styles.tripDetailRow}>
                        <Text
                          style={[
                            styles.tripDetailLabel,
                            { color: Colors.textSecondary },
                          ]}
                        >
                          Distance:
                        </Text>
                        <Text
                          style={[
                            styles.tripDetailValue,
                            { color: Colors.greenPrimary, fontWeight: '800' },
                          ]}
                        >
                          {calculateTotalDistance(
                            activeTripData.coordinates,
                          ).miles.toFixed(2)}{' '}
                          miles
                        </Text>
                      </View>
                      <View style={styles.tripDetailRow}>
                        <Text
                          style={[
                            styles.tripDetailLabel,
                            { color: Colors.textSecondary },
                          ]}
                        >
                          Start Time:
                        </Text>
                        <Text
                          style={[
                            styles.tripDetailValue,
                            { color: Colors.textPrimary },
                          ]}
                        >
                          {new Date(activeTripData.startTime).toLocaleString()}
                        </Text>
                      </View>
                      <View style={styles.tripDetailRow}>
                        <Text
                          style={[
                            styles.tripDetailLabel,
                            { color: Colors.textSecondary },
                          ]}
                        >
                          Duration:
                        </Text>
                        <Text
                          style={[
                            styles.tripDetailValue,
                            { color: Colors.greenPrimary, fontWeight: '800' },
                          ]}
                        >
                          {formatDuration(
                            Date.now() - activeTripData.startTime,
                          )}
                        </Text>
                      </View>
                      {/* <View style={styles.tripDetailRow}>
                        <Text
                          style={[
                            styles.tripDetailLabel,
                            { color: Colors.textSecondary },
                          ]}
                        >
                          Track Points:
                        </Text>
                        <Text
                          style={[
                            styles.tripDetailValue,
                            { color: Colors.textPrimary },
                          ]}
                        >
                          {activeTripData.coordinates.length}
                        </Text>
                      </View> */}
                    </View>
                  </View>
                )}
                {/* Incomplete/Stuck Trips */}
                {incompleteTrips.map(trip => {
                  const durationMs = Date.now() - trip.startTime;
                  const durationText = formatDuration(durationMs);

                  return (
                    <View
                      key={trip.id}
                      style={[styles.tripItem, styles.incompleteTripItem]}
                    >
                      <View style={styles.tripHeader}>
                        <View style={styles.incompleteTripTitleContainer}>
                          <Text
                            style={[
                              styles.tripTitle,
                              {
                                color: Colors.orangeWarning,
                                fontWeight: '800',
                              },
                            ]}
                          >
                            Incomplete Trip
                          </Text>
                        </View>
                        <View style={styles.incompleteTripBadgeContainer}>
                          <Text
                            style={[
                              styles.incompleteTripBadge,
                              {
                                backgroundColor: Colors.orangeWarning,
                                color: Colors.white,
                              },
                            ]}
                          >
                            STUCK
                          </Text>
                          <Text
                            style={[
                              styles.tripMode,
                              {
                                backgroundColor:
                                  trip.mode === 'auto'
                                    ? Colors.greenPrimary
                                    : Colors.primaryBlue,
                                color: Colors.white,
                                marginLeft: wp(1.5),
                              },
                            ]}
                          >
                            {trip.mode.toUpperCase()}
                          </Text>
                        </View>
                      </View>
                      <View style={styles.tripDetails}>
                        <View style={styles.tripDetailRow}>
                          <Text
                            style={[
                              styles.tripDetailLabel,
                              { color: Colors.textSecondary },
                            ]}
                          >
                            Distance:
                          </Text>
                          <Text
                            style={[
                              styles.tripDetailValue,
                              {
                                color: Colors.orangeWarning,
                                fontWeight: '800',
                              },
                            ]}
                          >
                            {calculateTotalDistance(
                              trip.coordinates,
                            ).miles.toFixed(2)}{' '}
                            miles
                          </Text>
                        </View>
                        <View style={styles.tripDetailRow}>
                          <Text
                            style={[
                              styles.tripDetailLabel,
                              { color: Colors.textSecondary },
                            ]}
                          >
                            Start Time:
                          </Text>
                          <Text
                            style={[
                              styles.tripDetailValue,
                              { color: Colors.textPrimary },
                            ]}
                          >
                            {new Date(trip.startTime).toLocaleString()}
                          </Text>
                        </View>
                        <View style={styles.tripDetailRow}>
                          <Text
                            style={[
                              styles.tripDetailLabel,
                              { color: Colors.textSecondary },
                            ]}
                          >
                            Duration:
                          </Text>
                          <Text
                            style={[
                              styles.tripDetailValue,
                              {
                                color: Colors.orangeWarning,
                                fontWeight: '800',
                              },
                            ]}
                          >
                            {durationText}
                          </Text>
                        </View>
                        {/* <View style={styles.tripDetailRow}>
                          <Text
                            style={[
                              styles.tripDetailLabel,
                              { color: Colors.textSecondary },
                            ]}
                          >
                            Track Points:
                          </Text>
                          <Text
                            style={[
                              styles.tripDetailValue,
                              { color: Colors.textPrimary },
                            ]}
                          >
                            {trip.coordinates.length}
                          </Text>
                        </View> */}
                        {trip.lastUpdateTime && (
                          <View style={styles.tripDetailRow}>
                            <Text
                              style={[
                                styles.tripDetailLabel,
                                { color: Colors.textSecondary },
                              ]}
                            >
                              Last Update:
                            </Text>
                            <Text
                              style={[
                                styles.tripDetailValue,
                                {
                                  color: Colors.redAlert,
                                  fontSize: moderateScale(12, 0.3),
                                },
                              ]}
                            >
                              {Math.floor(
                                (Date.now() - trip.lastUpdateTime) / 60000,
                              )}{' '}
                              min ago
                            </Text>
                          </View>
                        )}
                      </View>
                    </View>
                  );
                })}
                {/* Completed Trips */}
                {tripHistory
                  .slice()
                  .reverse()
                  .map(trip => {
                    const durationMs = trip.endTime - trip.startTime;
                    const durationText = formatDuration(durationMs);

                    return (
                      <View key={trip.id} style={styles.tripItem}>
                        <View style={styles.tripHeader}>
                          <Text
                            style={[
                              styles.tripTitle,
                              { color: Colors.textPrimary },
                            ]}
                          >
                            {trip.title}
                          </Text>
                          <Text
                            style={[
                              styles.tripMode,
                              {
                                backgroundColor:
                                  trip.mode === 'auto'
                                    ? Colors.greenPrimary
                                    : Colors.primaryBlue,
                                color: Colors.white,
                              },
                            ]}
                          >
                            {trip.mode.toUpperCase()}
                          </Text>
                        </View>
                        <View style={styles.tripDetails}>
                          <View style={styles.tripDetailRow}>
                            <Text
                              style={[
                                styles.tripDetailLabel,
                                { color: Colors.textSecondary },
                              ]}
                            >
                              Distance:
                            </Text>
                            <Text
                              style={[
                                styles.tripDetailValue,
                                { color: Colors.textPrimary },
                              ]}
                            >
                              {trip.distanceMiles.toFixed(2)} miles
                              {/* {trip.distanceKm.toFixed(2)} km) */}
                            </Text>
                          </View>
                          <View style={styles.tripDetailRow}>
                            <Text
                              style={[
                                styles.tripDetailLabel,
                                { color: Colors.textSecondary },
                              ]}
                            >
                              Start Time:
                            </Text>
                            <Text
                              style={[
                                styles.tripDetailValue,
                                { color: Colors.textPrimary },
                              ]}
                            >
                              {new Date(trip.startTime).toLocaleString()}
                            </Text>
                          </View>
                          <View style={styles.tripDetailRow}>
                            <Text
                              style={[
                                styles.tripDetailLabel,
                                { color: Colors.textSecondary },
                              ]}
                            >
                              End Time:
                            </Text>
                            <Text
                              style={[
                                styles.tripDetailValue,
                                { color: Colors.textPrimary },
                              ]}
                            >
                              {new Date(trip.endTime).toLocaleString()}
                            </Text>
                          </View>
                          <View style={styles.tripDetailRow}>
                            <Text
                              style={[
                                styles.tripDetailLabel,
                                { color: Colors.textSecondary },
                              ]}
                            >
                              Duration:
                            </Text>
                            <Text
                              style={[
                                styles.tripDetailValue,
                                { color: Colors.primaryBlue },
                              ]}
                            >
                              {durationText}
                            </Text>
                          </View>
                          {/* <View style={styles.tripDetailRow}>
                            <Text
                              style={[
                                styles.tripDetailLabel,
                                { color: Colors.textSecondary },
                              ]}
                            >
                              Track Points:
                            </Text>
                            <Text
                              style={[
                                styles.tripDetailValue,
                                { color: Colors.textPrimary },
                              ]}
                            >
                              {trip.coordinates.length}
                            </Text>
                          </View> */}
                        </View>
                      </View>
                    );
                  })}
              </View>
            </View>
          )}
        </ScrollView>
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  scrollView: {
    flex: 1,
  },
  scrollContent: {
    paddingHorizontal: wp(4),
    paddingVertical: hp(1),
    paddingBottom: hp(4),
  },
  headerContainer: {
    // marginVertical: hp(1),
    alignItems: 'center',
    paddingTop: hp(1),
  },
  title: {
    fontSize: moderateScale(24, 0.3),
    fontWeight: '800',
    color: Colors.white,
    textAlign: 'center',
    letterSpacing: moderateScale(1),
    textShadowColor: Colors.black + '40',
    textShadowOffset: { width: 0, height: moderateScale(2) },
    textShadowRadius: moderateScale(4),
  },
  titleUnderline: {
    width: wp(15),
    height: moderateScale(3.5),
    backgroundColor: Colors.greenPrimary,
    borderRadius: moderateScale(2),
    marginTop: hp(0.5),
  },
  subtitle: {
    fontSize: moderateScale(14, 0.3),
    fontWeight: '500',
    color: Colors.blueSoft,
    textAlign: 'center',
    letterSpacing: moderateScale(0.5),
    opacity: 0.9,
    marginTop: hp(0.3),
  },
  card: {
    borderRadius: moderateScale(14),
    paddingHorizontal: wp(3),
    paddingVertical: hp(1.5),
    marginBottom: hp(1),
    borderWidth: 0,
    backgroundColor: Colors.white,
  },
  cardElevated: {
    shadowColor: Colors.black,
    shadowOffset: { width: 0, height: moderateScale(4) },
    shadowOpacity: 0.25,
    shadowRadius: moderateScale(10),
    elevation: 8,
    borderTopWidth: moderateScale(3),
    borderTopColor: Colors.primaryBlue + '30',
  },
  cardHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: hp(1.5),
  },
  statusBadge: {
    paddingHorizontal: wp(2.5),
    paddingVertical: hp(0.6),
    borderRadius: moderateScale(14),
    shadowColor: Colors.black,
    shadowOffset: { width: 0, height: moderateScale(2) },
    shadowOpacity: 0.2,
    shadowRadius: moderateScale(3),
    elevation: 3,
  },
  statusBadgeText: {
    color: Colors.white,
    fontSize: moderateScale(10, 0.3),
    fontWeight: '700',
    letterSpacing: moderateScale(0.3),
  },
  cardTitle: {
    fontSize: moderateScale(18, 0.3),
    fontWeight: '700',
    letterSpacing: moderateScale(0.2),
  },
  cardText: {
    fontSize: moderateScale(14, 0.3),
    marginBottom: hp(0.5),
    lineHeight: moderateScale(20),
  },
  infoRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: hp(0.8),
    paddingVertical: hp(1),
    paddingHorizontal: wp(2),
    borderRadius: moderateScale(8),
    backgroundColor: Colors.backgroundSecondary + '55',
  },
  infoLabel: {
    fontSize: moderateScale(13, 0.3),
    fontWeight: '600',
    color: Colors.textSecondary,
  },
  infoValue: {
    fontSize: moderateScale(13, 0.3),
    fontWeight: '700',
    color: Colors.textPrimary,
  },
  warningBox: {
    backgroundColor: Colors.orangeWarning + '18',
    paddingHorizontal: wp(3),
    paddingVertical: hp(1.2),
    borderRadius: moderateScale(10),
    marginBottom: hp(1.2),
    borderLeftWidth: moderateScale(3.5),
    borderLeftColor: Colors.orangeWarning,
  },
  warningText: {
    fontSize: moderateScale(13, 0.3),
    fontWeight: '600',
    lineHeight: moderateScale(18),
  },
  statusText: {
    fontSize: moderateScale(16, 0.3),
    fontWeight: '700',
    marginBottom: hp(1.2),
    letterSpacing: moderateScale(0.3),
  },
  buttonContainer: {
    marginVertical: hp(0.2),
  },
  button: {
    borderRadius: moderateScale(14),
    paddingVertical: hp(2),
    paddingHorizontal: wp(4),
    marginBottom: hp(1.5),
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: hp(6.5),
  },
  buttonPrimary: {
    shadowColor: Colors.black,
    shadowOffset: { width: 0, height: moderateScale(5) },
    shadowOpacity: 0.35,
    shadowRadius: moderateScale(10),
    elevation: 8,
  },
  buttonSecondary: {
    shadowColor: Colors.black,
    shadowOffset: { width: 0, height: moderateScale(4) },
    shadowOpacity: 0.25,
    shadowRadius: moderateScale(8),
    elevation: 6,
    backgroundColor: Colors.blueMedium,
  },
  buttonText: {
    color: Colors.white,
    fontSize: moderateScale(17, 0.3),
    fontWeight: '700',
    letterSpacing: moderateScale(0.5),
    textShadowColor: Colors.black + '35',
    textShadowOffset: { width: 0, height: moderateScale(1.5) },
    textShadowRadius: moderateScale(2.5),
  },
  historyHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: hp(1.2),
  },
  clearButtonContainer: {
    paddingHorizontal: wp(3),
    paddingVertical: hp(0.8),
  },
  clearButton: {
    fontSize: moderateScale(14, 0.3),
    fontWeight: '700',
  },
  historyScroll: {
    maxHeight: hp(25),
  },
  activeTripTitleContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
  },
  activeTripIndicator: {
    width: moderateScale(10),
    height: moderateScale(10),
    borderRadius: moderateScale(5),
    backgroundColor: Colors.greenPrimary,
    marginRight: wp(2),
    shadowColor: Colors.greenPrimary,
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.8,
    shadowRadius: moderateScale(4),
    elevation: 4,
  },
  activeTripBadgeContainer: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  activeTripBadge: {
    fontSize: moderateScale(10, 0.3),
    fontWeight: '800',
    paddingHorizontal: wp(2.5),
    paddingVertical: hp(0.5),
    borderRadius: moderateScale(8),
    letterSpacing: moderateScale(0.8),
    shadowColor: Colors.black,
    shadowOffset: { width: 0, height: moderateScale(2) },
    shadowOpacity: 0.3,
    shadowRadius: moderateScale(3),
    elevation: 4,
  },
  incompleteTripItem: {
    borderLeftWidth: moderateScale(5),
    borderLeftColor: Colors.orangeWarning,
    backgroundColor: Colors.orangeWarning + '08',
    borderWidth: moderateScale(2),
    borderColor: Colors.orangeWarning + '30',
    shadowColor: Colors.orangeWarning,
    shadowOffset: { width: 0, height: moderateScale(4) },
    shadowOpacity: 0.15,
    shadowRadius: moderateScale(8),
    elevation: 5,
  },
  incompleteTripTitleContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
  },
  incompleteTripBadgeContainer: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  incompleteTripBadge: {
    fontSize: moderateScale(10, 0.3),
    fontWeight: '800',
    paddingHorizontal: wp(2.5),
    paddingVertical: hp(0.5),
    borderRadius: moderateScale(8),
    letterSpacing: moderateScale(0.8),
    shadowColor: Colors.black,
    shadowOffset: { width: 0, height: moderateScale(2) },
    shadowOpacity: 0.3,
    shadowRadius: moderateScale(3),
    elevation: 4,
  },
  historyItem: {
    paddingVertical: hp(1),
    paddingHorizontal: wp(1.5),
    marginBottom: hp(0.5),
    borderRadius: moderateScale(8),
    backgroundColor: Colors.backgroundSecondary + '45',
  },
  historyText: {
    fontSize: moderateScale(12, 0.3),
    lineHeight: moderateScale(18),
  },
  modeSelector: {
    flexDirection: 'row',
    gap: wp(2.5),
    marginTop: hp(1),
  },
  modeButton: {
    flex: 1,
    paddingVertical: hp(1.8),
    paddingHorizontal: wp(3),
    borderRadius: moderateScale(12),
    borderWidth: moderateScale(2.5),
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: hp(6),
    backgroundColor: Colors.white,
  },
  modeButtonText: {
    fontSize: moderateScale(15, 0.3),
    fontWeight: '700',
    letterSpacing: moderateScale(0.2),
  },
  modeDescriptionContainer: {
    marginTop: hp(1.2),
    paddingHorizontal: wp(2.5),
    paddingVertical: hp(1.2),
    borderRadius: moderateScale(8),
    backgroundColor: Colors.greenPrimary + '15',
    borderLeftWidth: moderateScale(3),
    borderLeftColor: Colors.greenPrimary,
  },
  modeDescription: {
    fontSize: moderateScale(11, 0.3),
    fontStyle: 'italic',
    lineHeight: moderateScale(16),
  },
  tripItem: {
    paddingHorizontal: wp(3.5),
    paddingVertical: hp(1.8),
    marginBottom: hp(1.5),
    borderRadius: moderateScale(14),
    borderWidth: moderateScale(1),
    borderColor: Colors.border,
    backgroundColor: Colors.white,
    shadowColor: Colors.black,
    shadowOffset: { width: 0, height: moderateScale(3) },
    shadowOpacity: 0.12,
    shadowRadius: moderateScale(6),
    elevation: 4,
    borderLeftWidth: moderateScale(4),
    borderLeftColor: Colors.primaryBlue,
  },
  tripHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: hp(1),
  },
  tripTitle: {
    fontSize: moderateScale(16, 0.3),
    fontWeight: '700',
    flex: 1,
    color: Colors.textPrimary,
  },
  tripMode: {
    fontSize: moderateScale(11, 0.3),
    fontWeight: '700',
    paddingHorizontal: wp(2.5),
    paddingVertical: hp(0.8),
    borderRadius: moderateScale(8),
    letterSpacing: moderateScale(0.5),
  },
  tripDetails: {
    marginTop: hp(0.5),
  },
  tripDetailText: {
    fontSize: moderateScale(13, 0.3),
    marginBottom: hp(0.5),
  },
  tripDetailRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: hp(0.7),
    paddingVertical: hp(0.8),
    paddingHorizontal: wp(2),
    borderRadius: moderateScale(7),
    backgroundColor: Colors.backgroundSecondary + '50',
  },
  tripDetailLabel: {
    fontSize: moderateScale(13, 0.3),
    fontWeight: '600',
    flex: 1,
  },
  tripDetailValue: {
    fontSize: moderateScale(13, 0.3),
    fontWeight: '700',
    flex: 2,
    textAlign: 'right',
  },
  locationGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginTop: hp(0.2),
    justifyContent: 'space-between',
  },
  locationItem: {
    width: '48.5%',
    marginBottom: hp(1.2),
    paddingVertical: hp(1.5),
    paddingHorizontal: wp(3),
    backgroundColor: Colors.backgroundSecondary,
    borderRadius: moderateScale(10),
  },
  locationLabel: {
    fontSize: moderateScale(11, 0.3),
    fontWeight: '600',
    marginBottom: hp(0.6),
    textTransform: 'uppercase',
    letterSpacing: moderateScale(0.6),
    color: Colors.textSecondary,
  },
  locationValue: {
    fontSize: moderateScale(14, 0.3),
    fontWeight: '700',
    color: Colors.textPrimary,
  },
  locationTimestamp: {
    marginTop: hp(1),
  },
});

export default App;
