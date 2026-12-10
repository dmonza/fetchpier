/**
 * The built-in globals a `fp` script may use, besides the injected `fp` and
 * `console`. It is a closed whitelist: the sandbox removes every other global
 * from the script's context (`packages/fetchpier-core/src/scripting/fp-sandbox.ts`),
 * and the script editor types and suggests only these
 * (`src/renderer/hooks/tsLanguageService.ts`).
 *
 * Adding a name widens what every script can reach: it must be synchronous (no
 * job, timer or callback that runs after the script returns) and needs a test
 * in `fp-sandbox.isolation.test.ts` ("whitelisted globals remain functional"
 * and the restated whitelist in "every global outside the whitelist is
 * unreachable").
 */
export const SANDBOX_ALLOWED_GLOBALS: readonly string[] = [
  'fp',
  'console',
  'JSON',
  'Math',
  'Date',
  'Array',
  'Object',
  'String',
  'Number',
  'Boolean',
  'RegExp',
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'Symbol',
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  'undefined',
  'NaN',
  'Infinity',
  'isNaN',
  'isFinite',
  'parseInt',
  'parseFloat',
  'encodeURIComponent',
  'decodeURIComponent',
  'encodeURI',
  'decodeURI',
  // Formatting, big integers, binary data and reflection: synchronous, and
  // needed by common helpers (number/date formatting, HMAC over bytes).
  'Intl',
  'BigInt',
  'Reflect',
  'Proxy',
  'ArrayBuffer',
  'DataView',
  'Uint8Array',
  'Int8Array',
  'Uint8ClampedArray',
  'Uint16Array',
  'Int16Array',
  'Uint32Array',
  'Int32Array',
  'Float16Array',
  'Float32Array',
  'Float64Array',
  'BigInt64Array',
  'BigUint64Array'
]
