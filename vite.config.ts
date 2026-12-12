import path from 'path';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import catalog from './modules/public-site/commercial-catalog.json';

export default defineConfig(({ mode }) => {
    const env = loadEnv(mode, '.', '');
    return {
      server: {
  port: 3001,
  host: '0.0.0.0',
  allowedHosts: true,
  proxy: {
    '/api': {
      target: process.env.API_PROXY_TARGET || 'http://127.0.0.1:4000',
      changeOrigin: true,
    },
  },
},
      plugins: [react(), {
        name: 'commercial-showcase-catalog',
        configurePreviewServer(server) {
          server.middlewares.use((req, res, next) => {
            if (req.url?.split('?')[0] !== '/api/public/certificate-sales/catalog' ||
                (req.method !== 'GET' && req.method !== 'HEAD')) return next();
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Cache-Control', 'no-store');
            res.end(req.method === 'HEAD' ? undefined : JSON.stringify(catalog));
          });
        },
      }],
      resolve: {
        alias: {
          '@': path.resolve(__dirname, '.'),
        }
      }
    };
});
