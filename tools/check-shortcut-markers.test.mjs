import assert from "node:assert/strict";
import test from "node:test";

import { checkSource, isSourcePath } from "./check-shortcut-markers.mjs";

test("accepts a new marker with the three required fields", () => {
  assert.deepEqual(checkSource("", "// ponytail: ceiling=100 records; revisit=larger pilot; upgrade=add pagination\n"), []);
});

test("rejects absent and empty metadata on a new marker", () => {
  for (const comment of [
    "// ponytail: temporary",
    "/* ponytail: ceiling=100; revisit=; upgrade=paginate */",
    "// ponytail: ceiling=100; revisit=larger pilot",
  ]) assert.equal(checkSource("", comment).length, 1);
});

test("ignores an unchanged legacy marker even when its line moves", () => {
  const legacy = "// ponytail: legacy limit\n";
  assert.deepEqual(checkSource(legacy, `const value = 1;\n${legacy}`), []);
  assert.equal(checkSource(legacy, `${legacy}${legacy}`).length, 1);
  assert.equal(checkSource(legacy, "// ponytail: changed legacy limit").length, 1);
});

test("ignores strings, templates, regex, JSX text, and prose examples", () => {
  const source = [
    'const text = "ponytail: temporary";',
    'const template = `ponytail: temporary ${1}`;',
    'const pattern = /ponytail: temporary/;',
    'const view = <div>ponytail: temporary</div>;',
    '// Documentation example: ponytail: temporary',
  ].join("\n");
  assert.deepEqual(checkSource("", source, "example.tsx"), []);
});

test("checks actual comments inside templates and JSX expressions", () => {
  assert.equal(checkSource("", 'const template = `${1 /* ponytail: temporary */}`;').length, 1);
  assert.equal(checkSource("", 'const view = <div>{/* ponytail: temporary */}</div>;', "example.tsx").length, 1);
});

test("reports parse failures instead of silently missing comments", () => {
  assert.throws(() => checkSource("", "const = ; // ponytail: temporary"), /Cannot parse/);
});

test("scopes checks to owned JavaScript and TypeScript source", () => {
  assert.equal(isSourcePath("apps/voter-portal/src/App.tsx"), true);
  assert.equal(isSourcePath("tools/check-shortcut-markers.mjs"), true);
  for (const path of ["README.md", "design/runtime.js", ".tools/local.js", "apps/voter-portal/dist/main.js", "apps/voter-portal/node_modules/example.js", "apps/edge-gateway/worker-configuration.d.ts"]) {
    assert.equal(isSourcePath(path), false, path);
  }
});
