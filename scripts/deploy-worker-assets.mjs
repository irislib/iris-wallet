// @ts-nocheck
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildWorkerAssetsConfig,
  parseDeployWorkerAssetsArgs,
  runDeployWorkerAssetsCli,
} from '@iris/release-tools/deployWorkerAssets';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const appDir = path.resolve(__dirname, '..');

export function parseArgs(argv) {
  return parseDeployWorkerAssetsArgs(argv);
}

const assetConfigOptions = {
  htmlHandling: 'none',
  extendConfig(config) {
    config.assets.run_worker_first = ['/', '/index.html', '/bridge', '/bridge.html', '/embed', '/embed.html'];
    return config;
  },
};

export function configFor(options) {
  return buildWorkerAssetsConfig(appDir, options, assetConfigOptions);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  runDeployWorkerAssetsCli({ appDir, ...assetConfigOptions }).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
