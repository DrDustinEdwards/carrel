import repo from "../../../vitest.config";

// The repo's own vitest config, so the bindings, Durable Objects and flags the tests need can never drift from it.
// Stryker runs from the project root, where the repo config's paths already resolve. If a test that reads raw source
// text breaks under Stryker's rewriting, exclude it here with mergeConfig rather than copying the config.
export default repo;
