/**
 * Headless Task for BackgroundGeolocation
 *
 * UNIFIED PROCESS: This handles auto-start/stop logic in KILL MODE
 * The same logic runs in App.tsx for foreground/background/sleep modes
 *
 * App States:
 * - Foreground/Background/Sleep: Handled by App.tsx onLocation callback
 * - Kill Mode: Handled here in headlessTask.js location event handler
 *
 * Both implementations use:
 * - locationUpdateInterval: 10000 (10 seconds) - ensures coordinates every 10s
 * - MIN_COORDINATES_FOR_STOP: 6 - need 6 coordinates within 50m to auto-stop
 * - STATIONARY_RADIUS_METERS: 50 - coordinates must be within 50m
 * - Same auto-stop conditions: vehicleIsStationary && coordinatesStationary
 *
 * IMPORTANT iOS LIMITATION:
 * When the app is FULLY TERMINATED (swiped away), iOS may not allow
 * JavaScript execution. The headless task may not execute on iOS.
 * However, BackgroundGeolocation's native service continues tracking,
 * and data is processed when the app is restored (fallback mechanism).
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import BackgroundGeolocation from 'react-native-background-geolocation';
import { Platform } from 'react-native';

const ACTIVE_TRIP_KEY = 'active_trip_state';
const TRACKING_MODE_KEY = 'tracking_mode';
const AUTO_START_SPEED_MPH = 5; // 5 mph = ~2.24 m/s
const MAX_ACCURACY_METERS = 100; // Only trust speed if GPS accuracy is better than 100 meters
const AUTO_START_CONFIRMATION_COUNT = 3; // Require 3 consecutive readings >= 5 mph over 10 seconds before starting
const AUTO_START_MIN_DURATION_MS = 10000; // Require speed >= 5 mph for at least 10 seconds
const AUTO_START_MIN_DISTANCE_METERS = 20; // Require movement of at least 20 meters to confirm actual movement

const MIN_COORDINATES_FOR_STOP = 6; // Need at least 6 coordinates within 50m to auto-stop
const STATIONARY_RADIUS_METERS = 50; // Consider stationary if all coordinates within 50 meters
const STATIONARY_SPEED_MPH = 1; // Consider stationary if speed < 1 mph

function calculateDistance(lat1, lon1, lat2, lon2) {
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

// Check if last N coordinates are within a small radius (vehicle is stationary)
// Requires ALL coordinates to be within radius (100% - 6 out of 6 must be within 50m)
function areCoordinatesStationary(coordinates, minCount, radiusMeters) {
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
    const distance = calculateDistance(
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

  // Throttled logging to prevent excessive console output (can cause memory issues)
  // Only log when actually checking for auto-stop (not on every coordinate addition)
  // Logging removed here - will be logged in auto-stop check if needed

  return isStationary;
}

// Throttle logging to prevent infinite loops
let lastLogTime = 0;
const LOG_THROTTLE_MS = 5000; // Only log every 5 seconds max

// Track last coordinate update time
let lastCoordinateUpdateTime = 0;
// Removed COORDINATE_UPDATE_THROTTLE_MS - now using dynamic throttling (5s/5m for manual, 10s/10m for auto)
// This ensures we collect coordinates for auto-stop detection (6 coordinates within 50m)

// Track recent speed readings for auto-start confirmation (in kill mode)
let recentSpeedReadings = [];
// Track first location when speed >= 5 mph detected (to verify movement)
let autoStartFirstLocation = null;

const headlessTask = async event => {
  // Wrap entire headless task in try-catch to prevent crashes
  try {
    if (!event || !event.name) {
      return; // Invalid event, skip
    }

    const { name, params } = event;

    // Throttle logging - only log occasionally to prevent spam
    // Use safe logging that won't crash if console is unavailable
    const now = Date.now();
    const shouldLog = now - lastLogTime > LOG_THROTTLE_MS;
    if (shouldLog) {
      try {
        const platform = Platform?.OS || 'UNKNOWN';
        console.log(`[HeadlessTask] [${platform.toUpperCase()}] Event:`, name);
      } catch (logError) {
        // Silently fail logging - don't crash on log errors
      }
      lastLogTime = now;
    }

    // Handle motionChange events (if available) - skip, not needed
    if (name === 'motionchange') {
      return; // Skip motion change events, we use location data
    }

    // Handle location events (heartbeat events may not have location data)
    if (name === 'location') {
      const location = params;
      const platform = Platform?.OS || 'UNKNOWN'; // Declare once for this handler

      try {
        // Check if location has coords (heartbeat might not have location data)
        if (!location || !location.coords) {
          console.log(
            '[HeadlessTask] Location event missing coords data, skipping',
          );
          return;
        }

        // Get current tracking mode
        let trackingMode;
        try {
          trackingMode = await AsyncStorage.getItem(TRACKING_MODE_KEY);
        } catch (error) {
          console.error('[HeadlessTask] Error reading tracking mode:', error);
          trackingMode = 'auto'; // Default to auto on error
        }
        // Allow both auto and manual trips - manual trips need coordinate collection too
        if (trackingMode !== 'auto' && trackingMode !== 'manual') {
          return; // Unknown mode, skip
        }

        // Get current trip state
        let tripState = null;
        try {
          const tripStateData = await AsyncStorage.getItem(ACTIVE_TRIP_KEY);
          if (tripStateData) {
            tripState = JSON.parse(tripStateData);
          }
        } catch (error) {
          console.error(
            '[HeadlessTask] Error reading/parsing trip state:',
            error,
          );
          // On error, continue - tripState will be null, which is fine
          tripState = null;
        }
        const isTripActive = tripState?.isTripActive || false;

        if (!location.coords) {
          return; // Missing coords, skip
        }

        const rawSpeed = location.coords.speed;
        const speedMps = rawSpeed && rawSpeed >= 0 ? rawSpeed : 0;
        const speedMph = speedMps * 2.23694; // Convert m/s to mph
        // Removed isMoving check - no longer needed with simplified logic

        // Only log speed occasionally to reduce spam
        if (shouldLog && isTripActive) {
          console.log(
            '[HeadlessTask] Speed:',
            speedMph.toFixed(2),
            'mph, Trip active:',
            isTripActive,
          );
        }

        // Auto-start: Check if speed >= 5 mph with accuracy validation and confirmation
        // Only auto-start in auto mode (manual trips are started by user)
        if (!isTripActive && trackingMode === 'auto') {
          // Validate accuracy - only trust speed if GPS accuracy is good
          const accuracyMeters = location.coords.accuracy || 999;
          const isAccuracyGood = accuracyMeters <= MAX_ACCURACY_METERS;

          if (shouldLog) {
            console.log(
              '[HeadlessTask] Auto-start check - Speed:',
              speedMph.toFixed(2),
              'mph, Accuracy:',
              accuracyMeters.toFixed(1),
              'm',
              isAccuracyGood ? '(Good)' : '(Poor - ignoring)',
            );
          }

          // Only process if accuracy is good
          if (!isAccuracyGood) {
            // Clear confirmations if accuracy is poor
            recentSpeedReadings = [];
            return;
          }

          // Only process if speed >= threshold
          if (speedMph >= AUTO_START_SPEED_MPH) {
            // Add current reading to recent readings (keep last 30 seconds to ensure we can get 3 readings at 10s intervals)
            const currentTime = Date.now();
            recentSpeedReadings = recentSpeedReadings.filter(
              reading => currentTime - reading.timestamp < 30000, // Keep last 30 seconds (allows 3 readings at 10s intervals)
            );

            // Track first location when speed >= 5 mph is detected
            if (!autoStartFirstLocation) {
              autoStartFirstLocation = {
                latitude: location.coords.latitude,
                longitude: location.coords.longitude,
                timestamp: currentTime,
              };
            }

            recentSpeedReadings.push({
              speedMph,
              timestamp: currentTime,
              latitude: location.coords.latitude,
              longitude: location.coords.longitude,
            });

            // Throttle logging to prevent excessive console output
            if (shouldLog) {
              console.log(
                '[HeadlessTask] Speed >= 5 mph detected. Confirmations:',
                recentSpeedReadings.length,
                '/',
                AUTO_START_CONFIRMATION_COUNT,
              );
            }

            // Check if we have enough confirmations AND verify actual movement
            if (recentSpeedReadings.length >= AUTO_START_CONFIRMATION_COUNT) {
              // Safety check: autoStartFirstLocation must be set
              if (!autoStartFirstLocation) {
                console.error(
                  '[HeadlessTask] Error: autoStartFirstLocation not set despite having readings',
                );
                return; // Skip this check, will retry on next reading
              }

              const firstReading = recentSpeedReadings[0];
              const lastReading =
                recentSpeedReadings[recentSpeedReadings.length - 1];
              const duration = lastReading.timestamp - firstReading.timestamp;

              // Calculate distance moved
              const distanceMoved = calculateDistance(
                autoStartFirstLocation.latitude,
                autoStartFirstLocation.longitude,
                location.coords.latitude,
                location.coords.longitude,
              );

              // Verify: Must have readings over minimum duration AND moved minimum distance
              const hasMinDuration = duration >= AUTO_START_MIN_DURATION_MS;
              const hasMinDistance =
                distanceMoved >= AUTO_START_MIN_DISTANCE_METERS;

              if (shouldLog) {
                console.log(
                  '[HeadlessTask] Auto-start validation - Duration:',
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
              }

              // Only start if both conditions are met (prevents false starts when stationary)
              if (hasMinDuration && hasMinDistance) {
                console.log(
                  '[HeadlessTask] ✅ Auto-start confirmed! Starting trip after',
                  AUTO_START_CONFIRMATION_COUNT,
                  'readings >= 5 mph,',
                  duration,
                  'ms duration,',
                  distanceMoved.toFixed(1),
                  'm movement',
                );

                const tripStartTime = Date.now();
                const newTripState = {
                  isTripActive: true,
                  tripStartTime: tripStartTime,
                  trackingMode: 'auto',
                  isAutoTripStarted: true,
                  tripStartLocation: {
                    latitude: location.coords.latitude,
                    longitude: location.coords.longitude,
                  },
                  tripRouteCoordinates: [
                    {
                      latitude: location.coords.latitude,
                      longitude: location.coords.longitude,
                    },
                  ],
                };

                try {
                  await AsyncStorage.setItem(
                    ACTIVE_TRIP_KEY,
                    JSON.stringify(newTripState),
                  );
                  console.log(
                    '[HeadlessTask] Trip started and saved to AsyncStorage',
                  );
                  // Clear confirmations after starting
                  recentSpeedReadings = [];
                  autoStartFirstLocation = null;
                } catch (storageError) {
                  console.error(
                    '[HeadlessTask] Error saving trip start to AsyncStorage:',
                    storageError,
                  );
                  // Don't throw - just log the error
                }
              } else {
                // Not enough duration or distance - don't start yet
                if (shouldLog) {
                  console.log(
                    '[HeadlessTask] Auto-start not confirmed - need more time/distance',
                  );
                }
              }
            }
          } else if (speedMph < AUTO_START_SPEED_MPH) {
            // Speed dropped below threshold - clear confirmations
            recentSpeedReadings = [];
            autoStartFirstLocation = null;
          }
        } else if (isTripActive && tripState) {
          const isManualTrip = tripState.trackingMode === 'manual';

          // For manual trips: Collect coordinates more frequently (every 5 seconds or 5 meters)
          // This ensures better distance calculation even when moving slowly
          // For auto trips: Use throttling (10 seconds or 10 meters) to reduce battery usage
          const throttleTime = isManualTrip ? 5000 : 10000; // 5s for manual, 10s for auto
          const throttleDistance = isManualTrip ? 5 : 10; // 5m for manual, 10m for auto

          const lastCoord =
            tripState.tripRouteCoordinates?.length > 0
              ? tripState.tripRouteCoordinates[
                  tripState.tripRouteCoordinates.length - 1
                ]
              : null;

          const shouldAddCoord =
            !lastCoord ||
            now - lastCoordinateUpdateTime >= throttleTime ||
            (lastCoord &&
              calculateDistance(
                lastCoord.latitude,
                lastCoord.longitude,
                location.coords.latitude,
                location.coords.longitude,
              ) > throttleDistance);

          // Track updated coordinates for auto-stop check
          let currentCoordinates = tripState.tripRouteCoordinates || [];

          if (shouldAddCoord) {
            const updatedCoordinates = [
              ...(tripState.tripRouteCoordinates || []),
              {
                latitude: location.coords.latitude,
                longitude: location.coords.longitude,
              },
            ];

            // Update trip state with new coordinates (limit to last 1000 to avoid storage issues)
            const limitedCoordinates = updatedCoordinates.slice(-1000);
            currentCoordinates = limitedCoordinates; // Use updated coordinates for auto-stop check
            const updatedTripState = {
              ...tripState,
              tripRouteCoordinates: limitedCoordinates,
            };

            try {
              // Limit coordinate array size before stringifying to prevent memory issues
              // Already limited to 1000 above, but ensure it's not too large
              const safeTripState = {
                ...updatedTripState,
                tripRouteCoordinates: limitedCoordinates.slice(-1000), // Double-check limit
              };

              await AsyncStorage.setItem(
                ACTIVE_TRIP_KEY,
                JSON.stringify(safeTripState),
              );
              lastCoordinateUpdateTime = now;

              // Throttled logging to prevent excessive console output
              if (shouldLog) {
                console.log(
                  '[HeadlessTask] ✅ Added coordinate. Total:',
                  limitedCoordinates.length,
                  'Need:',
                  MIN_COORDINATES_FOR_STOP,
                );
              }
            } catch (storageError) {
              console.error(
                '[HeadlessTask] Error saving coordinates to AsyncStorage:',
                storageError,
              );
              // Don't throw - continue processing
            }
          } else {
            currentCoordinates = tripState.tripRouteCoordinates || [];
          }

          if (isManualTrip) {
            return;
          }

          let validatedTripState = null;
          let latestCoordinatesForCheck = currentCoordinates;
          try {
            const latestTripStateData = await AsyncStorage.getItem(
              ACTIVE_TRIP_KEY,
            );
            if (latestTripStateData) {
              validatedTripState = JSON.parse(latestTripStateData);
              // Only proceed if trip is still active and belongs to current trip
              if (
                validatedTripState.isTripActive &&
                validatedTripState.tripStartTime === tripState?.tripStartTime
              ) {
                latestCoordinatesForCheck =
                  validatedTripState.tripRouteCoordinates || currentCoordinates;
              } else {
                // Trip state changed - don't check auto-stop
                console.log(
                  '[HeadlessTask] Trip state changed, skipping auto-stop check',
                );
                return;
              }
            } else {
              // No trip state found - trip might have been stopped
              console.log(
                '[HeadlessTask] No trip state found, skipping auto-stop check',
              );
              return;
            }
          } catch (error) {
            console.error(
              '[HeadlessTask] Error reading latest trip state:',
              error,
            );
            // Use current state as fallback
            validatedTripState = tripState;
            latestCoordinatesForCheck = currentCoordinates;
          }

          // Use standard min coordinates for all trips
          const minCoordinatesForStop = MIN_COORDINATES_FOR_STOP;

          // Log coordinate count for debugging
          console.log(
            '[HeadlessTask] Auto-stop check - Coords:',
            latestCoordinatesForCheck.length,
            'Min Required:',
            minCoordinatesForStop,
            'Trip Active:',
            validatedTripState?.isTripActive,
          );

          // Check if we have enough coordinates for auto-stop
          if (
            latestCoordinatesForCheck.length >= minCoordinatesForStop &&
            validatedTripState?.isTripActive &&
            validatedTripState?.tripStartTime
          ) {
            const coordinates = latestCoordinatesForCheck;

            const speedIsZero =
              speedMph < STATIONARY_SPEED_MPH ||
              (rawSpeed !== undefined && rawSpeed < 0);

            const coordinatesStationary = areCoordinatesStationary(
              coordinates,
              minCoordinatesForStop,
              STATIONARY_RADIUS_METERS,
            );

            // SIMPLIFIED RELIABLE LOGIC: Remove isMoving dependency completely
            // Vehicle is stationary if speed is 0 (or negative) AND coordinates are stationary
            // This is the most reliable indicator - no dependency on isMoving or activity
            const isStationary =
              (speedIsZero && coordinatesStationary) || // Primary: speed 0 + coords stationary
              (rawSpeed < 0 && coordinatesStationary); // Fallback: invalid speed + coords stationary

            // Auto-stop: vehicle must be stationary (speed 0 AND coordinates stationary)
            const shouldStop = isStationary;

            // Always log auto-stop check when we have enough coordinates (important for debugging kill mode)
            console.log(
              `[HeadlessTask] [${platform.toUpperCase()}] Auto-stop check - Coords:`,
              coordinates.length,
              'Min Required:',
              minCoordinatesForStop,
              'Speed:',
              speedMph.toFixed(2),
              'mph, Raw Speed:',
              rawSpeed,
              'Speed Is Zero:',
              speedIsZero,
              'Coords Stationary:',
              coordinatesStationary,
              'Is Stationary:',
              isStationary,
              'Should Stop:',
              shouldStop,
            );

            if (shouldStop) {
              console.log(
                `[HeadlessTask] ✅ Trip stopped: ${minCoordinatesForStop} coordinates within 50m, speed=0, stationary`,
              );

              const stopTime = Date.now();

              // Use validated trip state (already verified above)
              // Double-check trip is still active and startTime matches (prevent race conditions)
              let latestTripState = validatedTripState;
              try {
                const latestTripStateData = await AsyncStorage.getItem(
                  ACTIVE_TRIP_KEY,
                );
                if (latestTripStateData) {
                  const parsed = JSON.parse(latestTripStateData);
                  // Only proceed if trip is still active and startTime matches (same trip)
                  if (
                    parsed.isTripActive &&
                    parsed.tripStartTime === validatedTripState.tripStartTime
                  ) {
                    latestTripState = parsed;
                  } else {
                    // Trip was stopped or new trip started - don't stop
                    console.log(
                      '[HeadlessTask] Trip state changed during stop, aborting',
                    );
                    return;
                  }
                }
              } catch (error) {
                // Use validated tripState as fallback
                console.error(
                  '[HeadlessTask] Error reading latest trip state:',
                  error,
                );
                latestTripState = validatedTripState;
              }

              // Final verification: trip must still be active and startTime must match
              if (
                latestTripState?.isTripActive &&
                latestTripState?.tripStartTime ===
                  validatedTripState.tripStartTime
              ) {
                // Mark trip as stopped (will be saved to history when app is restored)
                // Include all coordinates in the stopped state for proper history saving
                const stoppedTripState = {
                  ...latestTripState,
                  isTripActive: false,
                  tripEndTime: stopTime,
                  // Ensure coordinates are included (use validated coordinates from check)
                  tripRouteCoordinates:
                    latestTripState.tripRouteCoordinates || coordinates,
                };

                try {
                  await AsyncStorage.setItem(
                    ACTIVE_TRIP_KEY,
                    JSON.stringify(stoppedTripState),
                  );
                  console.log(
                    '[HeadlessTask] ✅ Trip stopped and saved. Coordinates:',
                    stoppedTripState.tripRouteCoordinates.length,
                  );
                } catch (storageError) {
                  console.error(
                    '[HeadlessTask] Error saving stopped trip state:',
                    storageError,
                  );
                  // Don't throw - error is logged
                }
              }
            }
          }
        }
      } catch (error) {
        console.error('[HeadlessTask] Error:', error);
      }
    }

    if (name === 'heartbeat') {
      const heartbeatTime = Date.now();
      const heartbeatEvent = params; // Heartbeat event contains location data
      const platform = Platform?.OS || 'UNKNOWN'; // Declare once for this handler

      try {
        // Get current tracking mode
        let trackingMode;
        try {
          trackingMode = await AsyncStorage.getItem(TRACKING_MODE_KEY);
        } catch (error) {
          console.error(
            '[HeadlessTask] Heartbeat - Error reading tracking mode:',
            error,
          );
          trackingMode = 'auto'; // Default to auto on error
        }
        // Allow both auto and manual trips - manual trips need coordinate collection too
        if (trackingMode !== 'auto' && trackingMode !== 'manual') {
          return; // Unknown mode, skip
        }

        // Get current trip state
        let tripState = null;
        try {
          const tripStateData = await AsyncStorage.getItem(ACTIVE_TRIP_KEY);
          if (tripStateData) {
            tripState = JSON.parse(tripStateData);
          }
        } catch (error) {
          console.error(
            '[HeadlessTask] Heartbeat - Error reading/parsing trip state:',
            error,
          );
          // On error, continue - tripState will be null, which is fine
          tripState = null;
        }
        const isTripActive = tripState?.isTripActive || false;

        // Skip if trip already stopped
        if (!isTripActive || !tripState) {
          return;
        }

        if (heartbeatEvent?.location && heartbeatEvent.location.coords) {
          const location = heartbeatEvent.location;
          const isManualTrip = tripState.trackingMode === 'manual';
          const currentCoords = tripState.tripRouteCoordinates || [];

          // Add coordinate from heartbeat (same as App.tsx)
          const updatedCoords = [
            ...currentCoords,
            {
              latitude: location.coords.latitude,
              longitude: location.coords.longitude,
            },
          ];

          // Save updated coordinates first (with error handling)
          const updatedTripState = {
            ...tripState,
            tripRouteCoordinates: updatedCoords,
          };
          try {
            await AsyncStorage.setItem(
              ACTIVE_TRIP_KEY,
              JSON.stringify(updatedTripState),
            );

            // Log coordinate addition from heartbeat
            console.log(
              `[HeadlessTask] Heartbeat ✅ Added coordinate (${
                isManualTrip ? 'manual' : 'auto'
              } trip). Total:`,
              updatedCoords.length,
            );
          } catch (storageError) {
            console.error(
              '[HeadlessTask] Heartbeat - Error saving coordinates:',
              storageError,
            );
            // Don't throw - continue processing
          }

          // For manual trips: Always add coordinates (no auto-stop check)
          // For auto trips: Check auto-stop if we have enough coordinates
          if (isManualTrip) {
            // Manual trip: Just save coordinates, no auto-stop check
            // Coordinates already saved above
            return;
          }

          // Auto trip: Check auto-stop with heartbeat location data (same logic as App.tsx)
          const rawSpeed = location.coords.speed;
          const speedMps = rawSpeed && rawSpeed >= 0 ? rawSpeed : 0;
          const speedMph = speedMps * 2.23694;
          // Removed isMoving check - no longer needed with simplified logic
          const speedIsZero =
            speedMph < STATIONARY_SPEED_MPH ||
            (rawSpeed !== undefined && rawSpeed < 0);

          // Use standard min coordinates for all trips
          const minCoordinatesForStopEarly = MIN_COORDINATES_FOR_STOP;
          const hasEnoughCoordinates =
            updatedCoords.length >= minCoordinatesForStopEarly;

          // Check auto-stop if we have enough coordinates
          // IMPORTANT: Verify trip is still active and coordinates belong to current trip
          if (
            hasEnoughCoordinates &&
            tripState?.isTripActive &&
            tripState?.tripStartTime
          ) {
            // Validate coordinates belong to current trip (prevent using stale data from previous trips)
            let validatedTripState = tripState;
            let validatedCoords = updatedCoords;
            try {
              const validatedTripStateData = await AsyncStorage.getItem(
                ACTIVE_TRIP_KEY,
              );
              if (validatedTripStateData) {
                const parsed = JSON.parse(validatedTripStateData);
                // Only use coordinates if trip is still active and startTime matches
                if (
                  parsed.isTripActive &&
                  parsed.tripStartTime === tripState.tripStartTime
                ) {
                  validatedTripState = parsed;
                  validatedCoords =
                    parsed.tripRouteCoordinates || updatedCoords;
                } else {
                  // Trip state changed (new trip started or trip stopped) - don't check auto-stop
                  console.log(
                    '[HeadlessTask] Heartbeat - Trip state changed, skipping auto-stop check',
                  );
                  return;
                }
              }
            } catch (error) {
              console.error(
                '[HeadlessTask] Heartbeat - Error validating trip state:',
                error,
              );
              // Continue with current tripState if validation fails
            }

            // Use standard min coordinates for all trips
            const minCoordinatesForStop = MIN_COORDINATES_FOR_STOP;

            // Calculate with validated coordinates (ensures we use coordinates from current trip only)
            const coordinatesStationary = areCoordinatesStationary(
              validatedCoords,
              minCoordinatesForStop,
              STATIONARY_RADIUS_METERS,
            );

            // SIMPLIFIED RELIABLE LOGIC: Remove isMoving dependency completely
            // Vehicle is stationary if speed is 0 (or negative) AND coordinates are stationary
            const vehicleIsStationary =
              (speedIsZero && coordinatesStationary) ||
              (rawSpeed < 0 && coordinatesStationary);

            // Auto-stop: vehicle must be stationary (speed 0 AND coordinates stationary)
            const shouldStop = vehicleIsStationary;

            // Log for debugging (more frequent when checking auto-stop)
            const shouldLogCheck = heartbeatTime - lastLogTime > 2000; // Log every 2 seconds
            if (shouldLogCheck) {
              console.log(
                `[HeadlessTask] [${platform.toUpperCase()}] Heartbeat auto-stop check - Coords:`,
                validatedCoords.length,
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
              lastLogTime = heartbeatTime;
            }

            if (shouldStop) {
              console.log(
                `[HeadlessTask] ✅ Trip stopped: ${minCoordinatesForStop} coordinates within 50m, speed=0, stationary`,
              );

              const stopTime = heartbeatTime;

              // Use validated trip state (already verified above)
              // Double-check trip is still active and startTime matches (prevent race conditions)
              let latestTripState = validatedTripState;
              try {
                const latestTripStateData = await AsyncStorage.getItem(
                  ACTIVE_TRIP_KEY,
                );
                if (latestTripStateData) {
                  const parsed = JSON.parse(latestTripStateData);
                  // Only proceed if trip is still active and startTime matches (same trip)
                  if (
                    parsed.isTripActive &&
                    parsed.tripStartTime === validatedTripState.tripStartTime
                  ) {
                    latestTripState = parsed;
                  } else {
                    // Trip was stopped or new trip started - don't stop
                    console.log(
                      '[HeadlessTask] Heartbeat - Trip state changed during stop, aborting',
                    );
                    return;
                  }
                }
              } catch (error) {
                // Use validated tripState as fallback
                console.error(
                  '[HeadlessTask] Heartbeat - Error reading latest trip state:',
                  error,
                );
                latestTripState = validatedTripState;
              }

              // Final verification: trip must still be active and startTime must match
              if (
                latestTripState?.isTripActive &&
                latestTripState?.tripStartTime ===
                  validatedTripState.tripStartTime
              ) {
                // Mark trip as stopped (will be saved to history when app is restored)
                const stoppedTripState = {
                  ...latestTripState,
                  isTripActive: false,
                  tripEndTime: stopTime,
                  // Ensure coordinates are included
                  tripRouteCoordinates:
                    latestTripState.tripRouteCoordinates || updatedCoords,
                };

                try {
                  await AsyncStorage.setItem(
                    ACTIVE_TRIP_KEY,
                    JSON.stringify(stoppedTripState),
                  );
                  console.log(
                    '[HeadlessTask] Heartbeat - Trip stopped and saved. Coordinates:',
                    stoppedTripState.tripRouteCoordinates.length,
                  );
                } catch (storageError) {
                  console.error(
                    '[HeadlessTask] Heartbeat - Error saving stopped trip state:',
                    storageError,
                  );
                  // Continue - error logged but don't crash
                }
              }
            }
          }
        }
      } catch (error) {
        console.error('[HeadlessTask] Heartbeat error:', error);
      }
    }
  } catch (error) {
    // Catch any unhandled errors in the headless task to prevent crashes
    try {
      console.error('[HeadlessTask] Unhandled error in headless task:', error);
      // Log error details safely
      if (error && error.message) {
        console.error('[HeadlessTask] Error message:', error.message);
      }
      if (error && error.stack) {
        console.error('[HeadlessTask] Error stack:', error.stack);
      }
    } catch (logError) {
      // Even logging failed - silently continue to prevent crash loop
    }
    // Don't rethrow - prevent crash dialogs
  }
};

// Register the headless task
BackgroundGeolocation.registerHeadlessTask(headlessTask);
