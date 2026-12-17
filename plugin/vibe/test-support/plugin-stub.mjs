// Test double for the host-provided "@opencode/plugin" module.
// Plugin.define is the identity function under test: the real plugin's
// setup() receives whatever ctx the test supplies.
export const Plugin = {
  define: (def) => def,
};
