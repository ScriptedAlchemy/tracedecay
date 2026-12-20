import assert from "node:assert/strict";
import { chromium } from "playwright";

const base = process.env.BASE_URL ?? "http://127.0.0.1:5195";
const projectId = "proj_ae394425f7837d4f";
const recordedProject = (id, name, heads) => ({
  id,
  label_from_store_manifest_root: name,
  tracedecay_db: { graph_verified_heads_v1: heads },
  row_counts: { sessions: 1, observations_slim: 1 },
});
const supplied = {
  "manifest.json": {
    projects: [
      recordedProject("fixture-north", "Synthetic North", 2),
      recordedProject("fixture-south", "Synthetic South", 3),
      recordedProject("fixture-unsealed", "Synthetic Unsealed"),
    ],
  },
  "fixture-north/branch-meta.json": { branches: { main: { last_synced_at: "1704067200" } } },
  [`${projectId}/sessions.json`]: [{ session_id: "synthetic-session", provider: "fixture-provider" }],
  [`${projectId}/messages-spine.json`]: [
    { session_id: "synthetic-session", kind: "tool_invocation", tool_names: ["fixture-search"] },
    { session_id: "synthetic-session", kind: "tool_invocation", tool_names: "fixture-search, fixture-read" },
  ],
  [`${projectId}/observations-slim.json`]: [{ session_id: "synthetic-session", kind: "fixture-observation" }],
};

const browser = await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
const errors = [];
try {
  async function open(pack) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    page.on("pageerror", error => errors.push(error.message));
    if (pack) await page.addInitScript(data => { window.TRACEDECAY_PROFILE_PACK = data; }, pack);
    return page;
  }

  async function evidence(page) {
    await page.goto(`${base}/?data=fixture&view=scoped&dim=2d`);
    await page.getByRole("button", { name: "Scoped evidence ↗" }).click();
    return page.getByRole("dialog").getByRole("table");
  }

  const absent = await open();
  await absent.goto(base);
  await absent.getByRole("heading", { name: "RECORDED PROJECT REGISTRY UNAVAILABLE" }).waitFor();
  assert.equal(await absent.locator(".snapshot-project").count(), 0);
  assert.match(await absent.getByLabel("Snapshot status").innerText(), /FEED\s+unavailable[\s\S]*REGISTRY\s+unavailable/);
  await absent.getByRole("button", { name: "Atlas / repository structure", exact: true }).click();
  await absent.getByRole("region", { name: "Measured repository atlas" }).waitFor();
  await absent.getByRole("button", { name: "← Registry field" }).click();
  await absent.getByRole("heading", { name: "RECORDED PROJECT REGISTRY UNAVAILABLE" }).waitFor();

  const fixtureTable = await evidence(absent);
  assert.match(await fixtureTable.innerText(), /fixture checkouts · 3/);
  assert.match(await fixtureTable.locator("caption").innerText(), /sessions · unavailable.*messages · unavailable.*observations · unavailable/);
  assert.equal(await fixtureTable.locator("tbody th").filter({ hasText: "sessions · 0" }).count(), 0);
  await absent.goto(`${base}/?data=fixture&view=firing-tree`);
  await absent.getByText(/Firing tree unavailable/).waitFor();
  await absent.close();
  console.log("PASS missing exports: unavailable registry and firing tree, working atlas and fixture checkouts");

  const present = await open(supplied);
  await present.goto(`${base}/?data=snapshot&view=scoped&scope=fixture-south`);
  assert.match(await present.locator(".snapshot-brain-inset").innerText(), /Synthetic South[\s\S]*3 verified heads[\s\S]*Recency\s+UNAVAILABLE/);
  await present.getByRole("button", { name: "Overview", exact: true }).click();
  assert.equal(await present.locator(".snapshot-project").count(), 2);
  assert.match(await present.locator(".snapshot-project").filter({ hasText: "Synthetic North" }).innerText(), /2 verified heads[\s\S]*2024-01-01T00:00:00.000Z/);

  const recordedTable = await evidence(present);
  for (const label of ["sessions · 1", "messages · 2", "observations · 1", "fixture-search · 2", "fixture-read · 1", "fixture-observation · 1"]) {
    await recordedTable.locator("tbody th").filter({ hasText: label }).waitFor();
  }
  await present.goto(`${base}/?data=fixture&view=firing-tree`);
  await present.getByText("1 shown · 1 recorded", { exact: true }).waitFor();
  await present.close();
  console.log("PASS supplied exports: registry, optional recency, scoped rows, and firing tree labels");

  const partial = await open({
    "manifest.json": { projects: [] },
    [`${projectId}/messages-spine.json`]: [],
  });
  await partial.goto(base);
  await partial.getByRole("heading", { name: "NO RECORDED INDEXED PROJECTS" }).waitFor();
  const partialTable = await evidence(partial);
  await partialTable.locator("tbody th").filter({ hasText: "messages · 0" }).waitFor();
  assert.match(await partialTable.locator("caption").innerText(), /sessions · unavailable.*observations · unavailable/);
  assert.doesNotMatch(await partialTable.locator("caption").innerText(), /messages · unavailable/);
  assert.deepEqual(errors, []);
  console.log("PASS empty supplied arrays and manifest are distinct from missing exports");
} finally {
  await browser.close();
}
