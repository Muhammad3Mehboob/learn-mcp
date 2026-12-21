// Node.js built-in stubs for client builds.
// During SSR builds (Workers), nodejs_compat provides these at runtime.
// During client builds, these stubs prevent externalization failures.
export class AsyncLocalStorage {
  constructor() {}
  run() {}
  enterWith() {}
  exit() {}
  getStore() {}
}

export const crypto = {
  randomUUID: () => "00000000-0000-0000-0000-000000000000",
};

export const events = {
  EventEmitter: class {},
};

export const net = {};

export const tls = {};

export const fs = {};

export const path = {
  join: (...args) => args.join("/"),
  resolve: (...args) => args.join("/"),
  basename: (p) => p.split("/").pop(),
  dirname: (p) => p.split("/").slice(0, -1).join("/"),
};

export const stream = {};

export const util = {
  inspect: (x) => String(x),
};

export const dns = {};

export const buffer = {
  Buffer: class {},
};

export const assert = {};

export const os = {
  hostname: () => "localhost",
};

export const querystring = {};

export const module = {};

export const timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
  clearInterval: (id) => clearInterval(id),
};

export const v8 = {};
