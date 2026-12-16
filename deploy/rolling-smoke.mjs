import { setTimeout as sleep } from "node:timers/promises";

const base = new URL(process.argv[2] ?? "http://127.0.0.1:8090");
const seconds = Number(process.argv[3] ?? "60");
if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("Provide a positive duration in seconds.");
const draftId = process.env.WORKSPACE_TEST_DRAFT_ID;
const token = process.env.WORKSPACE_TEST_TOKEN;
if (draftId && !token) throw new Error("Set WORKSPACE_TEST_TOKEN to probe a private draft.");

let epoch;
let revision = 0;
let attempts = 0;
let failures = 0;
async function probe(path, authorization) {
  const response = await fetch(new URL(path, base), {
    headers: authorization ? { Authorization: "Bearer " + authorization } : {},
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(path.split("?")[0] + " returned HTTP " + response.status);
  return response;
}

const deadline = Date.now() + seconds * 1000;
while (Date.now() < deadline) {
  attempts += 1;
  try {
    const [, ready, draft] = await Promise.all([
      probe("/"),
      probe("/api/ready"),
      draftId ? probe("/api/admin/page-draft?" + new URLSearchParams({ id: draftId, since: String(revision) }), token) : null,
    ]);
    if (!(await ready.json()).database) throw new Error("API did not report database readiness.");
    if (draft) {
      const state = await draft.json();
      if (!state || (epoch && state.epoch !== epoch) || state.revision < revision) {
        throw new Error("Shared draft disappeared or moved backward.");
      }
      epoch = state.epoch;
      revision = state.revision;
    }
  } catch (error) {
    failures += 1;
    console.error(new Date().toISOString(), error.message);
  }
  await sleep(250);
}
console.log(`${attempts} rounds, ${failures} failed.`);
if (failures) process.exitCode = 1;
