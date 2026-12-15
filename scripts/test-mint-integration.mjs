import { spawn } from 'node:child_process';
import { createServer } from 'node:net';

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', ...options });
    child.once('error', reject);
    child.once('exit', (code) => (code === 0
      ? resolve()
      : reject(new Error(`${command} exited with ${code ?? 'no status'}`))));
  });
}

async function reservePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : null;
  await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  if (!port) throw new Error('Failed to reserve local port for mint.');
  return port;
}

async function waitForMint(mintUrl) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${mintUrl}/v1/info`);
      if (response.ok) return;
    } catch {
      // Container still starting
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error(`Local Cashu mint at ${mintUrl} did not become ready.`);
}

const mintPort = await reservePort();
const mintUrl = `http://127.0.0.1:${mintPort}`;
const composeArgs = ['compose', '-f', 'tests/mint-integration/compose.yml', '-p', `iris-wallet-mint-test-${mintPort}`];
const env = { ...process.env, IRIS_MINT_INTEGRATION_PORT: String(mintPort) };
let cleanupPromise;

function cleanup() {
  cleanupPromise ??= run('docker', [...composeArgs, 'down', '--volumes', '--remove-orphans'], { env }).catch(() => undefined);
  return cleanupPromise;
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    void cleanup().finally(() => {
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    });
  });
}

try {
  await run('docker', [...composeArgs, 'up', '-d'], { env });
  await waitForMint(mintUrl);
  await run('pnpm', ['run', 'build']);
  await run('pnpm', ['exec', 'playwright', 'test', 'tests/e2e/mint-integration.spec.ts'], {
    env: { ...env, IRIS_MINT_INTEGRATION_URL: mintUrl },
  });
} finally {
  await cleanup();
}
