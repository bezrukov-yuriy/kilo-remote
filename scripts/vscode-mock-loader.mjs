/**
 * Loader-hook для smoke-проверки: импорт `vscode` в бандле (`dist/extension.js`) заменяется моком
 * `vscode-mock.mjs`. Подключается через `module.register` в `scripts/smoke-extension.mjs`.
 */
const MOCK = new URL('./vscode-mock.mjs', import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'vscode') return { url: MOCK, shortCircuit: true };
  return nextResolve(specifier, context);
}
