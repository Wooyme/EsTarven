import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const CLIENT_PLATFORM_EXTERNALS = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  'zod',
  '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
];

export async function buildPlugin(
  rootDir: string = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
): Promise<void> {
  const outDir = path.join(rootDir, 'lib');
  fs.mkdirSync(outDir, { recursive: true });

  await build({
    absWorkingDir: rootDir,
    entryPoints: {
      index: 'src/index.ts',
      preset: 'src/agents/preset.ts',
    },
    outdir: outDir,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'es2024',
    packages: 'external',
    sourcemap: true,
  });

  await build({
    absWorkingDir: rootDir,
    entryPoints: ['src/ui/index.tsx'],
    outfile: path.join(outDir, 'client.js'),
    bundle: true,
    platform: 'browser',
    format: 'cjs',
    target: 'es2022',
    jsx: 'automatic',
    sourcemap: true,
    external: CLIENT_PLATFORM_EXTERNALS,
    define: {
      'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production'),
    },
    banner: {
      js: 'window.__ModuleLoader__.load({ id: "dsh-tarven-plugin", factory: (require) => { var module = { exports: {} }; var exports = module.exports;',
    },
    footer: {
      js: 'return module.exports; } });',
    },
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await buildPlugin();
}
