import { defineConfig } from 'vite';

/**
 * Wraps js-aruco2's legacy browser-global scripts (which rely on top-level `this` and `require`)
 * into clean ES modules compatible with both Vite dev server and Rollup production builds.
 */
function jsAruco2EsmPlugin() {
  return {
    name: 'js-aruco2-esm',
    enforce: 'pre',
    transform(code, id) {
      const normalized = id.replace(/\\/g, '/');
      if (!normalized.includes('node_modules/js-aruco2/src/')) {
        return null;
      }

      const cleaned = code
        .replace(/this\.CV\s*\|\|\s*require\([^)]+\)\.CV/g, 'globalThis.CV')
        .replace(/this\.AR\s*\|\|\s*require\([^)]+\)\.AR/g, 'globalThis.AR')
        .replace(/this\.SVD\s*\|\|\s*require\([^)]+\)\.SVD/g, 'globalThis.SVD');

      if (normalized.endsWith('/src/cv.js')) {
        return {
          code: `(function(){\n${cleaned}\n}).call(globalThis);\nexport const CV = globalThis.CV;\nexport default globalThis.CV;\n`,
          map: null,
        };
      }
      if (normalized.endsWith('/src/aruco.js')) {
        return {
          code: `(function(){\n${cleaned}\n}).call(globalThis);\nexport const AR = globalThis.AR;\nexport default globalThis.AR;\n`,
          map: null,
        };
      }
      if (normalized.endsWith('/src/svd.js')) {
        return {
          code: `(function(){\n${cleaned}\n}).call(globalThis);\nexport const SVD = globalThis.SVD;\nexport default globalThis.SVD;\n`,
          map: null,
        };
      }
      if (normalized.endsWith('/src/posit1.js')) {
        return {
          code: `(function(){\n${cleaned}\n}).call(globalThis);\nexport const POS = globalThis.POS;\nexport default globalThis.POS;\n`,
          map: null,
        };
      }
      if (normalized.includes('/src/dictionaries/')) {
        return {
          code: `(function(){\n${cleaned}\n}).call(globalThis);\nexport const AR = globalThis.AR;\n`,
          map: null,
        };
      }
      return null;
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [jsAruco2EsmPlugin()],
  worker: {
    format: 'es',
    plugins: () => [jsAruco2EsmPlugin()],
  },
  optimizeDeps: {
    exclude: ['js-aruco2'],
  },
  ssr: {
    noExternal: ['js-aruco2'],
  },
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    sourcemap: false,
    target: 'es2020',
  },
  server: {
    host: true,
    port: 5173,
  },
});
