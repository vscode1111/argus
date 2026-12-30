import { test, expect } from '@playwright/test';
import { node, snapshot, setup, sync, emit, requests, expandAgents, completeResume } from './fixtures/agent-graph-ui';
test('Agents remains pointer and keyboard reachable beside the session name', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 600 });
  await setup(page); await sync(page); await emit(page, { type: 'sessionLoaded', id: 'parent', messages: [] });
  const toggle = page.getByRole('button', { name: /^Agents, / });
  await toggle.click(); await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await toggle.focus(); await toggle.press('Enter'); await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.press('Enter'); await expect(toggle).toHaveAttribute('aria-expanded', 'true');
});
test('linked sessions follow the viewed identity and preserve multiple parents and navigation', async ({ page }) => {
  const graph = snapshot();
  Object.assign(graph.nodes[2], { selected: { model: 'inventory-model' } });
  await setup(page); await sync(page, graph); await emit(page, { type: 'sessionLoaded', id: 'parent', messages: [] });
  await expandAgents(page);
  const agents = page.getByRole('region', { name: 'Linked sessions' });
  await expect(agents.getByRole('button', { name: /Stock worker/ })).toHaveCount(1);
  await expect(agents.getByRole('button', { name: /Stock worker/ }).getByTitle('inventory-model')).toBeVisible();
  const toggle = page.locator('.headerLeft').getByRole('button', { name: 'Agents, 0 of 1 running' });
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await toggle.press('Enter');
  await expect(agents.getByRole('button', { name: /Stock worker/ })).toBeHidden();
  await toggle.press('Enter');
  await expect(agents.getByRole('button', { name: /Stock worker/ })).toBeVisible();
  await page.getByRole('button', { name: 'Hide session bar' }).click();
  await expect(agents).toBeHidden();
  await expect(page.getByRole('button', { name: 'Agent dashboard' })).toBeHidden();
  await expect(page.getByRole('button', { name: 'Agents, 0 of 1 running' })).toBeHidden();
  await page.getByRole('button', { name: 'Show session bar' }).click();
  await expect(page.getByRole('button', { name: 'Agent dashboard' })).toBeVisible();
  await expect(toggle).toBeVisible();
  await expect(agents.getByRole('button', { name: /Stock worker/ })).toBeVisible();
  await expect(agents.getByRole('img', { name: 'Needs input' })).toBeVisible(); await expect(agents).not.toContainText('Choose section'); await expect(agents.getByRole('img', { name: 'Review an approval' })).toBeVisible(); await expect(agents.getByRole('img', { name: 'Last: Turn finished' })).toBeVisible();
  await expect(agents).not.toContainText('Turn finished'); // shown as an icon, the wording lives in its name and tooltip
  await emit(page, { type: 'sessionLoaded', id: 'child', messages: [] });
  // Parents sit on the header line, outside the linked-sessions panel, which a worker hides entirely.
  const parentLinks = page.getByRole('group', { name: 'Parent sessions' });
  await expect(page.locator('.headerLeft').getByRole('group', { name: 'Parent sessions' })).toBeVisible();
  await expect(parentLinks.getByRole('button', { name: /Inventory coordinator/ })).toBeVisible();
  await expect(parentLinks.getByRole('button', { name: /Quality coordinator/ })).toBeVisible();
  await expect(agents).toBeHidden();
  if (process.env.ARGUS_STAGE6_ARTIFACTS) await page.screenshot({ path: process.env.ARGUS_STAGE6_ARTIFACTS + '/parents.png' });
  await parentLinks.getByRole('button', { name: /Inventory coordinator/ }).focus(); await page.keyboard.press('Enter');
  await expect.poll(async () => (await requests(page)).filter(m => m.type === 'resumeSession').at(-1)?.id).toBe('parent');
  await expect(agents).toBeHidden();
});
test('Escape opens the first parent after any open modal has closed', async ({ page }) => {
  await setup(page);
  await sync(page);
  await emit(page, { type: 'sessionLoaded', id: 'child', messages: [] });
  await expect(page.getByRole('button', { name: /Inventory coordinator/ })).toBeVisible();
  await page.getByRole('button', { name: 'Company goals' }).click();
  const dialog = page.getByRole('dialog', { name: 'Company goals' });
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  expect((await requests(page)).filter(message => message.type === 'resumeSession')).toHaveLength(0);

  await page.getByRole('button', { name: 'Hide session bar' }).click();
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await requests(page)).filter(message => message.type === 'resumeSession').map(message => message.id))
    .toEqual(['parent']);
});
test('pending requests use a short accessible indicator without exposing question text', async ({ page }) => {
  const question = 'Which inventory changes should be included in the next warehouse report? '.repeat(6).trim();
  const value = snapshot();
  Object.assign(value.nodes[0], { pendingInteraction: { title: 'Inventory review', questions: [{ question }] } });
  Object.assign(value.nodes[2], { pendingInteraction: { title: 'Inventory review', questions: [{ question }] } });
  await setup(page);
  await sync(page, value);
  const panel = page.getByRole('region', { name: 'Linked sessions' });
  for (const id of ['parent']) {
    await emit(page, { type: 'sessionLoaded', id, messages: [] });
    await expandAgents(page);
    for (const width of [320, 768, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await expect(panel.getByText(question, { exact: true })).toHaveCount(0);
      await expect(panel.getByRole('img', { name: 'Review an approval' })).toBeVisible();
      await expect(panel.getByRole('img', { name: 'Last: Turn finished' }).first()).toHaveAttribute('title', 'Last: Turn finished');
    }
  }
  // On the header line a parent stays one line high; its question and last event move to the tooltip.
  await emit(page, { type: 'sessionLoaded', id: 'child', messages: [] });
  const chip = page.getByRole('group', { name: 'Parent sessions' }).getByRole('button', { name: /Inventory coordinator/ });
  await expect(chip).not.toHaveAttribute('title', new RegExp(question.slice(0, 40)));
  await expect(chip.getByRole('img', { name: 'Review an approval' })).toBeVisible();
  await expect(chip).toHaveAttribute('title', /Last: Turn finished/);
  for (const width of [320, 768, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    expect((await chip.boundingBox())!.height).toBeLessThanOrEqual(24);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
});
test('company goals use graph pushes with coordinator heading and no five-second polling', async ({ page }) => {
  await setup(page); await sync(page); await page.getByRole('button', { name: 'Company goals' }).click();
  const dialog = page.getByRole('dialog', { name: 'Company goals' });
  await expect(dialog).toContainText('Inventory delivery'); await expect(dialog).toContainText('important'); await expect(dialog).toContainText('Inventory coordinator');
  await emit(page, { type: 'agentGraph', baseRevision: { epoch: 'inventory', seq: 1 }, revision: { epoch: 'inventory', seq: 2 },
    upsert: { nodes: [{ ...node('child', 'Stock worker'), status: 'running' }], edges: [], scopes: [] }, remove: { nodes: [], edges: [], scopes: [] } });
  await expect(dialog).toContainText('Running');
  await page.waitForTimeout(5200);
  expect((await requests(page)).filter(m => m.type === 'getOrchestratorGoals')).toHaveLength(0);
  expect((await requests(page)).filter(m => m.type === 'getAgentGraph')).toHaveLength(1);
});
test('revision gaps and reconnect require a fresh correlated snapshot and ignore late replies', async ({ page }) => {
  await setup(page); await sync(page); await emit(page, { type: 'sessionLoaded', id: 'parent', messages: [] });
  // Expanded first: in a collapsed panel the children are hidden, so the stale-reply
  // toHaveCount(0) below would pass whether or not the late snapshot was applied.
  await expandAgents(page);
  await expect(page.getByRole('button', { name: /Stock worker/ })).toBeVisible();
  const old = (await requests(page)).find(m => m.type === 'getAgentGraph');
  await emit(page, { type: 'agentGraph', baseRevision: { epoch: 'inventory', seq: 9 }, revision: { epoch: 'inventory', seq: 10 }, upsert: {}, remove: {} });
  await expect.poll(async () => (await requests(page)).filter(m => m.type === 'getAgentGraph').length).toBe(2);
  await emit(page, { type: 'agentGraph', requestId: old.requestId, ok: true, snapshot: snapshot() });
  await expect(page.getByRole('button', { name: /Stock worker/ })).toHaveCount(0);
  await sync(page); await expect(page.getByRole('button', { name: /Stock worker/ })).toBeVisible();
  await emit(page, { type: 'ws_status', connected: false }); await emit(page, { type: 'ws_status', connected: true });
  await expect.poll(async () => (await requests(page)).filter(m => m.type === 'getAgentGraph').length).toBe(3);
  const q = (await requests(page)).filter(m => m.type === 'getAgentGraph').at(-1);
  await emit(page, { type: 'agentGraph', requestId: q.requestId, ok: false });
  await expect(page.getByRole('region', { name: 'Linked sessions' })).toContainText('unavailable');
  await page.getByRole('button', { name: 'Retry linked sessions' }).click(); await sync(page);
  await expect(page.getByRole('button', { name: /Stock worker/ })).toBeVisible();
});
test('removed nodes, duplicate revisions and unknown runtime do not invent progress or goal completion', async ({ page }) => {
  await setup(page); await emit(page, { type: 'sessionLoaded', id: 'parent', messages: [] });
  await expect(page.getByRole('region', { name: 'Linked sessions' })).toContainText('Loading');
  const value = snapshot(); Object.assign(value.nodes[2], { live: false, status: null, pendingInteraction: null }); await sync(page, value);
  await expandAgents(page);
  await expect(page.getByRole('region', { name: 'Linked sessions' }).getByRole('img', { name: 'Unknown' })).toBeVisible();
  await emit(page, { type: 'agentGraph', baseRevision: value.revision, revision: { epoch: 'inventory', seq: 2 },
    upsert: { nodes: [], edges: [], scopes: [] }, remove: { nodes: ['child'], edges: ['a', 'b', 'c'], scopes: [] } });
  await expect(page.getByRole('region', { name: 'Linked sessions' })).toContainText('No children assigned');
  await emit(page, { type: 'agentGraph', baseRevision: value.revision, revision: { epoch: 'inventory', seq: 2 },
    upsert: { nodes: value.nodes, edges: value.edges, scopes: [] }, remove: { nodes: [], edges: [], scopes: [] } });
  await expect(page.getByRole('region', { name: 'Linked sessions' })).toContainText('No children assigned');
  await page.getByRole('button', { name: 'Company goals' }).click();
  const dialog = page.getByRole('dialog', { name: 'Company goals' }); await expect(dialog).toContainText('active'); await expect(dialog).toContainText('Unknown');
});
test('linked sessions remain readable and keyboard accessible at supported widths', async ({ page }) => {
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await setup(page); await sync(page); await emit(page, { type: 'sessionLoaded', id: 'parent', messages: [] });
  await expandAgents(page);
  for (const width of [320, 768, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    const panel = page.getByRole('region', { name: 'Linked sessions' });
    await panel.getByRole('button', { name: /Stock worker/ }).focus(); await expect(panel.getByRole('button')).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const contrast = await panel.getByRole('button').evaluate(button => {
      const style = getComputedStyle(button), rgb = (value: string) => value.match(/\d+/g)!.slice(0, 3).map(Number);
      const luminance = (color: number[]) => color.map(c => { const n = c / 255; return n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4; }).reduce((sum, c, i) => sum + c * [.2126, .7152, .0722][i], 0);
      const fg = luminance(rgb(style.color)), bg = luminance(rgb(style.backgroundColor));
      return (Math.max(fg, bg) + .05) / (Math.min(fg, bg) + .05);
    });
    expect(contrast).toBeGreaterThanOrEqual(4.5);
    await page.screenshot({ path: process.env.ARGUS_STAGE6_ARTIFACTS ? process.env.ARGUS_STAGE6_ARTIFACTS + '/agents-' + width + '.png' : test.info().outputPath('agents-' + width + '.png') });
  }
  await emit(page, { type: 'sessionLoaded', id: 'child', messages: [] });
  for (const width of [320, 768, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(page.getByRole('group', { name: 'Parent sessions' })).toContainText('Quality coordinator');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: process.env.ARGUS_STAGE6_ARTIFACTS ? process.env.ARGUS_STAGE6_ARTIFACTS + '/parents-' + width + '.png' : test.info().outputPath('parents-' + width + '.png') });
  }
  await emit(page, { type: 'sessionLoaded', id: 'parent', messages: [] });
  await page.getByRole('button', { name: 'Company goals' }).click();
  await expect(page.getByRole('dialog', { name: 'Company goals' })).toBeVisible();
  await page.screenshot({ path: process.env.ARGUS_STAGE6_ARTIFACTS ? process.env.ARGUS_STAGE6_ARTIFACTS + '/goals.png' : test.info().outputPath('goals.png') });
  expect(errors).toEqual([]);
});
test('a reconnect batched in one render still renews the socket subscription', async ({ page }) => {
  await setup(page); await sync(page);
  await page.evaluate(() => {
    for (const connected of [false, true]) window.dispatchEvent(new MessageEvent('message', { data: { type: 'ws_status', connected } }));
  });
  await expect.poll(async () => (await requests(page)).filter(m => m.type === 'getAgentGraph').length).toBe(2);
});

test('agent card backgrounds follow live status changes', async ({ page }) => {
  await setup(page);
  await sync(page);
  await emit(page, { type: 'sessionLoaded', id: 'parent', messages: [] });
  await expandAgents(page);
  const card = page.getByRole('region', { name: 'Linked sessions' }).getByRole('button', { name: /Stock worker/ });
  await expect(card.getByRole('img', { name: 'Needs input' })).toBeVisible();
  const states = [
    [null, 'Unknown', ''],
    ['idle', 'Idle', '--fg'],
    ['running', 'Running', '--vscode-charts-green', 34],
    ['error', 'Error', '--error-fg'],
    ['needs-input', 'Needs input', '--vscode-charts-yellow'],
    ['stopped', 'Stopped', '--stopped-fg'],
  ] as const;
  const backgrounds: Record<string, { normal: string; expected: string; hovered: string; expectedHover: string }> = {};
  for (const [index, [status, label, accent, tint = 20]] of states.entries()) {
    await emit(page, { type: 'agentGraph', baseRevision: { epoch: 'inventory', seq: index + 1 },
      revision: { epoch: 'inventory', seq: index + 2 }, upsert: { nodes: [{ ...node('child', 'Stock worker'), status }], edges: [], scopes: [] }, remove: { nodes: [], edges: [], scopes: [] } });
    await expect(card.getByRole('img', { name: label })).toHaveAttribute('title', label);
    const running = status === 'running' ? 1 : 0;
    await expect(page.getByRole('button', { name: `Agents, ${running} of 1 running` })).toContainText(`${running}/1`);
    const sample = await card.evaluate((element, { color, tint }) => {
      const probe = document.createElement('span');
      element.append(probe);
      probe.style.backgroundColor = color ? `color-mix(in srgb, var(${color}) ${tint}%, var(--tool-bg))` : 'var(--tool-bg)';
      const expected = getComputedStyle(probe).backgroundColor;
      probe.style.backgroundColor = color ? `color-mix(in srgb, var(${color}) ${tint + 8}%, var(--tool-bg))` : 'var(--assistant-bg)';
      const expectedHover = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return { normal: getComputedStyle(element).backgroundColor, expected, expectedHover };
    }, { color: accent, tint });
    await card.hover();
    backgrounds[label] = { ...sample, hovered: await card.evaluate(element => getComputedStyle(element).backgroundColor) };
    await page.mouse.move(0, 0);
  }
  for (const [label, { normal, expected, hovered, expectedHover }] of Object.entries(backgrounds)) {
    expect.soft(normal, label).toBe(expected);
    expect.soft(hovered, `${label} on hover`).toBe(expectedHover);
  }
});

test('children are ordered by latest activity and only the first row shows until scrolled', async ({ page }) => {
  const value = snapshot();
  const children = [
    { ...node('w-old', 'Oldest worker'), lastEventAt: null, transcriptAt: 1000 },
    { ...node('w-live', 'Live worker'), lastEventAt: 9000, transcriptAt: 2000 },
    { ...node('w-disk', 'Disk worker'), lastEventAt: null, transcriptAt: 8000 },
    { ...node('w-none', 'Unknown worker'), lastEventAt: null, transcriptAt: null },
    ...Array.from({ length: 8 }, (_, i) => ({ ...node(`w-${i}`, `Filler worker ${i}`), lastEventAt: 3000 + i })),
  ];
  value.nodes.push(...children as any);
  value.edges.push(...children.map(child => ({ id: 'e-' + child.id, from: 'parent', to: child.id, kind: 'delegates' })) as any);
  await page.setViewportSize({ width: 900, height: 800 });
  await setup(page); await sync(page, value); await emit(page, { type: 'sessionLoaded', id: 'parent', messages: [] });
  await expandAgents(page);
  const list = page.getByTestId('agent-children');
  const titles = list.getByRole('button');
  await expect(titles).toHaveCount(13);
  const order = await titles.evaluateAll(buttons => buttons.map(b => b.textContent?.match(/(\w+ worker(?: \d)?)/)?.[1]));
  // The fixture's own child (Stock worker) needs input, so it leads despite the oldest activity.
  expect(order.slice(0, 4)).toEqual(['Stock worker', 'Live worker', 'Disk worker', 'Filler worker 7']);
  expect(order.slice(-3)).toEqual(['Filler worker 0', 'Oldest worker', 'Unknown worker']);
  const box = await list.evaluate(el => {
    const first = el.firstElementChild!.getBoundingClientRect();
    return { client: el.clientHeight, scroll: el.scrollHeight, first: first.height };
  });
  expect(Math.abs(box.client - box.first)).toBeLessThanOrEqual(1);
  expect(box.scroll).toBeGreaterThan(box.client);
  // Control: with a single row of children there is nothing to scroll. A fresh snapshot needs a
  // fresh request: a reply to the already-answered one is ignored as late.
  await emit(page, { type: 'ws_status', connected: false }); await emit(page, { type: 'ws_status', connected: true });
  await expect.poll(async () => (await requests(page)).filter(m => m.type === 'getAgentGraph').length).toBe(2);
  await sync(page);
  await expect(titles).toHaveCount(1);
  expect(await list.evaluate(el => el.scrollHeight <= el.clientHeight + 1)).toBe(true);
});

test('running children lead and keep their places while their events interleave', async ({ page }) => {
  const value = snapshot();
  const now = Date.now();
  const running = (id: string, title: string, startedAt: number, lastEventAt: number) => ({ ...node(id, title), status: 'running',
    lastEventAt, turn: { startedAt, endedAt: null, inputTokens: 1, outputTokens: 1 } });
  const children = [
    running('w-a', 'Alpha worker', now - 60000, now - 2000),
    running('w-b', 'Beta worker', now - 30000, now - 1000),
    // Control: an idle child with fresher activity than both still sorts after them.
    { ...node('w-idle', 'Idle worker'), lastEventAt: now },
  ];
  value.nodes.push(...children as any);
  value.edges.push(...children.map(child => ({ id: 'e-' + child.id, from: 'parent', to: child.id, kind: 'delegates' })) as any);
  await setup(page); await sync(page, value); await emit(page, { type: 'sessionLoaded', id: 'parent', messages: [] });
  await expandAgents(page);
  const titles = page.getByTestId('agent-children').getByRole('button');
  const order = () => titles.evaluateAll(buttons => buttons.map(b => b.textContent?.match(/(\w+ worker)/)?.[1]));
  const expected = ['Beta worker', 'Alpha worker', 'Stock worker', 'Idle worker'];
  await expect.poll(order).toEqual(expected);
  // Alpha now has the latest event; the old activity order would move it ahead of Beta.
  await emit(page, { type: 'agentGraph', baseRevision: { epoch: 'inventory', seq: 1 }, revision: { epoch: 'inventory', seq: 2 },
    upsert: { nodes: [running('w-a', 'Alpha worker', now - 60000, now + 500)], edges: [], scopes: [] }, remove: { nodes: [], edges: [], scopes: [] } });
  await expect(titles.filter({ hasText: 'Alpha worker' })).toHaveCount(1);
  await expect.poll(order).toEqual(expected);
  // A finished turn leaves the leading group and falls back to activity order.
  await emit(page, { type: 'agentGraph', baseRevision: { epoch: 'inventory', seq: 2 }, revision: { epoch: 'inventory', seq: 3 },
    upsert: { nodes: [{ ...node('w-b', 'Beta worker'), status: 'idle', lastEventAt: now - 1000 }], edges: [], scopes: [] }, remove: { nodes: [], edges: [], scopes: [] } });
  await expect.poll(order).toEqual(['Alpha worker', 'Stock worker', 'Idle worker', 'Beta worker']);
});

test('the sub-session panel opens collapsed and stays open only while moving through it', async ({ page }) => {
  const value = snapshot();
  await setup(page); await sync(page, value);
  await emit(page, { type: 'sessionLoaded', id: 'parent', messages: [] });
  const toggle = page.getByRole('button', { name: /^Agents, \d+ of \d+ running$/ });
  const panel = page.getByRole('region', { name: 'Linked sessions' });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(panel.getByRole('button', { name: /Stock worker/ })).toBeHidden();
  // Expanded, then moving to a child through the panel and back by Escape keeps it open.
  await toggle.click();
  await panel.getByRole('button', { name: /Stock worker/ }).click();
  await expect.poll(async () => (await requests(page)).filter(m => m.type === 'resumeSession').at(-1)?.id).toBe('child');
  await completeResume(page, 'child');
  await expect(page.getByRole('group', { name: 'Parent sessions' }).getByRole('button', { name: /Inventory coordinator/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await requests(page)).filter(m => m.type === 'resumeSession').at(-1)?.id).toBe('parent');
  await completeResume(page, 'parent');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(panel.getByRole('button', { name: /Stock worker/ })).toBeVisible();
  // A session opened from anywhere else (history, deep link, another panel) starts collapsed again.
  await emit(page, { type: 'sessionLoaded', id: 'second', messages: [] });
  await emit(page, { type: 'sessionLoaded', id: 'parent', messages: [] });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  // Control: moving through the panel while it is collapsed does not open it.
  await emit(page, { type: 'sessionLoaded', id: 'child', messages: [] });
  await page.getByRole('group', { name: 'Parent sessions' }).getByRole('button', { name: /Inventory coordinator/ }).click();
  await completeResume(page, 'parent');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
});

test('status icons are vertically centred on the card title', async ({ page }) => {
  const value = snapshot();
  value.nodes.push({ ...node('wrap', 'A long worker title that has to wrap onto a second line'), status: 'running' } as any);
  value.edges.push({ id: 'w', from: 'parent', to: 'wrap', kind: 'delegates' } as any);
  await page.setViewportSize({ width: 900, height: 800 });
  await setup(page); await sync(page, value); await emit(page, { type: 'sessionLoaded', id: 'parent', messages: [] });
  await expandAgents(page);
  const offsets = await page.getByTestId('agent-children').evaluate(list => [...list.children].map(card => {
    const title = card.firstElementChild!.getBoundingClientRect();
    const status = [...card.children].find(child => child.getAttribute('role') === 'img')!.getBoundingClientRect();
    return Math.abs((title.top + title.height / 2) - (status.top + status.height / 2));
  }));
  expect(offsets).toHaveLength(2);
  for (const offset of offsets) expect(offset).toBeLessThanOrEqual(1);
});

test('returning from a sub-session restores the scroll position of the children list', async ({ page }) => {
  const value = snapshot();
  const workers = Array.from({ length: 30 }, (_, i) => ({ ...node(`k${i}`, `Worker ${String(i).padStart(2, '0')}`), lastEventAt: null, transcriptAt: 5000 - i }));
  value.nodes.push(...workers as any);
  value.edges.push(...workers.map(w => ({ id: 'e-' + w.id, from: 'parent', to: w.id, kind: 'delegates' })) as any);
  await page.setViewportSize({ width: 1200, height: 800 });
  await setup(page); await sync(page, value); await emit(page, { type: 'sessionLoaded', id: 'parent', messages: [] });
  await expandAgents(page);
  const list = page.getByTestId('agent-children');
  await list.evaluate(el => { el.scrollTop = el.clientHeight * 3; });
  await expect.poll(() => list.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  const before = await list.evaluate(el => el.scrollTop);
  await page.getByRole('button', { name: /Worker 17/ }).click();
  await completeResume(page, 'k17');
  await expect(list).toHaveCount(0); // the list unmounts while the child is shown, which is what lost the position
  // The list is also absent during the loading gap, so wait for the child view itself:
  // an Escape that lands before it commits has no parent to go to and is dropped.
  await expect(page.getByRole('group', { name: 'Parent sessions' }).getByRole('button', { name: /Inventory coordinator/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await completeResume(page, 'parent');
  await expect.poll(() => list.evaluate(el => el.scrollTop)).toBe(before);
  // Arriving some other way opens collapsed; expanding still lands on the remembered position.
  await emit(page, { type: 'sessionLoaded', id: 'second', messages: [] });
  await emit(page, { type: 'sessionLoaded', id: 'parent', messages: [] });
  await expandAgents(page);
  await expect.poll(() => list.evaluate(el => el.scrollTop)).toBe(before);
});

test('cards show the turn time and tokens as a second line, ticking only while running', async ({ page }) => {
  const value = snapshot();
  const now = Date.now();
  Object.assign(value.nodes[2], { status: 'running', pendingInteraction: null, lastEventAt: now - 4000,
    turn: { startedAt: now - 13000, endedAt: null, inputTokens: 442730, outputTokens: 191 } });
  value.nodes.push({ ...node('done-worker', 'Finished worker'), lastEventAt: now - 5000,
    turn: { startedAt: now - 200000, endedAt: now - 5000, inputTokens: 1200, outputTokens: 80 },
    sessionTotals: { requests: 1, durationMs: 10000, running: false, sampledAt: now } } as any);
  value.nodes.push({ ...node('no-turn', 'Restarted worker'), turn: null, lastEventSummary: null } as any);
  value.edges.push(...['done-worker', 'no-turn'].map(id => ({ id: 'e-' + id, from: 'parent', to: id, kind: 'delegates' })) as any);
  await setup(page); await sync(page, value); await emit(page, { type: 'sessionLoaded', id: 'parent', messages: [] });
  await expandAgents(page);
  const panel = page.getByRole('region', { name: 'Linked sessions' });
  const running = panel.getByRole('button', { name: /Stock worker/ }).getByTestId('turn-stats');
  const finished = panel.getByRole('button', { name: /Finished worker/ }).getByTestId('turn-stats');
  const [expectedRunningTokens, expectedFinishedTokens] = await page.evaluate(() => [(442730).toLocaleString(), (1200).toLocaleString()]);
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  await expect(running).toHaveText(new RegExp(`^${esc(expectedRunningTokens)} ↓ 191 ↑ 1\\d+s \\(\\d+s\\)$`));
  const finishedStats = `${expectedFinishedTokens} ↓ 80 ↑ 3m 15s`;
  await expect(finished).toHaveText(finishedStats);
  const first = await running.textContent();
  await expect.poll(() => running.textContent(), { timeout: 3000 }).not.toBe(first);
  await expect(finished).toHaveText(finishedStats); // a finished turn does not tick
  await expect(panel.getByRole('button', { name: /Restarted worker/ }).getByTestId('turn-stats')).toHaveCount(0);
  const finishedCard = panel.getByRole('button', { name: /Finished worker/ });
  await expect(finishedCard.getByText('1 | 0m', { exact: true })).toBeVisible();
  const layout = await finishedCard.evaluate(card => {
    const box = card.getBoundingClientRect(), title = card.firstElementChild!.getBoundingClientRect();
    const icon = card.querySelector('[aria-label^="Last:"]')!.getBoundingClientRect();
    const stats = card.querySelector('[data-testid="turn-stats"]')!.getBoundingClientRect();
    const totals = card.querySelector('[data-testid="session-totals"]')!.getBoundingClientRect();
    const centerY = (rect: DOMRect) => rect.top + rect.height / 2;
    return {
      iconLeft: Math.round(icon.left - title.left),
      belowTitle: icon.top >= title.bottom - 1,
      sameRow: Math.abs(centerY(icon) - centerY(stats)) <= 2 && Math.abs(centerY(stats) - centerY(totals)) <= 2,
      statsGap: Math.round(stats.left - icon.right),
      rightGap: Math.round(box.right - totals.right),
    };
  });
  expect(layout.iconLeft).toBe(0);
  expect(layout.belowTitle).toBe(true);
  expect(layout.sameRow).toBe(true);
  expect(layout.statsGap).toBeLessThanOrEqual(8);
  expect(layout.rightGap).toBeLessThanOrEqual(12);
  // Cards with and without a second line share a row; their titles start at the same height.
  const tops = await page.getByTestId('agent-children').evaluate(list => {
    const cards = [...list.children] as HTMLElement[];
    const rowTop = cards[0].getBoundingClientRect().top;
    return cards.filter(card => Math.abs(card.getBoundingClientRect().top - rowTop) < 1)
      .map(card => ({ lines: card.querySelector('[data-testid="turn-stats"]') ? 2 : 1, top: Math.round(card.firstElementChild!.getBoundingClientRect().top) }));
  });
  expect(new Set(tops.map(t => t.lines)).size).toBe(2);
  expect(new Set(tops.map(t => t.top)).size).toBe(1);
});

test('sub-session cards keep one width whatever the panel width', async ({ page }) => {
  const value = snapshot();
  const workers = Array.from({ length: 3 }, (_, i) => node(`w${i}`, `Worker ${i}`));
  value.nodes.push(...workers as any);
  value.edges.push(...workers.map(w => ({ id: 'e-' + w.id, from: 'parent', to: w.id, kind: 'delegates' })) as any);
  await page.setViewportSize({ width: 1300, height: 600 });
  await setup(page); await sync(page, value); await emit(page, { type: 'sessionLoaded', id: 'parent', messages: [] });
  await expandAgents(page);
  const list = page.getByTestId('agent-children');
  await expect(list.getByRole('button')).toHaveCount(4);
  const width = () => list.evaluate(el => Math.round(el.firstElementChild!.getBoundingClientRect().width));
  const wide = await width();
  // A typical orchestrated title fits on one line beside the provider and status icons.
  await emit(page, { type: 'agentGraph', baseRevision: value.revision, revision: { epoch: 'inventory', seq: 2 },
    upsert: { nodes: [{ ...node('w0', 'b2badm-6264-sentry-work'), status: 'needs-input' }], edges: [], scopes: [] }, remove: { nodes: [], edges: [], scopes: [] } });
  const title = list.getByRole('button', { name: /b2badm-6264-sentry-work/ }).getByText('b2badm-6264-sentry-work');
  await expect(title).toBeVisible();
  // One line, with room to spare: at 210px this title fit with 0.2px left over, so a slightly wider
  // font rendering (the user's browser) wrapped it while this one did not.
  const fit = await title.evaluate(el => {
    const row = el.parentElement!, icon = row.firstElementChild!.getBoundingClientRect();
    const slack = row.getBoundingClientRect().width - el.getBoundingClientRect().width - icon.width - parseFloat(getComputedStyle(row).columnGap);
    return { lines: el.getClientRects().length, slack: Math.round(slack) };
  });
  expect(fit.lines).toBe(1);
  expect(fit.slack).toBeGreaterThanOrEqual(24);
  // Widths between whole columns used to stretch every card by the leftover share of the row.
  for (const viewport of [1000, 870, 700, 560]) {
    await page.setViewportSize({ width: viewport, height: 600 });
    await expect.poll(width, { message: `viewport ${viewport}` }).toBe(wide);
  }
  // Control: a panel narrower than one card still shrinks it to the row.
  await page.setViewportSize({ width: 200, height: 600 });
  await expect.poll(() => list.evaluate(el => Math.abs(el.firstElementChild!.getBoundingClientRect().width - el.clientWidth) <= 1)).toBe(true);
  expect(await width()).toBeLessThan(wide);
});

test('a lone sub-session card keeps the width of one card in a full row', async ({ page }) => {
  await page.setViewportSize({ width: 1300, height: 600 });
  await setup(page); await sync(page); await emit(page, { type: 'sessionLoaded', id: 'parent', messages: [] });
  await expandAgents(page);
  const list = page.getByTestId('agent-children');
  const single = await list.evaluate(el => ({ card: el.firstElementChild!.getBoundingClientRect().width, list: el.getBoundingClientRect().width }));
  // Control: a full row at the same width.
  const value = snapshot();
  const workers = Array.from({ length: 10 }, (_, i) => node(`w${i}`, `Worker ${i}`));
  value.nodes.push(...workers as any);
  value.edges.push(...workers.map(w => ({ id: 'e-' + w.id, from: 'parent', to: w.id, kind: 'delegates' })) as any);
  await emit(page, { type: 'agentGraph', baseRevision: value.revision, revision: { epoch: 'inventory', seq: 2 },
    upsert: { nodes: workers, edges: value.edges.slice(-10), scopes: [] }, remove: { nodes: [], edges: [], scopes: [] } });
  await expect(list.getByRole('button')).toHaveCount(11);
  const full = await list.evaluate(el => el.firstElementChild!.getBoundingClientRect().width);
  expect(single.card).toBeLessThan(single.list / 2);
  expect(Math.abs(single.card - full)).toBeLessThanOrEqual(4);
  // A panel narrower than one card still gives the lone card the whole row.
  await page.setViewportSize({ width: 200, height: 600 });
  await expect.poll(() => list.evaluate(el => Math.abs(el.firstElementChild!.getBoundingClientRect().width - el.clientWidth) <= 4)).toBe(true);
});

test('a long agent card title stops at two lines and keeps the full text in its tooltip', async ({ page }) => {
  await setup(page);
  await sync(page);
  await emit(page, { type: 'sessionLoaded', id: 'parent', messages: [] });
  await expandAgents(page);
  const long = 'Independent code review, Recheck 2, for the inventory ledger: warehouse records were labelled with the wrong supplier. ' +
    'You replace a previous reviewer and must recheck every finding before the stock count closes.';
  await emit(page, { type: 'agentGraph', baseRevision: { epoch: 'inventory', seq: 1 }, revision: { epoch: 'inventory', seq: 2 },
    upsert: { nodes: [node('child', long)], edges: [], scopes: [] }, remove: { nodes: [], edges: [], scopes: [] } });
  const title = page.getByRole('region', { name: 'Linked sessions' }).getByTitle(long);
  await expect(title).toBeVisible();
  const box = await title.evaluate(element => {
    const style = getComputedStyle(element);
    return { height: element.getBoundingClientRect().height, line: parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.4,
      clipped: element.scrollHeight > element.clientHeight };
  });
  expect(box.height).toBeLessThanOrEqual(box.line * 2 + 1);
  expect(box.clipped).toBe(true);
});
