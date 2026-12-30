import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

function simultaneousRecording() {
  const item = payload => ({ type: "response_item", payload });
  const result = id => item({ type: "function_call_output", call_id: id,
    output: "Chunk ID: c2be8c\nWall time: 0.1 seconds\nProcess exited with code 7\nOriginal token count: 0\nOutput:\nprivate-output" });
  const run = id => item({ type: "function_call", call_id: id, name: "exec_command",
    arguments: JSON.stringify({ cmd: "npm test -- private-test" }) });
  const rows = [
    { type: "session_meta", payload: { id: "private-session", cwd: "/recording" } },
    run("test"), run("retry"),
    item({ type: "custom_tool_call", name: "apply_patch", call_id: "edit",
      input: "*** Begin Patch\n*** Update File: src/example.ts\n@@\n-private-old\n+private-new\n*** End Patch\n" }),
    result("test"), result("retry"), result("test"),
    item({ type: "custom_tool_call_output", call_id: "edit",
      output: "Exit code: 0\nWall time: 0.2 seconds\nOutput:\nSuccess. Updated the following files:\nM src/example.ts\n" }),
  ];
  return Buffer.from(rows.map((row, index) => JSON.stringify({
    ...row, timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, Math.min(4, index))).toISOString(),
  })).join("\n"));
}

export async function walkDashboard(chromium, url, checkoutId, registry, grant) {
  const browser = await chromium.launch({ args: ["--enable-unsafe-swiftshader"] });
  const page = await browser.newPage({ hasTouch: true, reducedMotion: "reduce", viewport: { width: 1280, height: 820 } });
  const errors = [];
  const file = join(grant.root, "alpha.ts");
  const initial = await readFile(file, "utf8");
  const permissions = await readFile(registry);
  const button = name => page.getByRole("button", { name, exact: true });
  const dialog = page.getByRole("dialog", { name: "Bramblewick" });
  const gate = key => page.locator(`.td-walk[data-zone="Gate"][data-road='${key}']`);
  const address = JSON.stringify(["path", checkoutId, "alpha.ts"]);
  const select = async () => {
    await page.locator("#checkout").selectOption(checkoutId);
    await button("alpha.ts").click();
    await button("Walk to file").waitFor();
  };
  const enter = async () => {
    await button("Walk to file").press("Enter");
    await gate(address).waitFor();
  };
  page.on("pageerror", error => errors.push(error.message));
  // The page shows one message for a stale, unavailable or late answer. Keep what the server said.
  const refusals = [];
  page.on("response", async response => {
    const { pathname } = new URL(response.url());
    if (!pathname.startsWith("/api/")) return;
    const answer = await response.json().catch(() => undefined);
    if (response.ok() && !["stale", "unavailable"].includes(answer?.state)) return;
    const { startTime, responseEnd } = response.request().timing();
    refusals.push({ read: pathname, input: response.request().postDataJSON(), status: response.status(),
      state: answer?.state, at: new Date(startTime).toISOString(), ms: Math.round(responseEnd) });
  });
  try {
    await page.goto(url);
    await select();
    // The source page must not scroll sideways on a phone, even with a long checkout name.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator("#checkout option").first().evaluate(option => { option.textContent = "long-checkout-name-".repeat(4); });
    const [content, screen] = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
    assert.ok(content <= screen, `The source page is ${content} px wide on a ${screen} px screen`);
    await page.setViewportSize({ width: 1280, height: 820 });
    await enter();
    await button("Enter building").click();
    await page.getByRole("region", { name: "Indexed symbols" }).getByRole("button", { name: /^alpha / }).click();
    await button("Open operation source").click();
    assert.match(await page.locator(".td-source-excerpt").innerText(), /beta\(\)/);
    await button("Back").click();
    await button("Street").click();
    await gate(address).waitFor();
    // The gate controls can be ready while the software renderer is still
    // painting the room. Verify both sides of the camera transition.
    const street = dialog.locator('canvas[data-view="walk"]');
    await street.waitFor();
    await button("Map overview").click();
    await dialog.locator('canvas[data-view="map"]').waitFor();
    await button("Walk Bramblewick").click();
    await gate(address).waitFor();
    await street.waitFor();
    await button("Back to source").click();
    await button("Walk to file").waitFor();
    assert.equal(await page.locator("#file-source").textContent(), initial);
    await button("Explore Bramblewick").click();
    await gate(address).waitFor();
    const originalWalk = await gate(address).elementHandle();
    const second = JSON.stringify(["path", checkoutId, "beta.ts"]);
    const primary = await page.locator("#checkout option").first().getAttribute("value");
    await page.getByLabel("Walk to another door").selectOption(second);
    await gate(second).waitFor();
    await button("Projects").click();
    await page.getByLabel("Walk to checkout").selectOption(primary);
    await page.getByRole("region", { name: "Project street" }).waitFor();
    // The road into a project ends at the signpost on its own street.
    await gate(JSON.stringify(["path", primary, ""])).waitFor();
    await button("Projects").click();
    await page.getByLabel("Walk to checkout").selectOption(checkoutId);
    await gate(second).waitFor();
    await button("Enter building").waitFor();
    assert.equal(await originalWalk.evaluate(node => node.isConnected), true);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByLabel("Codex JSONL recording").setInputFiles({
      name: "activity.jsonl", mimeType: "application/jsonl", buffer: simultaneousRecording(),
    });
    await button("Replay").tap();
    const records = dialog.locator(".td-town-playback li");
    await records.nth(2).waitFor();
    const text = await records.allTextContents();
    assert.equal(text.length, 3);
    assert.ok(text.some(value => value.includes("completed") && value.includes("src/example.ts")));
    assert.equal(text.filter(value => value.includes("failed") && value.includes("Exit code 7")).length, 2);
    assert.doesNotMatch(text.join(" "), /private-/);
    for (const record of await records.all()) {
      const focus = record.getByRole("button");
      await focus.tap();
      assert.equal(await focus.getAttribute("aria-pressed"), "true");
      const box = await focus.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= 390 && box.height >= 44, JSON.stringify(box));
    }
    await button("Exit replay").tap();
    await button("Return to checkout").tap();
    await gate(second).waitFor();
    await writeFile(file, initial + "// changed\n");
    await button("Back to source").tap();
    await page.getByText(/The checkout changed/).waitFor();
    assert.equal(await page.locator("#file-source").textContent(), "");
    await writeFile(file, initial);
    await button("Refresh checkout").click();
    for (const withdrawn of [JSON.stringify([{ ...grant, state: "archived" }]), "{"]) {
      await select();
      await enter();
      await writeFile(registry, withdrawn);
      try {
        await button("Back to source").tap({ timeout: 3000 });
      } catch (error) {
        if (error.name !== "TimeoutError" || await dialog.isVisible()) throw error;
      }
      await dialog.waitFor({ state: "hidden" });
      await page.locator("#checkout option").first().waitFor({ state: "attached" });
      assert.equal(await page.locator("#checkout option").count(), 1);
      assert.notEqual(await page.locator("#checkout").inputValue(), checkoutId);
      assert.equal(await page.locator("#file-source").textContent(), "");
      await writeFile(registry, permissions);
      await button("Refresh checkout").click();
    }
    assert.deepEqual(errors, []);
    console.log("Installed Bramblewick source, gate, map, touch replay and withdrawal passed");
  } catch (error) {
    console.error("Refused reads: " + JSON.stringify(refusals));
    console.error("World canvases:", await dialog.locator("canvas").evaluateAll(nodes => nodes.map(canvas => ({
      scene: canvas.dataset.scene, view: canvas.dataset.view, visibility: getComputedStyle(canvas).visibility,
      buffer: [canvas.width, canvas.height], layout: [canvas.clientWidth, canvas.clientHeight],
    }))));
    console.error(errors, (await page.locator("body").innerText()).slice(-1500));
    throw error;
  } finally {
    await writeFile(file, initial);
    await writeFile(registry, permissions);
    await browser.close();
  }
}
