# Background Geolocation Demo

A React Native demo app showcasing the `react-native-background-geolocation` library.

## Features

- ✅ Background location tracking
- ✅ Real-time location updates
- ✅ Location history tracking
- ✅ Start/Stop tracking controls
- ✅ Current position retrieval
- ✅ Service status monitoring
- ✅ Motion change detection
- ✅ Beautiful UI with dark mode support

## Prerequisites

- Node.js >= 20
- React Native development environment set up
- For iOS: Xcode and CocoaPods
- For Android: Android Studio and Android SDK

## Installation

The library has been installed and configured. If you need to reinstall:

```bash
npm install react-native-background-geolocation
```

## Configuration

### Android

The Android configuration has been set up in `android/app/src/main/AndroidManifest.xml`:
- Location permissions (FINE, COARSE, BACKGROUND)
- Foreground service permissions
- Background location service

### iOS

The iOS configuration has been set up in `ios/BackgroundGeolocationDemo/Info.plist`:
- Location permission descriptions
- Background location mode

**Note:** For iOS, you need to install CocoaPods dependencies:

```bash
cd ios
pod install
cd ..
```

## Running the App

### Start Metro Bundler

```bash
npm start
```

### Run on Android

```bash
npm run android
```

### Run on iOS

```bash
npm run ios
```

## Usage

1. **Start Tracking**: Tap the "Start Tracking" button to begin background location tracking
2. **Get Current Position**: Tap "Get Current Position" to get the current location immediately
3. **View History**: Scroll down to see the location history
4. **Stop Tracking**: Tap "Stop Tracking" to stop background location updates

## Features Demonstrated

- **Background Geolocation**: Tracks location even when app is in background
- **Location Updates**: Real-time location updates with accuracy, speed, and heading
- **Location History**: Stores last 50 location updates
- **Service Status**: Shows tracking status and GPS/Network provider status
- **Motion Detection**: Detects when user is moving vs stationary

## Permissions

The app will request location permissions when you first start tracking:
- **iOS**: "Always" location permission is required for background tracking
- **Android**: Fine location and background location permissions are required

## Important Notes

- Background location tracking requires appropriate permissions
- On Android, you'll see a foreground service notification while tracking
- Location accuracy depends on device GPS and network availability
- Battery usage may increase with continuous background tracking

## Troubleshooting

### iOS Build Issues

If you encounter issues building for iOS:

```bash
cd ios
pod install
cd ..
```

### Android Build Issues

If you encounter issues building for Android, ensure:
- Android SDK is properly configured
- Gradle sync is complete
- All dependencies are installed

### Location Not Updating

- Check that location permissions are granted
- Ensure GPS/location services are enabled on device
- Check that app has necessary permissions in device settings

## License

This demo app is for educational purposes.# BackgroundGeolocationDemo
