// Stub for build-time aliasing of optional Node-only deps that capjs-core
// lazily imports (esbuild, javascript-obfuscator). Throwing on evaluation
// causes capjs-core's dynamic `import()` helpers to fall into their catch
// branches and return `false`, so embedded Cap instrumentation at level 4 can
// run its pure-JS string-table obfuscation while cleanly skipping esbuild.
throw new Error("Node-only optional dependency is unavailable in Workers");
