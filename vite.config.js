import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

const isProd = process.env.NODE_ENV === 'production';

export default defineConfig({
  // base: process.env.BASE_URL || '/',
  base: isProd ? '/' : '/',
  // Add this for PWA  
  publicDir: 'public',
  resolve: {
    alias: {
      'mapbox-gl': 'maplibre-gl'
    }
  },
  server: {
    host: '0.0.0.0',
    proxy: {
      '/api': 'http://localhost:8080',
      '/tiles': 'http://localhost:8080',
      '/tms': 'http://localhost:8080',
      '/fonts': 'http://localhost:8080',
      '/storage': 'http://localhost:8080'
    }
  },
  preview: {
    port: 80,
  },
  //base: './', // This helps with relative paths in the production build
  plugins: [  
    react(),  
    VitePWA({  
      registerType: 'autoUpdate',  
      includeAssets: ['favicon.ico', 'robots.txt', 'apple-touch-icon.png'],  
      manifest: {  
        name: 'golden path',  
        short_name: 'goldenPath',  
        description: 'اپلیکیشن GPS Validity برای ردیابی موقعیت با دقت بالا',  
        theme_color: '#ffffff',  
        background_color: '#f0f2f5',  
        display: 'standalone',  
        scope: '/',  
        start_url: '/',  
        icons: [  
          {  
            src: '/icons/pwa-192x192.png',  
            sizes: '192x192',  
            type: 'image/png'  
          },  
          {  
            src: '/icons/pwa-512x512.png',  
            sizes: '512x512',  
            type: 'image/png'  
          },  
          {  
            src: '/icons/pwa-512x512.png',  
            sizes: '512x512',  
            type: 'image/png',  
            purpose: 'maskable'  
          }  
        ]  
      },  
      workbox: {  
        globPatterns: ['**/*.{js,css,html,ico,png,svg,json,wasm}'],
        // Internal capture modules must load only after explicit enrollment.
        globIgnores: ['assets/capture-*.js', 'assets/outbox-*.js'],
        maximumFileSizeToCacheInBytes: 5 * 1024 * 1024, // Set to 5 MiB for example
        runtimeCaching: [
          {
            // Cache only versioned code after first use for offline queue cleanup.
            urlPattern: ({ sameOrigin, url }) => sameOrigin && /^\/assets\/(capture|outbox)-[\w-]+\.js$/.test(url.pathname),
            handler: 'CacheFirst',
            options: { cacheName: 'gp-trip-code', expiration: { maxEntries: 4 } }
          },
          {
            // Never cache admin or other authenticated API responses under a
            // shared URL: a later session must not receive another user's data.
            urlPattern: ({ url, request }) => url.pathname.startsWith('/api/v1/admin/')
              || (url.pathname.startsWith('/api/') && request.headers.has('Authorization')),
            handler: 'NetworkOnly',
            method: 'GET'
          },
          {
            // A login must never reuse another user's cached /auth/me profile.
            urlPattern: ({ url }) => url.pathname.startsWith('/api/v1/auth/'),
            handler: 'NetworkOnly',
            method: 'GET'
          },
          {
            // A moderation change should be visible on the next visit.
            urlPattern: ({ url }) => url.pathname === '/api/v1/feedbacks',
            handler: 'NetworkOnly',
            method: 'GET'
          },
          {
            // The app validates its own dated policy snapshot. Do not refresh it with an older cache entry.
            // Keep both rules ahead of the generic API NetworkFirst handler.
            urlPattern: ({ url }) => url.pathname === '/api/v1/navigation-settings'
              || url.pathname === '/api/v1/routing/walkable-areas'
              || (url.pathname === '/api/v1/landmark-view-image'
                && url.searchParams.get('source') === 'guidance_points'),
            handler: 'NetworkOnly'
          },
          {
            // Route correction requires the QR's current registration and floor.
            urlPattern: ({ url }) => url.pathname.startsWith('/api/v1/qrcodes/')
              || (url.pathname === '/api/v1/landmark-places' && url.searchParams.has('poi_id'))
              || url.pathname === '/api/v1/route-endpoint-label',
            handler: 'NetworkOnly'
          },
          {  
            urlPattern: /^https:\/\/api\.mapbox\.com\/.*/,   
            handler: 'CacheFirst',  
            options: {  
              cacheName: 'mapbox-cache',  
              expiration: {  
                maxEntries: 50,  
                maxAgeSeconds: 60 * 60 * 24 * 30 // 30 روز  
              }  
            }  
          },  
          {  
            urlPattern: /^https:\/\/unpkg\.com\/.*/,   
            handler: 'CacheFirst',  
            options: {  
              cacheName: 'unpkg-cache',  
              expiration: {  
                maxEntries: 10,  
                maxAgeSeconds: 60 * 60 * 24 * 30 // 30 روز  
              }  
            }  
          },  
          {  
            urlPattern: ({ url }) => url.pathname.startsWith('/api/'),  
            handler: 'NetworkFirst',  
            options: {  
              cacheName: 'api-cache',  
              expiration: {  
                maxEntries: 100,  
                maxAgeSeconds: 60 * 60 * 24 // 1 روز  
              },  
              networkTimeoutSeconds: 10  
            }  
          }  
        ]  
      }  
    })  
  ]  
});
