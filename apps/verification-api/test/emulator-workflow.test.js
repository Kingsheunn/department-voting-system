import assert from "node:assert/strict";
import test from "node:test";

import { readEmulatorWorkflowConfig } from "../scripts/check-emulator-workflow.js";

const local = {
  NODE_ENV: "test",
  FIREBASE_PROJECT_ID: "demo-department-voting",
  FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9099",
  FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080",
};

test("emulator workflow accepts only explicit local demo configuration", () => {
  assert.equal(readEmulatorWorkflowConfig(local).projectId, "demo-department-voting");
  for (const NODE_ENV of [undefined, "production", "staging"]) {
    assert.throws(() => readEmulatorWorkflowConfig({ ...local, NODE_ENV }), /NODE_ENV/);
  }
  for (const FIREBASE_PROJECT_ID of [undefined, "voting-app-6e1fb", "demo-another-project"]) {
    assert.throws(() => readEmulatorWorkflowConfig({ ...local, FIREBASE_PROJECT_ID }), /demo-department-voting/);
  }
});

test("emulator workflow rejects credentials and conflicting cloud projects before network access", () => {
  for (const name of ["GOOGLE_APPLICATION_CREDENTIALS", "FIREBASE_SERVICE_ACCOUNT_JSON", "FIREBASE_CONFIG", "GCLOUD_PROJECT", "GOOGLE_CLOUD_PROJECT"]) {
    assert.throws(() => readEmulatorWorkflowConfig({ ...local, [name]: "forbidden" }), /refuses/);
  }
});

test("both emulator destinations must be explicit loopback authorities", () => {
  for (const name of ["FIREBASE_AUTH_EMULATOR_HOST", "FIRESTORE_EMULATOR_HOST"]) {
    for (const host of [undefined, "", "0.0.0.0:9099", "example.test:9099", "127.0.0.1.evil.test:9099", "127.0.0.1:9099/path", "user@127.0.0.1:9099", "http://127.0.0.1:9099", "127.0.0.1:0", "127.0.0.1:65536"]) {
      assert.throws(() => readEmulatorWorkflowConfig({ ...local, [name]: host }), /loopback host and port/);
    }
    for (const host of ["localhost:9099", "[::1]:9099", "127.0.0.1:9099"]) {
      assert.doesNotThrow(() => readEmulatorWorkflowConfig({ ...local, [name]: host }));
    }
  }
});
