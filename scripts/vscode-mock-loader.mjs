/**
 * Loader hook for the smoke check: the `vscode` import in the bundle (`dist/extension.js`) is
 * replaced by the `vscode-mock.mjs` mock. Connected via `module.register` in `scripts/smoke-extension.mjs`.
 */
const MOCK = new URL('./vscode-mock.mjs', import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'vscode') return { url: MOCK, shortCircuit: true };
  return nextResolve(specifier, context);
}
