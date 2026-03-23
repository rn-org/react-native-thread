const path = require('path');
const { getConfig } = require('react-native-builder-bob/babel-config');
const pkg = require('../package.json');

const root = path.resolve(__dirname, '..');

module.exports = getConfig(
  {
    presets: ['module:@react-native/babel-preset'],
    plugins: [
      // Extracts arrow-function bodies to strings at compile time so they can
      // be evaluated by the background-thread JS engine on Hermes/Android.
      path.resolve(root, 'src/babel-plugin.js'),
    ],
  },
  { root, pkg }
);
