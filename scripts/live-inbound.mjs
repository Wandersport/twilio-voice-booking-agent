import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { checkEnvironment, PreflightError } from './preflight-twilio.mjs';

const host = '127.0.0.1';
const devOrigin = /^https:\/\/[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.ngrok-free\.(?:app|dev)\/?$/;

async function run(args) {
  if (args.length !== 1 || args[0] !== '--start-ngrok') {
    throw new PreflightError('Usage: node scripts/live-inbound.mjs --start-ngrok');
  }
  const env = { ...process.env, HOST: process.env.HOST ?? host };
  checkEnvironment(env);
  if (!devOrigin.test(env.PUBLIC_URL)) {
    throw new PreflightError('PUBLIC_URL must be the HTTPS origin of the assigned ngrok-free.app or ngrok-free.dev domain');
  }

  const stop = new AbortController();
  const stopped = once(stop.signal, 'abort').then(() => stop.signal.reason);
  const onInterrupt = () => stop.abort(130);
  const onTerminate = () => stop.abort(143);
  const onHangup = () => stop.abort(129);
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onTerminate);
  process.on('SIGHUP', onHangup);

  let app;
  let tunnel;
  let tunnelClosed;
  try {
    const { createAppFromEnv } = await import('../dist/src/server.js');
    if (typeof createAppFromEnv !== 'function') {
      throw new PreflightError('Run npm run build before starting the inbound demo');
    }
    if (stop.signal.aborted) return stop.signal.reason;
    app = createAppFromEnv(env);
    const port = Number(env.PORT ?? 3000);
    const listening = once(app.server, 'listening');
    app.server.listen(port, host);
    await listening;
    if (stop.signal.aborted) return stop.signal.reason;
    app.server.on('error', () => {
      console.error('The inbound app encountered a server error.');
      stop.abort(1);
    });

    // The successful listen belongs to this app, even if another service answers /health.
    console.log(`Inbound app listening at http://${host}:${port}. Starting ngrok.`);
    const origin = new URL(env.PUBLIC_URL).origin;
    const tunnelEnv = Object.fromEntries(['PATH', 'HOME', 'XDG_CONFIG_HOME']
      .filter(name => process.env[name] !== undefined)
      .map(name => [name, process.env[name]]));
    tunnel = spawn('ngrok', ['http', `http://${host}:${port}`, '--url', origin, '--inspect=false'], {
      env: tunnelEnv,
      stdio: ['ignore', 'inherit', 'inherit']
    });
    tunnel.on('error', () => console.error('Could not start or control ngrok. Check the installed agent.'));
    tunnelClosed = new Promise(resolve => tunnel.once('close', resolve));
    const exitCode = await Promise.race([stopped, tunnelClosed.then(() => null)]);
    if (exitCode !== null) return exitCode;
    throw new PreflightError('ngrok stopped. Check the agent output and assigned free development domain.');
  } finally {
    // Keep ownership of the upstream port until the tunnel has stopped forwarding.
    if (tunnel?.pid && tunnel.exitCode === null && tunnel.signalCode === null) {
      tunnel.kill('SIGTERM');
      const deadline = setTimeout(() => tunnel.kill('SIGKILL'), 3000);
      await tunnelClosed;
      clearTimeout(deadline);
    }
    if (app) {
      for (const socket of app.wss.clients) socket.terminate();
      app.wss.close();
      if (app.server.listening) {
        await new Promise(resolve => {
          app.server.close(resolve);
          app.server.closeAllConnections();
        });
      }
      app.store.close();
    }
    process.off('SIGINT', onInterrupt);
    process.off('SIGTERM', onTerminate);
    process.off('SIGHUP', onHangup);
  }
}

try {
  process.exitCode = await run(process.argv.slice(2));
} catch (error) {
  const hint = error?.code === 'EADDRINUSE' ? 'The loopback port is already in use.'
    : error?.code === 'ERR_MODULE_NOT_FOUND' ? 'Install dependencies and run npm run build first.'
      : 'Check the local port and writable SQLite path.';
  console.error('Inbound launch failed. ' + (error instanceof PreflightError ? error.message : hint));
  process.exitCode = 1;
}
