// Travels from the library to the harbor project, answers one of two equal
// approvals there and opens the file its thread changed in a linked worktree.
import assert from 'node:assert/strict';

export async function travel({ page, url, environmentId, projectId, harbor, button, shot }) {
  const { linked, project } = harbor;
  const pageOf = id => address => address.pathname === '/extensions/tracedecay/workspace/bramblewick' &&
    address.searchParams.get('projectId') === id;
  const ready = () => page.locator('.td-town[data-ready=true]').waitFor({ timeout: 60_000 });
  const focused = locator => locator.and(page.locator(':focus')).waitFor();

  await page.goto(`${url}/extensions/tracedecay/workspace/bramblewick?${new URLSearchParams({ environmentId, projectId })}`);
  await ready();
  // A reload would clear this. Travel has to happen inside the running app.
  await page.evaluate(() => { window.sameVisit = true; });
  await page.getByRole('combobox', { name: 'Project', exact: true }).selectOption(harbor.projectId);
  await button('Visit project').click();
  await page.waitForURL(pageOf(harbor.projectId));
  await ready();
  assert.equal(await page.evaluate(() => window.sameVisit), true, 'travel reloaded the app');
  await shot('harbor');

  // Both threads ask the same thing. Only their owners tell the requests apart.
  await button('Requests').first().click();
  const cardOf = ({ threadId }) => page.locator('li.td-squad-request').filter({ has: page.getByText(threadId, { exact: true }) });
  const requestOf = async thread => {
    await cardOf(thread).waitFor({ timeout: 60_000 });
    return cardOf(thread).locator('dt:text-is("Request") + dd').innerText();
  };
  const wanted = await requestOf(linked);
  const other = await requestOf(project);
  assert.notEqual(wanted, other);
  await shot('harbor-requests');
  const open = button('Open request', cardOf(linked));
  const row = page.locator(`[data-runtime-request-id="${wanted}"]`);
  const visitRequest = async () => {
    await open.click();
    await focused(row);
    // T3 opens the conversation over the world, which keeps its page.
    await page.getByRole('dialog').filter({ has: row }).waitFor();
    assert.ok(pageOf(harbor.projectId)(new URL(page.url())));
    assert.equal(await page.locator(`[data-runtime-request-id="${other}"]`).count(), 0);
  };
  const back = async () => {
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'detached' });
  };
  // Coming back without an answer returns to the control that opened the request.
  await visitRequest();
  await back();
  await focused(open);
  await visitRequest();
  await button('Approve', row).click();
  // The agent repeats the option it was given, so this is what the provider got.
  await page.getByText('Received library-once.', { exact: true }).waitFor();
  await row.waitFor({ state: 'detached' });
  await shot('harbor-answered');
  // The answered card is gone. Focus goes to the list that held it, and the other request still waits.
  await back();
  await cardOf(linked).waitFor({ state: 'detached' });
  await focused(page.getByRole('heading', { name: 'Attention', exact: true }));
  assert.equal(await requestOf(project), other);
  await shot('harbor-returned');

  // The resident of the linked worktree, and the file it changed there.
  await page.keyboard.press('Escape');
  await page.locator('.td-squad-attention').waitFor({ state: 'detached' });
  const map = button('Map overview');
  await map.or(button('Walk Bramblewick')).first().waitFor();
  if (await map.count()) await map.click();
  await button('Residents').click();
  await page.locator(`[data-resident-id='${JSON.stringify(['thread', linked.threadId])}']`).click();
  const resident = page.getByRole('region', { name: 'Selected agent' });
  await resident.getByText(harbor.branch).waitFor();
  // The first Escape returns to the roster, the second closes it.
  await page.keyboard.press('Escape');
  await resident.waitFor({ state: 'detached' });
  await page.keyboard.press('Escape');
  const inspect = button('Inspect current file');
  await inspect.click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('diffs-container').getByText(`export const berth = "${linked.berth}";`, { exact: true }).waitFor();
  assert.equal(await dialog.getByText(project.berth).count(), 0, "the project folder's file opened");
  const source = {
    path: await dialog.getAttribute('data-operator-path'),
    projectId: await dialog.getAttribute('data-operator-owner-project-id'),
    thread: await dialog.getAttribute('data-operator-owner-thread-key'),
  };
  assert.deepEqual(source, { path: 'quay/berths.ts', projectId: harbor.projectId, thread: `${environmentId}:${linked.threadId}` });
  await shot('harbor-source');
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  await focused(inspect);
  assert.ok(pageOf(harbor.projectId)(new URL(page.url())));
  return { projectId: harbor.projectId, answered: wanted, stillWaiting: other, option: 'library-once', branch: harbor.branch, source };
}
