// Config plugin: device-credential / Face ID screen unlock on iOS (#203).
const { createRunOncePlugin, withInfoPlist } = require('@expo/config-plugins');
const { withAppSources } = require('../ios-app-sources');

const FILES = ['BulwarkAppLock.swift', 'BulwarkAppLock.m'];

function withIosAppLock(config) {
  config = withInfoPlist(config, (cfg) => {
    if (!cfg.modResults.NSFaceIDUsageDescription) {
      cfg.modResults.NSFaceIDUsageDescription = 'Bulwark Mail uses Face ID to unlock the app.';
    }
    return cfg;
  });
  return withAppSources(config, { dir: __dirname, files: FILES });
}

module.exports = createRunOncePlugin(withIosAppLock, 'bulwark-ios-app-lock', '1.0.0');
module.exports.FILES = FILES;
