import test from "node:test";
import assert from "node:assert/strict";

import { escapeHtml } from "../src/html.js";

test("escapeHtml escapes text and attribute metacharacters", () => {
  assert.equal(escapeHtml(`<a href="x" title='y'>&</a>`), "&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;");
});

test("escapeHtml renders nullish values as empty text and stringifies others", () => {
  assert.equal(escapeHtml(undefined), "");
  assert.equal(escapeHtml(null), "");
  assert.equal(escapeHtml(0), "0");
  assert.equal(escapeHtml(12.5), "12.5");
});
