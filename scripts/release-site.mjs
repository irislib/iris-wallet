// @ts-nocheck
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  cloneValues,
  createDefaultRunner,
  createReleasePlan as createSharedReleasePlan,
  runReleasePlan,
  usesBuiltInWorker,
} from '@iris/release-tools';
import { resolveHtreeCommand } from './hashtreePaths.mjs';
import {
  defaultWorkerCompatibilityDate,
  releaseProfileNames,
  releaseProfiles,
  wranglerVersion,
} from './release-profiles.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const appDir = path.resolve(__dirname, '..');
const defaultRunner = createDefaultRunner();

export {
  defaultWorkerCompatibilityDate,
  releaseProfileNames,
  releaseProfiles,
  wranglerVersion,
} from './release-profiles.mjs';
export { parsePublishOutput } from '@iris/release-tools';

export function parseArgs(argv, env = process.env) {
  const args = [...argv].filter((arg, index) => !(arg === '--' && index === 0));
  const profileName = args.shift();
  if (!profileName || profileName === '-h' || profileName === '--help') {
    return { help: true };
  }

  let workerName;
  let treeName;
  let dryRun = false;
  let skipCloudflare = false;
  const routes = [];
  const domains = [];
  let workerCompatibilityDate;

  while (args.length > 0) {
    const arg = args.shift();
    if (arg === '--') continue;
    if (arg === '--worker-name') { workerName = args.shift(); continue; }
    if (arg === '--tree') { treeName = args.shift(); continue; }
    if (arg === '--route') { routes.push(args.shift()); continue; }
    if (arg === '--domain') { domains.push(args.shift()); continue; }
    if (arg === '--dry-run') { dryRun = true; continue; }
    if (arg === '--compatibility-date') { workerCompatibilityDate = args.shift(); continue; }
    if (arg === '--skip-cloudflare') { skipCloudflare = true; continue; }
    throw new Error(`Unknown argument: ${arg}`);
  }

  const profile = releaseProfiles[profileName];
  if (!profile) throw new Error(`Unknown release profile: ${profileName}`);

  const resolvedWorkerName = workerName ?? env[profile.workerNameEnv] ?? profile.defaultWorkerName;
  const defaultRoutes = usesBuiltInWorker(profile, resolvedWorkerName)
    ? cloneValues(profile.defaultRoutes)
    : [];
  const defaultDomains = usesBuiltInWorker(profile, resolvedWorkerName)
    ? cloneValues(profile.defaultDomains)
    : [];

  return {
    profileName,
    dryRun,
    skipCloudflare,
    pagesOnly: false,
    treeName: treeName ?? profile.treeName,
    workerName: resolvedWorkerName,
    routes: routes.length > 0 ? routes : defaultRoutes,
    domains: domains.length > 0 ? domains : defaultDomains,
    workerCompatibilityDate:
      workerCompatibilityDate ?? env.CF_WORKER_COMPATIBILITY_DATE ?? defaultWorkerCompatibilityDate,
  };
}

export function createReleasePlan(options) {
  const profile = releaseProfiles[options.profileName];
  if (!profile) throw new Error(`Unknown release profile: ${options.profileName}`);
  return createSharedReleasePlan({
    appDir,
    options,
    profile,
    resolveHtreeCommand,
    wranglerVersion,
  });
}

export async function runRelease(options, runner = defaultRunner, hooks = {}) {
  const plan = createReleasePlan(options);
  return runReleasePlan(options, plan, runner, hooks);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log('Usage: node ./scripts/release-site.mjs wallet [--dry-run] [--skip-cloudflare]');
  } else {
    runRelease(options)
      .then((result) => {
        if (result.dryRun) {
          for (const step of result.steps) {
            console.log(`${step.id}: ${step.command.join(' ')}`);
          }
          return;
        }
        console.log(`\n${result.profile.appName} release complete.`);
        console.log(`Hashtree immutable URL: htree://${result.publish.nhash}/index.html`);
        console.log(`Hashtree mutable URL: htree://${result.publish.publishedRef}`);
        if (result.workerName) console.log(`Worker service: ${result.workerName}`);
        for (const domain of result.domains ?? []) console.log(`Worker custom domain: ${domain}`);
      })
      .catch((error) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
      });
  }
}
