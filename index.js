/**
 * @format
 */

import { AppRegistry } from 'react-native';
import App from './App';
import { name as appName } from './app.json';

// Import headless task to register it
import './headlessTask';

AppRegistry.registerComponent(appName, () => App);
