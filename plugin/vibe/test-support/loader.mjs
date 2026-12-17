export async function resolve(specifier, context, nextResolve) {
  if (specifier === "@opencode/plugin") {
    return { url: new URL("./plugin-stub.mjs", import.meta.url).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
