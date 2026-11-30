// Lint gate only: keeps function complexity in check (issue #49). No
// stylistic rules; formatting is left to the code's existing conventions.
export default [
  {
    files: ["src/**/*.js"],
    rules: {
      complexity: ["error", 15],
    },
  },
];
