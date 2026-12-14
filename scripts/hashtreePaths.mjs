// @ts-nocheck
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHashtreePaths } from '@iris/release-tools/hashtreePaths';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const paths = createHashtreePaths(path.resolve(__dirname, '..'), { cargoFallback: true });

export const {
  appDir,
  repoRoot,
  resolveHashtreeRepoRoot,
  resolveHashtreeRustDir,
  resolveHtreeCommand,
} = paths;
