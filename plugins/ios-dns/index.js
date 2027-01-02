const { createRunOncePlugin } = require('@expo/config-plugins');
const { withAppSources } = require('../ios-app-sources');

const FILES = ['BulwarkDns.swift', 'BulwarkDns.m'];

function withIosDns(config) {
  return withAppSources(config, { dir: __dirname, files: FILES });
}

module.exports = createRunOncePlugin(withIosDns, 'bulwark-ios-dns', '1.0.0');
module.exports.FILES = FILES;
