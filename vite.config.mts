import { fileURLToPath, URL } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import vue from '@vitejs/plugin-vue';

const devCsp = (): Plugin => ({
  name: 'petrel-dev-csp',
  apply: 'serve',
  transformIndexHtml: {
    order: 'pre',
    handler(html) {
      return html.replace(
        /<meta http-equiv="Content-Security-Policy" content="[^"]*">/,
        '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; style-src \'self\' \'unsafe-inline\'; script-src \'self\'; img-src \'self\' data:; connect-src \'self\' ws://localhost:5173 http://localhost:5173">',
      );
    },
  },
});

export default defineConfig({
  root: fileURLToPath(new URL('./src/renderer', import.meta.url)),
  base: './',
  input: {
    browser: fileURLToPath(new URL('./src/renderer/index.html', import.meta.url)),
    addressSuggestions: fileURLToPath(new URL('./src/renderer/address-suggestions.html', import.meta.url)),
    toolsMenu: fileURLToPath(new URL('./src/renderer/tools-menu.html', import.meta.url)),
    tabMenu: fileURLToPath(new URL('./src/renderer/tab-menu.html', import.meta.url)),
    bookmarkMenu: fileURLToPath(new URL('./src/renderer/bookmark-menu.html', import.meta.url)),
    bookmarkQuick: fileURLToPath(new URL('./src/renderer/bookmark-quick.html', import.meta.url)),
    siteControls: fileURLToPath(new URL('./src/renderer/site-controls.html', import.meta.url)),
    adblockPopup: fileURLToPath(new URL('./src/renderer/adblock-popup.html', import.meta.url)),
    findPopup: fileURLToPath(new URL('./src/renderer/find-popup.html', import.meta.url)),
    fullscreenExit: fileURLToPath(new URL('./src/renderer/fullscreen-exit.html', import.meta.url)),
    bookmarkPopup: fileURLToPath(new URL('./src/renderer/bookmark-popup.html', import.meta.url)),
  },
  plugins: [vue(), devCsp()],
  server: { port: 5173, strictPort: true },
  build: {
    outDir: fileURLToPath(new URL('./dist/renderer', import.meta.url)),
    emptyOutDir: true,
    target: 'esnext',
  },
});
