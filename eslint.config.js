// ESLint flat config. Server code, scripts and tests run on Node; public/ runs in the browser,
// in Web Workers, in the AudioWorklet and in the service worker. Global names come from the
// `globals` package rather than a hand-kept list.
const globals = require("globals");

module.exports = [
  {
    ignores: ["node_modules/", "backups/", "dist/", "coverage/", ".gemini/", "public/js/vendor/"]
  },
  {
    files: ["**/*.js"],
    languageOptions: { ecmaVersion: "latest" },
    rules: {
      "no-unused-vars": [
        "warn",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          // `catch (_)`: an error deliberately ignored (audit P8.3)
          caughtErrorsIgnorePattern: "^_"
        }
      ],
      "no-undef": "error",
      "no-constant-condition": "warn"
    }
  },
  {
    files: ["**/*.js"],
    ignores: ["public/**"],
    languageOptions: { sourceType: "commonjs", globals: { ...globals.node } }
  },
  {
    // The end-to-end smoke test runs in Node, but its page.evaluate() callbacks run in Chrome.
    files: ["tests/e2e/**/*.js"],
    languageOptions: { globals: { ...globals.browser } }
  },
  {
    // Browser scripts. Many also export themselves for the Node tests (`module.exports`, guarded).
    files: ["public/**/*.js"],
    languageOptions: {
      sourceType: "script",
      globals: {
        ...globals.browser,
        module: "readonly",
        require: "readonly",
        // Optional helper that some pages define inline; callers check `typeof` first.
        triggerToast: "readonly"
      }
    }
  },
  { files: ["public/sw.js", "public/moved-sw.js"], languageOptions: { globals: { ...globals.serviceworker } } },
  { files: ["public/js/*-worker.js"], languageOptions: { globals: { ...globals.worker } } },
  {
    files: ["public/js/live-stream-worklet.js"],
    languageOptions: { globals: { ...globals.audioWorklet } }
  }
];
