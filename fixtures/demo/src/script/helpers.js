export function greet(name) {
  return `Hello ${name}`;
}

export const api = { run() { return greet('SymbolGo'); } };
