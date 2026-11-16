import { build } from 'esbuild';
import fs from 'node:fs';
const out = 'plugins/dsh-tarven-plugin/lib';
fs.mkdirSync(out, { recursive: true });
await build({
  entryPoints: ['plugins/dsh-tarven-plugin/src/observer-agent.ts', 'plugins/dsh-tarven-plugin/src/archive-agent.ts', 'plugins/dsh-tarven-plugin/src/index.ts', 'plugins/dsh-tarven-plugin/src/character-agent.ts', 'plugins/dsh-tarven-plugin/src/consultation-agent.ts'],
  outdir: out,
  bundle: true,
  platform: 'node',
  format: 'esm',
  packages: 'external',
});
await build({
  stdin: {
    contents:
      "import remoteDefinition from './remote.ts';\n" +
      fs
        .readFileSync('plugins/dsh-tarven-plugin/src/client.js', 'utf8')
        .replace(
          "require('dsh-tarven-plugin/remote').default",
          'remoteDefinition',
        ),
    resolveDir: 'plugins/dsh-tarven-plugin/src',
    loader: 'js',
  },
  outfile: `${out}/client.js`,
  bundle: true,
  platform: 'browser',
  format: 'iife',
  external: ['react', '@deepseek-ai/dsh-client-ui-primitives'],
});
