import { createServer } from 'node:http';
import { createApp } from './app.js';
import { loadConfig } from './config.js';

let cfg;
try {
  cfg = loadConfig();
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}

const server = createServer(createApp(cfg));
server.listen(cfg.port, () => {
  console.log(`giskard-wb-ui on :${cfg.port}, public URL ${cfg.publicUrl}, issuer ${cfg.oidc.issuer}, client ${cfg.oidc.clientId}`);
});

// Kubernetes sends SIGTERM, then waits terminationGracePeriodSeconds: finish in-flight requests.
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
