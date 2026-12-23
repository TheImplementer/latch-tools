/// <reference path="../.astro/types.d.ts" />

// node-unrar-js ships no types for the compiled module that rar.ts loads.
declare module "node-unrar-js/esm/js/unrar.js" {
  const factory: (options: { wasmBinary: ArrayBuffer }) => Promise<unknown>;
  export default factory;
}
