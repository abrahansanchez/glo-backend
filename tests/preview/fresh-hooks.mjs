// Test-only ESM loader for a child process running the real C6 entry point.
export async function resolve(name, context, next) {
  if (['stripe', 'twilio'].includes(name) && !context.parentURL?.includes('/fresh-providers.mjs')) {
    return {url: new URL('./fresh-providers.mjs?' + name, import.meta.url).href, shortCircuit: true};
  }
  return next(name, context);
}
