import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // In development the app's server (npm run dev:server, on :8080) handles sign-in.
  // Set its PUBLIC_URL to http://localhost:5173 so the OIDC redirect comes back through Vite.
  server: { port: 5173, proxy: { '/auth': 'http://localhost:8080' } },
  build: { sourcemap: true },
});
