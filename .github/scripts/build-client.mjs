/** Harness module-loader factory; shared React and primitives come from the host's module table. */
import { build } from 'esbuild'

await build({
  entryPoints: ['src/client/index.tsx'], outfile: 'lib/client.js',
  bundle: true, format: 'cjs', platform: 'browser', target: 'es2023', jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  banner: { js: 'window.__ModuleLoader__.load({ id: "dsh-plugin-langfuse", factory: (require) => { var module = { exports: {} }; var exports = module.exports;' },
  footer: { js: 'return module.exports; } });' },
  sourcemap: true, sourcesContent: true, logLevel: 'info',
})
