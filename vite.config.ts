import { defineConfig } from 'vite';
import { visualizer } from 'rollup-plugin-visualizer';

export default defineConfig(({ mode }) => {
  const isCoreTarget = mode === 'core';
  const isBvhOnlyTarget = mode === 'bvh-only';

  if (isCoreTarget) {
    return {
      publicDir: false,
      build: {
        outDir: 'dist-core',
        target: 'esnext',
        sourcemap: true,
        lib: {
          entry: 'src/core/StageEngine.ts',
          formats: ['es'],
          fileName: () => 'stagecore-core.js',
        },
        rollupOptions: {
          external: ['three', /^three\/.*/, 'nipplejs', 'lil-gui'],
          treeshake: {
            moduleSideEffects: false,
            propertyReadSideEffects: false,
          },
        },
      },
      plugins: [
        visualizer({
          filename: 'dist-core/stats.html',
          gzipSize: true,
          brotliSize: true,
          open: false,
          template: 'treemap',
        }),
      ],
    };
  }

  if (isBvhOnlyTarget) {
    return {
      publicDir: false,
      build: {
        outDir: 'dist-bvh',
        target: 'esnext',
        sourcemap: true,
        lib: {
          entry: 'src/modules/bvh-entry.ts',
          formats: ['es'],
          fileName: () => 'stagecore-bvh.js',
        },
        rollupOptions: {
          external: ['three', /^three\/.*/, 'nipplejs', 'lil-gui'],
          treeshake: {
            moduleSideEffects: false,
            propertyReadSideEffects: false,
          },
        },
      },
      plugins: [
        visualizer({
          filename: 'dist-bvh/stats.html',
          gzipSize: true,
          brotliSize: true,
          open: false,
          template: 'treemap',
        }),
      ],
    };
  }

  return {
    build: {
      outDir: 'dist',
      target: 'esnext',
      sourcemap: false,
      chunkSizeWarningLimit: 600,
      rollupOptions: {
        input: {
          main: 'index.html',
          mapSandbox: 'map-sandbox.html',
        },
        treeshake: {
          moduleSideEffects: false,
          propertyReadSideEffects: false,
        },
        output: {
          manualChunks(id) {
            if (id.includes('node_modules/three/examples/jsm/libs/stats')) {
              return 'debug-stats';
            }
            if (id.includes('node_modules/lil-gui')) {
              return 'debug-gui';
            }
            if (id.includes('node_modules/three')) {
              return 'vendor-three';
            }
            if (id.includes('node_modules/nipplejs')) {
              return 'vendor-input';
            }
            return undefined;
          },
        },
      },
    },
    plugins: [
      visualizer({
        filename: 'dist/stats.html',
        gzipSize: true,
        brotliSize: true,
        open: false,
        template: 'treemap',
      }),
    ],
  };
});
