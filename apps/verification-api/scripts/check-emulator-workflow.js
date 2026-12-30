import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { createApiHandler } from "../src/app.js";
import { createFirebaseAuthAdapter } from "../src/firebase-auth.js";
import { createFirestoreStore } from "../src/firestore-store.js";

export function readEmulatorWorkflowConfig(environment) {
  if (!["development", "test"].includes(environment.NODE_ENV)) {
    throw new Error("Emulator workflow requires NODE_ENV=test or development");
  }
  const projectId = "demo-department-voting";
  if (environment.FIREBASE_PROJECT_ID !== projectId) {
    throw new Error("Emulator workflow requires demo-department-voting");
  }
  for (const name of ["GOOGLE_APPLICATION_CREDENTIALS", "FIREBASE_SERVICE_ACCOUNT_JSON", "FIREBASE_CONFIG"]) {
    if (environment[name]) throw new Error("Emulator workflow refuses cloud credentials or Firebase configuration");
  }
  for (const name of ["GCLOUD_PROJECT", "GOOGLE_CLOUD_PROJECT"]) {
    if (environment[name] && environment[name] !== projectId) {
      throw new Error("Emulator workflow refuses a conflicting cloud project");
    }
  }
  function loopbackHost(name) {
    const host = environment[name];
    const match = /^(127\.0\.0\.1|localhost|\[::1\]):([0-9]{1,5})$/.exec(host ?? "");
    if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535) {
      throw new Error(`${name} must explicitly name a loopback host and port`);
    }
    return host;
  }
  return {
    projectId,
    authHost: loopbackHost("FIREBASE_AUTH_EMULATOR_HOST"),
    firestoreHost: loopbackHost("FIRESTORE_EMULATOR_HOST"),
  };
}

export async function checkEmulatorWorkflow() {
  const config = readEmulatorWorkflowConfig(process.env);
  const { initializeApp, deleteApp } = await import("firebase-admin/app");
  const { getAuth } = await import("firebase-admin/auth");
  const { getFirestore } = await import("firebase-admin/firestore");
  const deadline = setTimeout(() => {
    console.error("Emulator workflow exceeded its 90-second deadline.");
    process.exit(1);
  }, 90_000);
  const runId = randomUUID();
  const app = initializeApp({ projectId: config.projectId }, `workflow-${runId}`);
  const auth = getAuth(app);
  const firestore = getFirestore(app, `workflow-${runId}`);
  const store = createFirestoreStore(firestore);
  const webhookSecret = randomUUID();
  let server;
  let stage = "emulator connection";
  try {
    async function request(url, expectedStatus, { token, body, method = "GET", headers = {} } = {}) {
      const response = await fetch(url, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...headers,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      assert.equal(response.status, expectedStatus, `Unexpected HTTP status during ${stage}`);
      return response.status === 204 ? null : response.json();
    }
    async function signIn(customToken) {
      const result = await request(
        `http://${config.authHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=emulator-only`,
        200,
        { method: "POST", body: { token: customToken, returnSecureToken: true } },
      );
      assert.equal(typeof result.idToken, "string");
      return result.idToken;
    }
    async function staff(role, claims) {
      const uid = `workflow-${runId}-${role}`;
      await auth.createUser({ uid, email: `${role}-${runId}@local.test`, emailVerified: true });
      await auth.setCustomUserClaims(uid, claims);
      return { uid, token: await signIn(await auth.createCustomToken(uid)) };
    }
    const reviewerClaims = { verificationReviewer: true, verificationAdmin: false };
    const adminClaims = { verificationReviewer: false, verificationAdmin: true };
    const firstReviewer = await staff("reviewer-one", reviewerClaims);
    const secondReviewer = await staff("reviewer-two", reviewerClaims);
    const administrator = await staff("admin", adminClaims);
    const unverified = await staff("unverified", {});
    server = createServer(createApiHandler({
      store,
      firebaseAuth: createFirebaseAuthAdapter(auth),
      dojahResolver: async (referenceId) => {
        const attempt = await store.getAttemptByReferenceId(referenceId);
        return {
          reference_id: referenceId,
          verification_status: "Completed",
          status: true,
          liveness: { passed: true, probability: 99 },
          data: {
            email: { status: true, data: { email: attempt.email } },
            selfie: { status: true },
            additional_document: [{ document_type: "synthetic-student-card" }],
          },
        };
      },
      beleniosClient: {
        async getElectionReadiness() {
          return { state: "Open", canVote: true, opensAt: null, closesAt: null };
        },
      },
      webhookSecret,
      publicDojahConfig: { widgetId: "synthetic-emulator-widget" },
      verificationPolicy: { contractConfirmed: true, allowedDocumentTypes: [] },
      providerEnvironment: "sandbox",
      accountProvisioningEnabled: true,
      manualReviewEnabled: true,
      electionConfigurationEnabled: true,
    }));
    await new Promise((accept, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", accept);
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    const api = (path, status, options) => request(`${origin}${path}`, status, options);
    async function reviewableAttempt(label) {
      const attempt = await api("/v1/verification-attempts", 201, {
        method: "POST", body: { email: `${label}-${runId}@students.unilorin.edu.ng` },
      });
      const stored = await store.getAttempt(attempt.attemptId);
      const body = { reference_id: stored.referenceId };
      const signature = createHmac("sha256", webhookSecret).update(JSON.stringify(body)).digest("hex");
      await api("/v1/webhooks/dojah", 204, {
        method: "POST", body, headers: { "x-dojah-signature": signature },
      });
      assert.equal((await store.getAttempt(attempt.attemptId)).statusReason, "student_id_manual_review_required");
      return attempt;
    }
    function decision(attempt, actor, value, status = 200, action = "decisions") {
      return api(`/v1/admin/verification-reviews/${attempt.attemptId}/${action}`, status, {
        method: "POST", token: actor.token, body: { decision: value },
        headers: { "idempotency-key": randomUUID() },
      });
    }
    stage = "two-person review and single-use account exchange";
    const approved = await reviewableAttempt("approved");
    await decision(approved, administrator, "approve", 403);
    assert.equal((await decision(approved, firstReviewer, "approve")).status, "pending_review");
    await api(`/v1/verification-attempts/${approved.attemptId}/exchange`, 409, {
      method: "POST", token: approved.claimToken,
    });
    await decision(approved, firstReviewer, "approve", 409);
    assert.equal((await decision(approved, secondReviewer, "approve")).status, "approved");
    const exchanged = await api(`/v1/verification-attempts/${approved.attemptId}/exchange`, 200, {
      method: "POST", token: approved.claimToken,
    });
    const voterToken = await signIn(exchanged.firebaseCustomToken);
    const voter = await auth.verifyIdToken(voterToken, true);
    assert.equal(voter.identityVerified, true);
    assert.equal(voter.verificationEnvironment, "sandbox");
    await api(`/v1/verification-attempts/${approved.attemptId}/exchange`, 401, {
      method: "POST", token: approved.claimToken,
    });
    await api("/v1/admin/verification-reviews", 403, { token: voterToken });
    assert.equal((await store.getAttempt(approved.attemptId)).accountStatus, "ready");

    stage = "disagreement and separate administrator resolution";
    const disputed = await reviewableAttempt("disputed");
    await decision(disputed, administrator, "approve", 409, "resolution");
    await decision(disputed, firstReviewer, "approve");
    assert.equal((await decision(disputed, secondReviewer, "reject")).reviewStage, "escalated_review");
    await decision(disputed, firstReviewer, "approve", 403, "resolution");
    await auth.setCustomUserClaims(firstReviewer.uid, adminClaims);
    const promotedReviewer = { token: await signIn(await auth.createCustomToken(firstReviewer.uid)) };
    await decision(disputed, promotedReviewer, "approve", 409, "resolution");
    assert.equal((await decision(disputed, administrator, "reject", 200, "resolution")).status, "rejected");

    stage = "election publication, revision conflicts, and authorization";
    await api("/v1/election/current", 401);
    await api("/v1/election/current", 403, { token: unverified.token });
    await api("/v1/election/current", 404, { token: voterToken });
    const election = {
      expectedRevision: 0,
      title: "Synthetic emulator election",
      publicUrl: `https://vote.belenios.org/v3/election#synthetic-${runId}`,
      opensAt: "2099-01-01T08:00:00.000Z",
      closesAt: "2099-01-01T16:00:00.000Z",
      voterCount: 2,
      rosterReviewed: true,
      credentialAuthorityConfirmed: true,
      trusteesConfirmed: true,
      published: false,
    };
    const save = (actor, body, status = 200) => api("/v1/admin/election-configuration", status, {
      method: "PUT", token: actor.token, body,
    });
    await save(secondReviewer, election, 403);
    assert.equal((await save(administrator, election)).configuration.revision, 1);
    await api("/v1/election/current", 404, { token: voterToken });
    await save(administrator, { ...election, published: true }, 409);
    assert.equal((await save(administrator, { ...election, expectedRevision: 1, published: true })).configuration.revision, 2);
    const published = await api("/v1/election/current", 200, { token: voterToken });
    assert.equal(published.publicUrl, election.publicUrl);
    assert.equal(published.canVote, true);
    assert.equal("voterCount" in published, false);
    assert.equal((await firestore.collection("verificationReviewAudits").get()).size, 5);
    assert.equal((await firestore.collection("electionConfigurationAudits").get()).size, 2);
    console.log("Emulator workflow passed: two reviewers, disagreement, separate admin, single-use exchange, voter claims, election authorization and revisions.");
    console.log("DoJah and Belenios were synthetic. Isolated demo-emulator fixtures remain in a unique named database; no live identity was verified.");
  } catch (error) {
    throw new Error(`Emulator workflow failed during ${stage}`, { cause: error });
  } finally {
    if (server) await new Promise((accept) => server.close(accept));
    await firestore.terminate();
    await deleteApp(app);
    clearTimeout(deadline);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  checkEmulatorWorkflow().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
