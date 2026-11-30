import { test, expect, type Page } from './helpers/fixtures'
import { installTauriMock, invokedCalls, type TauriMockOptions } from './helpers/tauriMock'
import { selectRailMode } from './helpers/sections'

// The Kubernetes mode with a stubbed kubectl: the panel's contract is the set of
// invokes it makes and the shapes it reads, so these specs drive the real
// component and assert what reached the backend.

const CONTEXTS = [
  { name: 'prod', cluster: 'c1', user: 'u1', namespace: 'apps', current: true },
  { name: 'dev', cluster: 'c2', user: 'u2', current: false },
]

const NAMESPACES = [
  { name: 'apps', status: 'Active' },
  { name: 'default', status: 'Active' },
]

const POD = {
  kind: 'pods',
  name: 'web-0',
  namespace: 'apps',
  status: 'Running',
  ready: '1/1',
  restarts: 2,
  detail: 'nginx:1.29',
  node: 'node-1',
  containers: ['web'],
  createdAt: '2026-10-01T00:00:00Z',
}

/**
 * The panel opens in All namespaces. Tests that assert a namespace-scoped
 * command select `apps` explicitly; pass `null` to keep the default.
 */
async function boot(
  page: Page,
  namespace: string | null = 'apps',
  resources: Record<string, unknown[]> = { pods: [POD] },
  extra: TauriMockOptions = {},
) {
  await installTauriMock(page, {
    k8sContexts: CONTEXTS,
    k8sNamespaces: NAMESPACES,
    k8sResources: resources,
    k8sYaml: 'apiVersion: v1\nkind: Pod\nmetadata:\n  name: web-0\n',
    // logfmt line so the one-shot read also proves plain-log highlighting is
    // wired into this viewer (the stream below stays plain text).
    k8sLogs: 'time=2026-11-28T10:00:00Z level=info msg="one-shot web-0 log"\n',
    // Two drains, then the stream reports itself ended — enough to prove the viewer
    // appends across polls instead of replacing its buffer each time.
    k8sLogChunks: [['hello from '], ['web-0\n']],
    ...extra,
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await selectRailMode(page, 'k8s')
  const ns = page.locator('.k8s-select').nth(1)
  await expect(ns).toBeEnabled()
  if (namespace !== null) await ns.selectOption(namespace)
}

const menuItem = (page: Page, text: RegExp) =>
  page.locator('.context-menu .context-menu-item').filter({ hasText: text })

test('the panel opens in All namespaces and shows the row YAML', async ({ page }) => {
  await boot(page, null)

  // Context defaults to the kubeconfig's current one; the namespace selector
  // starts on All namespaces, not the context's own default (`apps`).
  await expect(page.locator('.k8s-select').first()).toHaveValue('prod')
  await expect(page.locator('.k8s-select').nth(1)).toHaveValue('*')

  const row = page.locator('.k8s-item')
  await expect(row).toHaveCount(1)
  await expect(row).toContainText('web-0')
  await expect(row.locator('.k8s-state-mark.ok')).toHaveCount(1)
  await expect(row.locator('.k8s-state-mark')).toHaveAttribute('title', 'Status: Running')
  await expect(page.locator('.k8s-scope-ver')).toContainText('v1.31.0')
  await expect(row).toContainText('1/1')
  // The image and the node are separate lines, not one "image · node" string.
  await expect(row.locator('.k8s-detail')).toHaveText('nginx:1.29')
  await expect(row.locator('.k8s-node')).toHaveText('node-1')

  // The manifest opens as a tab, not as a dialog over the rail it was picked from.
  await row.click()
  // Monaco renders the manifest with YAML highlighting; its visible lines carry the
  // text of the object.
  await expect(page.locator('.k8s-tab-overlay .monaco-editor')).toContainText('kind: Pod')
  await expect(page.locator('.tab-item.active')).toContainText('web-0')
  await expect(page.locator('.k8s-modal')).toHaveCount(0)
  // Re-opening the same object focuses its tab instead of stacking a second one.
  await page.locator('.k8s-item').click()
  await expect(page.locator('.tab-item', { hasText: 'web-0' })).toHaveCount(1)

  const named = (await invokedCalls(page)).filter((c) => c.cmd === 'k8s_list_resources')
  // All namespaces is sent as `null` (kubectl's --all-namespaces).
  expect(named[0]?.args).toMatchObject({ kind: 'pods', namespace: null, context: 'prod' })
})

test('shows the cluster version and a leading status dot on each row', async ({ page }) => {
  await boot(page, 'apps', {
    pods: [
      { ...POD, restarts: 0 },
      { ...POD, name: 'web-1', status: 'CrashLoopBackOff', ready: '0/1', restarts: 3 },
    ],
  })

  // Server version is read out in the scope bar (server preferred over client).
  await expect(page.locator('.k8s-scope-ver')).toContainText('v1.31.0')

  const rows = page.locator('.k8s-item')
  // Each row leads with a colored status dot; the tone follows the status word,
  // and the status word no longer duplicates as a chip on the right.
  await expect(rows.first().locator('.k8s-state-mark.ok')).toHaveCount(1)
  await expect(rows.first().locator('.k8s-state-mark')).toHaveAttribute('title', 'Status: Running')
  await expect(rows.nth(1).locator('.k8s-state-mark.bad')).toHaveCount(1)
  await expect(rows.nth(1).locator('.k8s-state-mark')).toHaveAttribute(
    'title',
    'Status: CrashLoopBackOff',
  )
  // Running row keeps only its ready chip — the status chip moved to the dot.
  await expect(rows.first().locator('.k8s-chip')).toHaveCount(1)
})

/** Replace the manifest tab's Monaco text: focus it, select all, insert. */
async function setYamlTabText(page: Page, text: string) {
  await page.locator('.k8s-tab-overlay .monaco-editor').click()
  await page.keyboard.press('ControlOrMeta+A')
  await page.keyboard.insertText(text)
}

// The manifest tab is editable in place: Edit unlocks the Monaco surface, Apply
// sends exactly what is in the model through `k8s_apply_yaml`, then the tab re-reads
// the object so the view shows what the cluster accepted.
test('the manifest tab edits, applies and re-reads the object', async ({ page }) => {
  await boot(page, 'apps')
  await page.locator('.k8s-item').click()
  const tab = page.locator('.k8s-tab-overlay')

  await tab.getByRole('button', { name: 'Edit' }).click()
  await expect(tab.locator('.monaco-editor')).toContainText('kind: Pod')
  const edited = 'apiVersion: v1\nkind: Pod\nmetadata:\n  name: web-0\n  labels:\n    edited: "1"\n'
  await setYamlTabText(page, edited)
  await expect(tab.locator('.k8s-tab-dirty')).toHaveCount(1)

  await tab.getByRole('button', { name: 'Apply YAML' }).click()
  await expect
    .poll(async () =>
      (await invokedCalls(page)).filter((c) => c.cmd === 'k8s_apply_yaml').map((c) => c.args),
    )
    // Monaco re-indents the lines as `insertText` types them, so the assertion is on
    // the marker rather than the byte-identical string; the model is what was sent.
    .toContainEqual(
      expect.objectContaining({
        context: 'prod',
        namespace: 'apps',
        yaml: expect.stringContaining('edited: "1"'),
      }),
    )
  // Back to the read state (the toolbar offers Edit again), with a confirmation.
  await expect(tab.getByRole('button', { name: 'Edit' })).toBeVisible()
  await expect(tab.locator('.monaco-editor')).toContainText('kind: Pod')
  await expect(tab.locator('.k8s-tab-notice')).toHaveText('Applied')
})

// Sticky scroll is a view pref shared with the file editor: the manifest tab's
// toggle has to write the same key and read the same store, not a private flag.
test('the manifest tab toggles sticky scroll through the shared editor pref', async ({ page }) => {
  await boot(page, 'apps')
  await page.locator('.k8s-item').click()
  const toggle = page.locator('.k8s-tab-overlay .k8s-tab-sticky')
  const stored = () => page.evaluate(() => localStorage.getItem('wrolp-editor-sticky-scroll'))

  await expect(toggle).toHaveAttribute('aria-pressed', 'false')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-pressed', 'true')
  expect(await stored()).toBe('1')

  // And back: the button is a two-way switch, not a one-shot.
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-pressed', 'false')
  expect(await stored()).toBe('0')
})

// Monaco pins the tail to the bottom edge unless it is given room after the last
// line. A long manifest has to be scrollable until only its last line is visible —
// the same tail room the file editor leaves by default.
test('a long manifest scrolls until only its last line is visible', async ({ page }) => {
  const long = Array.from({ length: 80 }, (_, i) => `  key${i}: value${i}`).join('\n')
  const yaml = `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: long\ndata:\n${long}\n`
  await boot(page, 'apps', { pods: [POD] }, { k8sYaml: yaml })
  await page.locator('.k8s-item').click()
  const overlay = page.locator('.k8s-tab-overlay')
  await expect(overlay.locator('.monaco-editor')).toContainText('key0')

  const editorBox = (await overlay.locator('.monaco-editor').boundingBox())!
  await page.mouse.move(editorBox.x + editorBox.width / 2, editorBox.y + editorBox.height / 2)
  // Small steps: one huge wheel delta is coalesced and lands mid-file.
  for (let i = 0; i < 60; i++) {
    await page.mouse.wheel(0, 400)
    await page.waitForTimeout(8)
  }
  await page.waitForTimeout(400)

  // At the very bottom the last line sits at the top of the viewport, with a
  // viewport's worth of room under it (without tail room it hugs the bottom edge).
  const lastBox = (await overlay.locator('.view-line').last().boundingBox())!
  const roomBelow = editorBox.y + editorBox.height - (lastBox.y + lastBox.height)
  expect(lastBox.y - editorBox.y).toBeLessThan(24)
  expect(roomBelow).toBeGreaterThan(editorBox.height / 2)
})

// A draft is not a file buffer, but it is still work: switching tabs keeps it, and
// closing the tab asks first — Cancel leaves the tab and the edit in place.
test('an unapplied manifest draft survives a tab switch and guards the close', async ({ page }) => {
  await boot(page, 'apps')
  await page.locator('.k8s-item').click()
  const tab = page.locator('.k8s-tab-overlay')
  await tab.getByRole('button', { name: 'Edit' }).click()
  const edited = 'apiVersion: v1\nkind: Pod\nmetadata:\n  name: web-0\n  labels:\n    draft: "1"\n'
  await setYamlTabText(page, edited)
  await expect(tab.locator('.k8s-tab-dirty')).toHaveCount(1)

  // Another tab takes the surface; coming back has to show the same draft — the
  // dirty dot and the still-open edit state are the visible proof.
  await page.locator('.k8s-item').click({ button: 'right' })
  await menuItem(page, /^Logs$/).click()
  await expect(page.locator('.k8s-tab-overlay .dlv-output')).toContainText('hello from web-0')
  await page.locator('.tab-item', { hasText: 'web-0 · YAML' }).click()
  await expect(page.locator('.k8s-tab-overlay .k8s-tab-dirty')).toHaveCount(1)
  await expect(page.locator('.k8s-tab-overlay .monaco-editor')).toContainText('draft: "1"')

  // Closing asks first; Cancel keeps the tab and the draft.
  const dialog = page.locator('.confirm-dialog')
  await page.locator('.tab-item.active .tab-close').click()
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('not applied to the cluster')
  await dialog.locator('.btn-cancel').click()
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('.k8s-tab-overlay .k8s-tab-dirty')).toHaveCount(1)
  await expect(page.locator('.k8s-tab-overlay .monaco-editor')).toContainText('draft: "1"')

  // Confirming discards the draft and closes the tab.
  await page.locator('.tab-item.active .tab-close').click()
  await dialog.getByRole('button', { name: 'Discard changes' }).click()
  await expect(page.locator('.tab-item', { hasText: 'web-0 · YAML' })).toHaveCount(0)
})

test('picking a namespace scopes the list to it', async ({ page }) => {
  await boot(page, null)
  await page.locator('.k8s-select').nth(1).selectOption('apps')
  await expect
    .poll(async () =>
      (await invokedCalls(page))
        .filter((c) => c.cmd === 'k8s_list_resources')
        .map((c) => c.args.namespace),
    )
    .toContain('apps')
})

test('switching context resets the namespace to All namespaces', async ({ page }) => {
  await boot(page)
  const ns = page.locator('.k8s-select').nth(1)
  await expect(ns).toHaveValue('apps')
  await page.locator('.k8s-select').first().selectOption('dev')
  await expect(ns).toHaveValue('*')
})

// The pickers fold under a one-line summary of the same three choices. Folding is
// presentation only: the scope stays put, so the list must not be reloaded, and
// the choice survives the remount the rail does when it swaps panels.
test('the scope bar folds the pickers and remembers the fold', async ({ page }) => {
  await boot(page, null)
  await expect(page.locator('.k8s-item')).toHaveCount(1)

  const bar = page.locator('.k8s-scope-bar')
  await expect(bar).toHaveAttribute('aria-expanded', 'true')
  await expect(bar.locator('.k8s-scope-ctx')).toHaveText('prod')
  await expect(bar.locator('.k8s-scope-ns')).toHaveText('All namespaces')
  await expect(bar.locator('.k8s-scope-kind')).toHaveText('Pods')
  await expect(page.locator('.k8s-filters')).toBeVisible()

  const reads = async () =>
    (await invokedCalls(page)).filter((c) => c.cmd === 'k8s_list_resources').length
  const before = await reads()

  await bar.click()
  await expect(bar).toHaveAttribute('aria-expanded', 'false')
  await expect(page.locator('.k8s-filters')).toHaveCount(0)
  await expect(page.locator('.k8s-item')).toHaveCount(1)
  expect(await reads()).toBe(before)
  expect(await page.evaluate(() => localStorage.getItem('wrolp-k8s-scope-open'))).toBe('0')

  await selectRailMode(page, 'hosts')
  await selectRailMode(page, 'k8s')
  await expect(page.locator('.k8s-scope-bar')).toHaveAttribute('aria-expanded', 'false')
  await expect(page.locator('.k8s-filters')).toHaveCount(0)
  await expect(page.locator('.k8s-item')).toHaveCount(1)
})

// The dialogs sit on top of the list they were opened from, so each one moves: the
// grab handle is the header and nothing else, and the offset is per opening.
test('a dialog drags by its header and reopens centred', async ({ page }) => {
  await boot(page)

  const box = page.locator('.k8s-modal')
  const at = () =>
    box.evaluate((el) => {
      const r = el.getBoundingClientRect()
      return { x: r.x, y: r.y }
    })

  // The manifest opens in a tab now, so this drives the Apply dialog instead: the
  // same `DraggableModal` primitive, still opened from the panel head.
  const openApply = () => page.getByRole('button', { name: 'Apply YAML' }).click()
  await openApply()
  await expect(box).toHaveCount(1)
  const centred = await at()

  const grip = await page.locator('.k8s-modal .modal-header').evaluate((el) => {
    const r = el.getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  })
  await page.mouse.move(grip.x, grip.y)
  await page.mouse.down()
  await page.mouse.move(grip.x + 60, grip.y + 40, { steps: 4 })
  await page.mouse.up()
  expect(await at()).toEqual({ x: centred.x + 60, y: centred.y + 40 })

  // The close affordance in that same header still closes rather than drags.
  await page.locator('.modal-close').click()
  await expect(box).toHaveCount(0)

  await openApply()
  await expect(box).toHaveCount(1)
  expect(await at()).toEqual(centred)

  // Backdrop press still dismisses.
  await page.mouse.click(12, 12)
  await expect(box).toHaveCount(0)
})

test('logs stream into the viewer and delete is scoped to its namespace', async ({ page }) => {
  await boot(page)

  await page.locator('.k8s-item').click({ button: 'right' })
  await menuItem(page, /^Logs$/).click()

  // The log view is a tab body, not a dialog over the rail it came from.
  await expect(page.locator('.k8s-tab-overlay .docker-log-viewer')).toHaveCount(1)
  await expect(page.locator('.k8s-modal')).toHaveCount(0)
  await expect(page.locator('.tab-item.active')).toContainText('web-0')

  // Follow is on by default, so the viewer opens a `kubectl logs -f` rather than
  // asking for the same tail over and over.
  await expect
    .poll(async () =>
      (await invokedCalls(page))
        .filter((c) => c.cmd === 'k8s_logs_stream_start')
        .map((c) => c.args),
    )
    .toContainEqual(
      expect.objectContaining({
        pod: 'web-0',
        namespace: 'apps',
        context: 'prod',
        tailLines: 500,
      }),
    )
  // Both scripted drains are in the buffer: the second appended, it did not replace.
  await expect(page.locator('.dlv-output')).toContainText('hello from web-0')
  // The scripted stream runs out, and the viewer says so below the log.
  await expect(page.locator('.dlv-ended')).toContainText('Stream ended')
  await expect
    .poll(async () =>
      (await invokedCalls(page))
        .filter((c) => c.cmd === 'stop_k8s_logs_stream')
        .map((c) => c.args.streamId),
    )
    .toContain('mock-k8s-log')

  // Follow off switches to the one-shot `kubectl logs --tail N` read.
  await page.locator('.dlv-follow-btn').click()
  await expect(page.locator('.dlv-output')).toContainText('one-shot web-0 log')
  // The plain-log highlighter colours the logfmt level in place.
  await expect(page.locator('.dlv-output span[style*="color:#98c379"]')).toHaveText('info')
  // The K8s tab uses the same viewer as the Docker log tab: line numbers render.
  await page.locator('.dlv-controls label', { hasText: 'Line numbers' }).locator('input').check()
  await expect(page.locator('.dlv-output .dlv-ln').first()).toHaveText('1')
  // Closing the tab unmounts the viewer, whose cleanup stops the stream.
  await page.locator('.tab-item.active .tab-close').click()
  await expect(page.locator('.k8s-tab-overlay')).toHaveCount(0)

  await page.locator('.k8s-item').click({ button: 'right' })
  await menuItem(page, /^Delete$/).click()
  await expect(page.locator('.confirm-dialog')).toContainText('Delete pods')
  await page.locator('.confirm-dialog .btn-danger').click()

  await expect
    .poll(async () =>
      (await invokedCalls(page)).filter((c) => c.cmd === 'k8s_delete_resource').map((c) => c.args),
    )
    .toContainEqual(
      expect.objectContaining({ kind: 'pods', name: 'web-0', namespace: 'apps', context: 'prod' }),
    )
})

// A Kubernetes tab reads through its jump host. Closing that session has to take
// the tab with it — otherwise it keeps polling a dead handle and sits there in error.
test('closing the session closes the Kubernetes tabs opened through it', async ({ page }) => {
  await installTauriMock(page, {
    connections: [{ id: 'c1', name: 'Demo', host: 'demo.local', port: 22, username: 'root' }],
    k8sContexts: CONTEXTS,
    k8sNamespaces: NAMESPACES,
    k8sResources: { pods: [POD] },
    k8sYaml: 'apiVersion: v1\nkind: Pod\nmetadata:\n  name: web-0\n',
    pollOutputChunks: [['root@demo:~# ']],
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await page.locator('.connection-item').first().click()
  await expect(page.locator('.tab-item', { hasText: 'Demo' })).toHaveCount(1)

  await selectRailMode(page, 'k8s')
  await expect(page.locator('.k8s-item')).toHaveCount(1)
  await page.locator('.k8s-item').click()
  await expect(page.locator('.k8s-tab-overlay')).toHaveCount(1)
  await expect(page.locator('.tab-item', { hasText: 'web-0' })).toHaveCount(1)

  await page.locator('.tab-item', { hasText: 'Demo' }).locator('.tab-close').click()
  await expect(page.locator('.k8s-tab-overlay')).toHaveCount(0)
  await expect(page.locator('.tab-item', { hasText: 'web-0' })).toHaveCount(0)
})

test('a deployment can be restarted, stopped and started', async ({ page }) => {
  const deployment = (name: string, status: string, ready: string) => ({
    kind: 'deployments',
    name,
    namespace: 'apps',
    status,
    ready,
    restarts: 0,
    detail: 'nginx:1.29',
    containers: [],
    createdAt: '2026-10-01T00:00:00Z',
  })
  await boot(page, 'apps', {
    deployments: [deployment('web', 'Ready', '1/1'), deployment('legacy', 'Stopped', '0/0')],
  })
  await page.locator('.k8s-select[aria-label="Resource"]').selectOption('deployments')
  const rows = page.locator('.k8s-item')
  await expect(rows).toHaveCount(2)

  // Restart is destructive-ish, so it confirms first.
  await rows.filter({ hasText: 'web' }).click({ button: 'right' })
  await menuItem(page, /^Restart$/).click()
  await expect(page.locator('.confirm-dialog')).toContainText('deployments')
  await page.locator('.confirm-dialog .btn-primary').click()
  await expect
    .poll(async () =>
      (await invokedCalls(page)).filter((c) => c.cmd === 'k8s_restart_workload').map((c) => c.args),
    )
    .toContainEqual(
      expect.objectContaining({
        kind: 'deployments',
        name: 'web',
        namespace: 'apps',
        context: 'prod',
      }),
    )

  // Stop uses the danger button and hits its own command.
  await rows.filter({ hasText: 'web' }).click({ button: 'right' })
  await menuItem(page, /^Stop$/).click()
  await expect(page.locator('.confirm-dialog')).toContainText('Stop deployments')
  await page.locator('.confirm-dialog .btn-danger').click()
  await expect
    .poll(async () =>
      (await invokedCalls(page)).filter((c) => c.cmd === 'k8s_stop_workload').map((c) => c.args),
    )
    .toContainEqual(expect.objectContaining({ kind: 'deployments', name: 'web' }))

  // A scaled-to-zero row offers Start (not Stop) and starts without a dialog.
  await rows.filter({ hasText: 'legacy' }).click({ button: 'right' })
  await expect(menuItem(page, /^Stop$/)).toHaveCount(0)
  await menuItem(page, /^Start$/).click()
  await expect(page.locator('.confirm-dialog')).toHaveCount(0)
  await expect
    .poll(async () =>
      (await invokedCalls(page)).filter((c) => c.cmd === 'k8s_start_workload').map((c) => c.args),
    )
    .toContainEqual(expect.objectContaining({ kind: 'deployments', name: 'legacy' }))
})

test('apply sends the editor text and exec opens a local kubectl shell', async ({ page }) => {
  await boot(page)

  await page.getByRole('button', { name: 'Apply YAML' }).click()
  await page
    .locator('.k8s-apply-input')
    .fill('apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: x')
  await page.locator('.k8s-modal .btn-primary').click()

  await expect
    .poll(async () =>
      (await invokedCalls(page)).filter((c) => c.cmd === 'k8s_apply_yaml').map((c) => c.args),
    )
    .toContainEqual(
      expect.objectContaining({
        namespace: 'apps',
        context: 'prod',
        yaml: expect.stringContaining('kind: ConfigMap'),
      }),
    )

  await page.locator('.k8s-item').click({ button: 'right' })
  await menuItem(page, /^Open shell$/).click()
  await expect
    .poll(async () =>
      (await invokedCalls(page))
        .filter((c) => c.cmd === 'open_local_kubectl_shell')
        .map((c) => c.args),
    )
    .toContainEqual(
      expect.objectContaining({
        namespace: 'apps',
        pod: 'web-0',
        container: 'web',
        context: 'prod',
        // The probe's answer, not a hard-coded `/bin/sh`.
        shell: '/bin/sh',
      }),
    )
})

// The probe follows the image: bash-only images open bash, and an image with no
// shell at all (distroless / scratch) must not spawn a kubectl that can only fail.
test('the shell probe picks the image shell and offers kubectl debug when there is none', async ({
  page,
}) => {
  await boot(page, 'apps', { pods: [POD] }, { k8sPodShell: '/bin/bash' })
  await page.locator('.k8s-item').click({ button: 'right' })
  await menuItem(page, /^Open shell$/).click()
  await expect
    .poll(async () =>
      (await invokedCalls(page))
        .filter((c) => c.cmd === 'open_local_kubectl_shell')
        .map((c) => c.args),
    )
    .toContainEqual(expect.objectContaining({ pod: 'web-0', container: 'web', shell: '/bin/bash' }))
})

test('an image with no shell offers an ephemeral debug container', async ({ page }) => {
  await boot(page, 'apps', { pods: [POD] }, { k8sPodShell: null })

  // The menu carries the debug route directly, next to the plain shell.
  await page.locator('.k8s-item').click({ button: 'right' })
  await expect(menuItem(page, /^Debug shell$/)).toHaveCount(1)
  await menuItem(page, /^Open shell$/).click()

  // No PTY was opened; the dialog explains why and offers the alternative.
  const dialog = page.locator('.confirm-dialog')
  await expect(dialog).toContainText('neither /bin/sh nor /bin/bash')
  expect(
    (await invokedCalls(page)).filter((c) => c.cmd === 'open_local_kubectl_shell'),
  ).toHaveLength(0)
  await dialog.getByRole('button', { name: 'Debug shell' }).click()

  await expect
    .poll(async () =>
      (await invokedCalls(page))
        .filter((c) => c.cmd === 'open_local_kubectl_debug_shell')
        .map((c) => c.args),
    )
    .toContainEqual(expect.objectContaining({ pod: 'web-0', container: 'web' }))
  // The tab says it is a debug container, not the pod's own shell.
  await expect(page.locator('.tab-item', { hasText: 'web-0 (debug)' })).toHaveCount(1)
})

// The pod's own filesystem, browsed by the same Files panel that reads containers.
test('browsing a pod points the Files panel at its filesystem', async ({ page }) => {
  await boot(page)

  await page.locator('.k8s-item').click({ button: 'right' })
  await menuItem(page, /^Browse files$/).click()
  await selectRailMode(page, 'files')

  // The head names the target — container and all, since a multi-container pod has
  // to be browsed through one of them — and the listing asks for `/`.
  await expect(page.locator('.file-panel .cnt').first()).toHaveText('pod:apps/web-0:web')
  await expect
    .poll(async () =>
      (await invokedCalls(page)).filter((c) => c.cmd === 'target_list_files').map((c) => c.args),
    )
    .toContainEqual(expect.objectContaining({ path: '/' }))
  const call = (await invokedCalls(page)).find((c) => c.cmd === 'target_list_files')
  expect(call?.args.target).toMatchObject({
    kind: 'k8sPod',
    namespace: 'apps',
    pod: 'web-0',
    container: 'web',
    host: { kind: 'local' },
  })
})

// A distroless pod cannot be browsed at all: the listing runs `sh` inside the pod.
// The panel must say so once, in a card, instead of printing the daemon stack and
// retrying it every 250ms (which is what used to blink).
test('a pod without a shell explains the failure instead of retrying it', async ({ page }) => {
  const noShell =
    'Failed to list directory: error: Internal error occurred: error executing command in container: failed to exec in container: failed to start exec "8d35c096674": OCI runtime exec failed: exec failed: unable to start container process: exec: "/bin/sh": stat /bin/sh: no such file or directory'
  await boot(page, 'apps', { pods: [POD] }, { failCommands: { target_list_files: noShell } })

  await page.locator('.k8s-item').click({ button: 'right' })
  await menuItem(page, /^Browse files$/).click()
  await selectRailMode(page, 'files')

  const card = page.locator('.file-error-card')
  await expect(card).toContainText('This image has no shell')
  await expect(card).toContainText('distroless')
  // Nothing to retry: the button is absent, and the raw message stays folded away.
  await expect(card.getByRole('button', { name: 'Retry' })).toHaveCount(0)
  await expect(card.locator('details pre')).toContainText('no such file or directory')

  // One ask, no retry storm: a permanent failure must not be re-issued.
  const asked = async () =>
    (await invokedCalls(page)).filter((c) => c.cmd === 'target_list_files').length
  const settled = await asked()
  await page.waitForTimeout(700)
  expect(await asked()).toBe(settled)
})

// Port forwarding: the dialog's two fields become the kubectl spec, and the strip
// below the list is the only place a running forward is visible.
test('a service can be forwarded and the running forward is stopped', async ({ page }) => {
  await installTauriMock(page, {
    k8sContexts: CONTEXTS,
    k8sNamespaces: NAMESPACES,
    k8sResources: {
      services: [
        {
          kind: 'services',
          name: 'api',
          namespace: 'apps',
          status: 'ClusterIP',
          ready: '',
          restarts: 0,
          detail: '10.0.0.7 · 80/TCP',
          containers: [],
          ports: [80],
        },
      ],
    },
    k8sPortForwards: [
      {
        id: 1,
        hostKind: 'local',
        jumpTabId: null,
        context: 'prod',
        namespace: 'apps',
        target: 'pod/web-0',
        remotePort: '8080',
        listenAddr: '127.0.0.1:18080',
        localPort: 18080,
        startedAt: 1,
        running: true,
        message: 'Forwarding from 127.0.0.1:18080 -> 8080',
      },
    ],
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await selectRailMode(page, 'k8s')

  // The pre-existing forward is listed without waiting for an action.
  await expect(page.locator('.k8s-forward')).toHaveCount(1)
  await expect(page.locator('.k8s-forward-addr')).toHaveText('127.0.0.1:18080')

  await page.locator('.k8s-select').nth(2).selectOption('services')
  const row = page.locator('.k8s-item')
  await expect(row).toHaveCount(1)
  await row.click({ button: 'right' })
  await menuItem(page, /^Port forward/).click()

  // Both ports prefilled from the service's own `spec.ports`.
  const dialog = page.locator('.modal').filter({ hasText: 'Forward service/api' })
  await expect(dialog).toHaveCount(1)
  const localInput = dialog.locator('input[type="number"]')
  await expect(localInput).toHaveValue('80')
  await localInput.fill('19090')
  await dialog.locator('.k8s-input').nth(1).fill('http')
  await dialog.locator('.btn-primary').click()

  await expect
    .poll(async () =>
      (await invokedCalls(page))
        .filter((c) => c.cmd === 'k8s_port_forward_start')
        .map((c) => c.args),
    )
    .toContainEqual(
      expect.objectContaining({
        target: 'service/api',
        namespace: 'apps',
        context: 'prod',
        localPort: 19090,
        remotePort: 'http',
        allInterfaces: false,
      }),
    )
  // "Remember this forward" is on by default, so the rule is saved with the start.
  await expect
    .poll(async () =>
      (await invokedCalls(page))
        .filter((c) => c.cmd === 'save_k8s_forward_rule')
        .map((c) => c.args.rule),
    )
    .toContainEqual(
      expect.objectContaining({
        hostKind: 'local',
        target: 'service/api',
        localPort: 19090,
        remotePort: 'http',
      }),
    )

  await page.locator('.k8s-forward .icon-btn').first().click()
  await expect
    .poll(async () =>
      (await invokedCalls(page))
        .filter((c) => c.cmd === 'k8s_stop_port_forward')
        .map((c) => c.args.id),
    )
    .toContain(1)
})

// A saved rule is the panel's way of surviving a restart: it names a connection, not
// a tab, and is only startable while a session to that host is open.
test('a saved forward rule restarts and can be forgotten', async ({ page }) => {
  await installTauriMock(page, {
    k8sContexts: CONTEXTS,
    k8sNamespaces: NAMESPACES,
    k8sResources: { pods: [POD] },
    k8sForwardRules: [
      {
        id: 'r1',
        hostKind: 'local',
        connectionId: null,
        connectionName: null,
        context: 'prod',
        namespace: 'apps',
        target: 'pod/web-0',
        localPort: 19090,
        remotePort: '8080',
        allInterfaces: false,
      },
    ],
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await selectRailMode(page, 'k8s')

  const saved = page.locator('.k8s-forward.saved')
  await expect(saved).toHaveCount(1)
  await expect(saved.locator('.k8s-forward-addr')).toHaveText('127.0.0.1:19090')

  await saved.getByRole('button', { name: 'Start' }).click()
  await expect
    .poll(async () =>
      (await invokedCalls(page))
        .filter((c) => c.cmd === 'k8s_port_forward_start')
        .map((c) => c.args),
    )
    .toContainEqual(
      expect.objectContaining({
        target: 'pod/web-0',
        namespace: 'apps',
        context: 'prod',
        localPort: 19090,
        remotePort: '8080',
      }),
    )

  await saved.getByRole('button', { name: 'Forget this rule' }).click()
  await expect(page.locator('.k8s-forward.saved')).toHaveCount(0)
})

// The Helm mode shares the panel's scope pickers and swaps the list underneath them.
test('helm releases list, read values, roll back and install', async ({ page }) => {
  await installTauriMock(page, {
    k8sContexts: CONTEXTS,
    k8sNamespaces: NAMESPACES,
    helmProbe: { installed: true, version: '3.16.2', message: 'v3.16.2' },
    helmReleases: [
      {
        name: 'web',
        namespace: 'apps',
        revision: '7',
        updated: '2026-10-24 09:00:00 +0000 UTC',
        status: 'deployed',
        chart: 'nginx-1.2.3',
        app_version: '1.25',
      },
      {
        name: 'queue',
        namespace: 'apps',
        revision: '1',
        updated: '2026-10-23 09:00:00 +0000 UTC',
        status: 'failed',
        chart: 'redis-8.0.1',
        app_version: '7.2',
      },
    ],
    helmHistory: [
      {
        revision: 1,
        updated: 'then',
        status: 'superseded',
        chart: 'nginx-1.2.2',
        app_version: '1.25',
        description: 'Install complete',
      },
      {
        revision: 2,
        updated: 'now',
        status: 'deployed',
        chart: 'nginx-1.2.3',
        app_version: '1.25',
        description: 'Upgrade complete',
      },
    ],
    helmValues: 'replicas: 2\nimage:\n  tag: "1.25"\n',
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await selectRailMode(page, 'k8s')
  // The panel opens in All namespaces; Helm install needs a concrete namespace.
  const ns = page.locator('.k8s-select').nth(1)
  await expect(ns).toBeEnabled()
  await ns.selectOption('apps')

  await page.locator('.k8s-mode', { hasText: 'Helm' }).click()
  const rows = page.locator('.k8s-item')
  await expect(rows).toHaveCount(2)
  await expect(rows.first()).toContainText('nginx-1.2.3')
  await expect(rows.nth(1).locator('.k8s-state-mark.bad')).toHaveCount(1)
  await expect(rows.nth(1).locator('.k8s-state-mark')).toHaveAttribute('title', 'Status: failed')

  // A click opens the values in their own tab; the tab names the release.
  await rows.first().click()
  await expect(page.locator('.k8s-tab-overlay .k8s-yaml')).toContainText('replicas: 2')
  await expect(page.locator('.tab-item.active')).toContainText('web · Values')
  await expect(page.locator('.k8s-modal')).toHaveCount(0)
  await page.locator('.tab-item.active .tab-close').click()
  await expect(page.locator('.k8s-tab-overlay')).toHaveCount(0)

  await rows.first().click({ button: 'right' })
  await menuItem(page, /^History$/).click()
  await expect(page.locator('.k8s-tab-overlay .k8s-history-row')).toHaveCount(2)
  await expect(page.locator('.tab-item.active')).toContainText('web · History')
  // Newest first, so the superseded revision to roll back to is the second row —
  // and the deployed one has nothing to roll back to.
  await expect(
    page.locator('.k8s-tab-overlay .k8s-history-row').first().locator('button'),
  ).toBeDisabled()
  const rollback = page.locator('.k8s-tab-overlay .k8s-history-row').nth(1).locator('button')
  await expect(rollback).toBeEnabled()
  await rollback.click()
  await expect
    .poll(async () =>
      (await invokedCalls(page)).filter((c) => c.cmd === 'helm_rollback').map((c) => c.args),
    )
    .toContainEqual(
      expect.objectContaining({ release: 'web', namespace: 'apps', revision: 1, context: 'prod' }),
    )

  await rows.last().click({ button: 'right' })
  await menuItem(page, /^Uninstall$/).click()
  await expect(page.locator('.confirm-dialog')).toContainText('Uninstall release')
  await page.locator('.confirm-dialog .btn-danger').click()
  await expect
    .poll(async () =>
      (await invokedCalls(page)).filter((c) => c.cmd === 'helm_uninstall').map((c) => c.args),
    )
    .toContainEqual(expect.objectContaining({ release: 'queue', namespace: 'apps' }))

  // Install / upgrade: the dialog's fields become the helm argv, values over stdin.
  await page.getByRole('button', { name: 'Install / upgrade' }).click()
  const dialog = page.locator('.modal').filter({ hasText: 'Install / upgrade a release' })
  await dialog.locator('.k8s-field .k8s-input').first().fill('web')
  await dialog.locator('.k8s-field .k8s-input').nth(2).fill('bitnami/nginx')
  await dialog.locator('.k8s-apply-input').fill('replicas: 3')
  await dialog.locator('.k8s-check', { hasText: 'Wait for the rollout to finish' }).click()
  await dialog.locator('.btn-primary').click()
  await expect
    .poll(async () =>
      (await invokedCalls(page)).filter((c) => c.cmd === 'helm_upgrade_install').map((c) => c.args),
    )
    .toContainEqual(
      expect.objectContaining({
        release: 'web',
        chart: 'bitnami/nginx',
        namespace: 'apps',
        context: 'prod',
        values: 'replicas: 3',
        wait: true,
      }),
    )
})

// No helm on the host is a statement about the host, not a broken list.
test('the Helm mode says so when the host has no helm', async ({ page }) => {
  await installTauriMock(page, {
    k8sContexts: CONTEXTS,
    k8sNamespaces: NAMESPACES,
  })
  await page.addInitScript(() => localStorage.setItem('wrolp-lang', 'en'))
  await page.goto('/')
  await selectRailMode(page, 'k8s')
  await page.locator('.k8s-mode', { hasText: 'Helm' }).click()
  await expect(page.locator('.k8s-list .file-empty')).toHaveText(
    'helm is not available on this host',
  )
  // Not installed means not asked: the list command never runs.
  await expect
    .poll(
      async () => (await invokedCalls(page)).filter((c) => c.cmd === 'helm_list_releases').length,
    )
    .toBe(0)
})

// The status chip row: one chip per distinct status (problems first), toggling a
// chip hides every row carrying that status, and switching kind wipes the choice.
test('status chips filter the list and reset when the kind changes', async ({ page }) => {
  const pods = [
    { ...POD, name: 'web-0', status: 'Running' },
    { ...POD, name: 'web-1', status: 'Pending' },
    { ...POD, name: 'web-2', status: 'Failed' },
  ]
  const deployments = [
    {
      kind: 'deployments',
      name: 'api',
      namespace: 'apps',
      status: 'Ready',
      ready: '3/3',
      restarts: 0,
      detail: 'api:1.0',
      containers: ['api'],
    },
  ]
  await boot(page, 'apps', { pods, deployments })

  const rows = page.locator('.k8s-item')
  await expect(rows).toHaveCount(3)

  // One chip per distinct status, bad first (Failed), then warn (Pending), then ok.
  const chips = page.locator('.k8s-status-chip')
  await expect(chips).toHaveCount(3)
  await expect(chips.nth(0)).toHaveText('Failed')
  await expect(chips.nth(1)).toHaveText('Pending')
  await expect(chips.nth(2)).toHaveText('Running')
  // Nothing hidden yet — no chip carries the off class.
  await expect(page.locator('.k8s-status-chip.off')).toHaveCount(0)

  // Hide Failed → only Pending and Running remain; the chip reads as off.
  await chips.filter({ hasText: 'Failed' }).click()
  await expect(rows).toHaveCount(2)
  await expect(rows.filter({ hasText: 'web-2' })).toHaveCount(0)
  const offChips = page.locator('.k8s-status-chip.off')
  await expect(offChips).toHaveCount(1)
  await expect(offChips).toContainText('Failed')

  // Hide Pending too → only Running is left.
  await chips.filter({ hasText: 'Pending' }).click()
  await expect(rows).toHaveCount(1)
  await expect(rows.filter({ hasText: 'web-0' })).toHaveCount(1)

  // Show Failed again → Failed and Running (Pending stays hidden).
  await chips.filter({ hasText: 'Failed' }).click()
  await expect(rows).toHaveCount(2)
  await expect(rows.filter({ hasText: 'web-0' })).toHaveCount(1)
  await expect(rows.filter({ hasText: 'web-2' })).toHaveCount(1)

  // Switching kind resets the filter: deployments are fully visible.
  await page.locator('.k8s-select[aria-label="Resource"]').selectOption('deployments')
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText('api')
  const deployChips = page.locator('.k8s-status-chip')
  await expect(deployChips).toHaveCount(1)
  await expect(deployChips).toHaveText('Ready')
  await expect(page.locator('.k8s-status-chip.off')).toHaveCount(0)

  // Back to pods: the selection was reset, so all three show again.
  await page.locator('.k8s-select[aria-label="Resource"]').selectOption('pods')
  await expect(rows).toHaveCount(3)
})

test('hiding every status shows the no-matches empty state', async ({ page }) => {
  await boot(page, 'apps', {
    pods: [
      { ...POD, name: 'web-0', status: 'Running' },
      { ...POD, name: 'web-1', status: 'Failed' },
    ],
  })
  const chips = page.locator('.k8s-status-chip')
  await chips.filter({ hasText: 'Running' }).click()
  await chips.filter({ hasText: 'Failed' }).click()
  await expect(page.locator('.k8s-item')).toHaveCount(0)
  await expect(page.locator('.k8s-list .file-empty')).toContainText(/match/i)
})
