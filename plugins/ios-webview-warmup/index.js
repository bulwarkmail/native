const { createRunOncePlugin } = require('@expo/config-plugins');
const { withAppSources } = require('../ios-app-sources');

const FILES = ['BulwarkWebViewWarmUp.m'];

const withIosWebViewWarmUp = (config) => withAppSources(config, { dir: __dirname, files: FILES });

module.exports = createRunOncePlugin(withIosWebViewWarmUp, 'bulwark-ios-webview-warmup', '1.0.0');
module.exports.FILES = FILES;
