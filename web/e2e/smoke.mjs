#!/usr/bin/env node
/**
 * Optional same-origin browser smoke for the local governance console.
 *
 * It starts the real compiled CLI server (dist/control-plane/cli.js) with a
 * brand-new temporary data directory and synthetic in-process credentials, then
 * drives /usr/bin/chromium through the DevTools pipe protocol. The real UI,
 * real password storage and real server sessions are exercised; API responses,
 * stores and user state are never mocked.
 *
 * Desktop-only first-run setup is simulated by installing a minimal read-only
 * `window.amosDesktop` bridge (isDesktop plus a single-use getSetupGrant) and a
 * synthetic one-time setup grant, both of which exist only in this test process.
 *
 * Run from the repository root after `npm run build`:
 *   node web/e2e/smoke.mjs
 *
 * The script never prints or writes token values. Downloads are verified and
 * then deleted; the temporary data directory is removed on exit. Evidence is
 * written under /tmp/opencode/amos-governance-e2e-*.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const cliModule = path.join(repoRoot, 'dist', 'control-plane', 'cli.js')
const staticDir = path.join(repoRoot, 'dist', 'console')
const runtimeReportModule = path.join(repoRoot, 'dist', 'adapters', 'shared', 'runtime-report.js')
const chromePath = process.env.CHROMIUM_PATH || '/usr/bin/chromium'
const root = process.env.E2E_TMP_ROOT || '/tmp/opencode'

if (!existsSync(cliModule) || !existsSync(path.join(staticDir, 'asset-manifest.json')) || !existsSync(runtimeReportModule)) {
  console.error('SKIP: build output is missing; run `npm run build` from the repository root first.')
  process.exit(0)
}
if (!existsSync(chromePath)) {
  console.error(`SKIP: Chromium not found at ${chromePath}; set CHROMIUM_PATH to run browser evidence.`)
  process.exit(0)
}

await mkdir(root, { recursive: true })
const runDir = await mkdtemp(path.join(root, 'amos-governance-e2e-'))
const dataDir = path.join(runDir, 'state')
const enrollmentDataDir = path.join(runDir, 'enrollment-state')
const downloadDir = path.join(runDir, 'downloads')
const profile = path.join(runDir, 'chromium-profile')
await mkdir(downloadDir, { recursive: true })
await mkdir(profile, { recursive: true })

const evidence = {
  target: 'web/e2e/smoke.mjs',
  generatedAt: new Date().toISOString(),
  checks: [],
  consoleErrors: [],
  exceptions: [],
  httpErrors: [],
  cspViolations: [],
  unverified: [],
}

let server
let provider
let chrome
let session
let token
const pending = new Map()
let sequence = 0
let pipeBuffer = ''

const sleep = (ms = 250) => new Promise((resolve) => setTimeout(resolve, ms))
const q = (value) => JSON.stringify(value)
const visible = (selector) =>
  `Array.from(document.querySelectorAll(${q(selector)})).some(e=>e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).display !== 'none')`

try {
  const providerRequests = []
  provider = createServer((req, res) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      providerRequests.push({
        authorized: req.headers.authorization === 'Bearer e2e-synthetic-jev-key',
        connectionTest: body.includes('amos_connection_test'),
      })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ model: 'typesafe/jev-1.14', answers: { connection: 'ok' } }))
    })
  })
  await new Promise((resolve, reject) => {
    provider.once('error', reject)
    provider.listen(0, '127.0.0.1', resolve)
  })
  const providerAddress = provider.address()
  assert.ok(providerAddress && typeof providerAddress === 'object')
  const providerUrl = `http://127.0.0.1:${providerAddress.port}`

  const { startServe } = await import(cliModule)
  const { writeHarnessRuntimeReport, PI_MANAGED_CAPABILITIES } =
    await import(pathToFileURL(runtimeReportModule).href)
  const synthetic = {
    human: 'e2e-human-synthetic-token-0123456789abcdef',
    agent: 'e2e-agent-synthetic-token-0123456789abcdef',
  }
  // One-time desktop setup authorization; only the hash is kept by the server.
  const setupGrant = randomBytes(32).toString('hex')
  let tokenIndex = 0
  server = await startServe({
    rootDir: repoRoot,
    dataDir,
    workspace: repoRoot,
    staticDir,
    port: 0,
    setupGrant,
    tokenFactory: () => (tokenIndex++ === 0 ? synthetic.human : synthetic.agent),
  })
  token = synthetic.human

  chrome = spawn(chromePath, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${profile}`,
    '--remote-debugging-pipe',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })

  chrome.stdio[4].on('data', (chunk) => {
    pipeBuffer += chunk.toString()
    let end
    while ((end = pipeBuffer.indexOf('\0')) >= 0) {
      const message = JSON.parse(pipeBuffer.slice(0, end))
      pipeBuffer = pipeBuffer.slice(end + 1)
      if (message.id) {
        const item = pending.get(message.id)
        if (!item) continue
        pending.delete(message.id)
        clearTimeout(item.timer)
        message.error ? item.reject(new Error(message.error.message)) : item.resolve(message.result)
        continue
      }
      if (message.method === 'Runtime.exceptionThrown') {
        evidence.exceptions.push(String(message.params.exceptionDetails?.text ?? 'exception'))
      } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
        evidence.consoleErrors.push(message.params.args.map((arg) => arg.value ?? arg.description ?? '').join(' ').slice(0, 500))
      } else if (message.method === 'Log.entryAdded') {
        const entry = message.params.entry
        if (entry?.level === 'error') evidence.consoleErrors.push(String(entry.text ?? '').slice(0, 500))
      } else if (message.method === 'Network.responseReceived') {
        const response = message.params.response
        if (response.status >= 400) {
          let pathname = response.url
          try { pathname = new URL(response.url).pathname } catch {}
          evidence.httpErrors.push({ status: response.status, path: pathname })
        }
      } else if (message.method === 'Page.javascriptDialogOpening') {
        void send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {})
      }
    }
  })

  function send(method, params = {}, sid = session) {
    return new Promise((resolve, reject) => {
      const id = ++sequence
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`CDP timeout: ${method}`))
      }, 15000)
      pending.set(id, { resolve, reject, timer })
      chrome.stdio[3].write(`${JSON.stringify({ id, method, params, ...(sid ? { sessionId: sid } : {}) })}\0`)
    })
  }

  async function evaluate(expression) {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)
    return result.result.value
  }

  async function waitFor(expression, timeout = 8000) {
    const until = Date.now() + timeout
    while (Date.now() < until) {
      if (await evaluate(expression)) return
      await sleep(100)
    }
    throw new Error(`Timed out: ${expression}`)
  }

  /**
   * Run a fixed page function with structured arguments. Values travel as CDP
   * call arguments, so page data never becomes part of an evaluated code string.
   */
  async function callInPage(fn, args = []) {
    const handle = await send('Runtime.evaluate', { expression: 'globalThis' })
    if (handle.exceptionDetails) throw new Error(handle.exceptionDetails.exception?.description || handle.exceptionDetails.text)
    const result = await send('Runtime.callFunctionOn', {
      objectId: handle.result.objectId,
      functionDeclaration: fn,
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
      awaitPromise: true,
    })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)
    return result.result.value
  }

  async function waitForCall(fn, args = [], timeout = 8000) {
    const until = Date.now() + timeout
    while (Date.now() < until) {
      if (await callInPage(fn, args)) return
      await sleep(100)
    }
    throw new Error(`Timed out: ${fn.replace(/\s+/g, ' ').slice(0, 160)}`)
  }

  async function click(selector, text) {
    const locate = `function (selector, text, mode) {
      const visible = Array.from(document.querySelectorAll(selector)).filter((el) => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none')
      const e = text === null
        ? visible[0]
        : visible.find((el) => el.textContent.trim().includes(text)) ?? visible.find((el) => (el.getAttribute('aria-label') || '').trim().includes(text))
      if (mode === 'scroll') { e?.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); return null }
      if (!e) return null
      const r = e.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2, top = document.elementFromPoint(x, y)
      return { x, y, hit: !!top && (e === top || e.contains(top)), blocker: top?.outerHTML?.slice(0, 160) }
    }`
    await callInPage(locate, [selector, text ?? null, 'scroll'])
    await sleep(150)
    const point = await callInPage(locate, [selector, text ?? null, 'point'])
    if (!point) throw new Error(`Element missing: ${selector} ${text || ''}`)
    if (!point.hit) throw new Error(`Element obscured: ${selector}; hit ${point.blocker}`)
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, x: point.x, y: point.y })
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, x: point.x, y: point.y })
    await sleep(250)
  }

  async function key(keyName, modifiers = 0) {
    const code = keyName === 'Escape' ? 'Escape' : keyName === 'Enter' ? 'Enter' : `Key${keyName.toUpperCase()}`
    const windowsVirtualKeyCode = keyName === 'Escape' ? 27 : keyName === 'Enter' ? 13 : keyName.toUpperCase().charCodeAt(0)
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: keyName, code, windowsVirtualKeyCode, modifiers })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: keyName, code, windowsVirtualKeyCode, modifiers })
    await sleep(150)
  }

  /** Set a Vue-bound control through native setters plus real input/change events. */
  async function setByLabel(labelText, value) {
    const ok = await evaluate(`(() => {
      const label = Array.from(document.querySelectorAll('label')).find(l => l.textContent.trim().includes(${q(labelText)}));
      const el = label?.querySelector('input,textarea,select');
      if (!el) return false;
      const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${q(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`)
    assert.ok(ok, `control not found for label: ${labelText}`)
    await sleep(100)
  }

  async function setBySelector(selector, value) {
    const ok = await evaluate(`(() => {
      const el = document.querySelector(${q(selector)});
      if (!el) return false;
      const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${q(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`)
    assert.ok(ok, `control not found: ${selector}`)
    await sleep(100)
  }

  async function nav(label) {
    await click(`nav[aria-label="主导航"] a[aria-label=${q(label)}]`)
    await waitFor(`location.hash.startsWith('#/') && ${visible('h1')}`)
  }

  async function createProject(name, workspace) {
    await click('button', '新建项目')
    await waitFor(visible('[role="dialog"]'))
    const fields = await evaluate(`Array.from(document.querySelectorAll('[role=dialog] input')).length`)
    assert.ok(fields >= 2, 'project dialog inputs missing')
    await evaluate(`(() => {
      const dialog = document.querySelector('[role="dialog"]');
      const inputs = Array.from(dialog.querySelectorAll('input'));
      const set = (el, value) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); };
      set(inputs[0], ${q(name)}); set(inputs[1], ${q(workspace)});
    })()`)
    await click('[role="dialog"] button', '创建项目')
    await waitFor(`!${visible('[role="dialog"]')}`)
    await waitFor(`document.querySelector('#project-select')?.selectedOptions[0]?.textContent.includes(${q(name)})`)
  }

  async function screenshot(name) {
    const result = await send('Page.captureScreenshot', { format: 'png' })
    await writeFile(path.join(runDir, `amos-${name}.png`), Buffer.from(result.data, 'base64'))
  }

  async function check(name, fn) {
    try {
      await fn()
      evidence.checks.push({ name, status: 'pass' })
      console.log(`PASS ${name}`)
    } catch (error) {
      evidence.checks.push({ name, status: 'fail', error: String(error.message || error).slice(0, 800) })
      console.log(`FAIL ${name}: ${error.message}`)
      await screenshot(`failure-${evidence.checks.length}`).catch(() => {})
      await key('Escape').catch(() => {})
    }
  }

  const target = await send('Target.createTarget', { url: 'about:blank' }, null)
  const attached = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true }, null)
  session = attached.sessionId
  await Promise.all([send('Page.enable'), send('Runtime.enable'), send('Network.enable'), send('Log.enable')])
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.__amosCspViolations = []; window.addEventListener('securitypolicyviolation', (event) => { window.__amosCspViolations.push({ directive: event.violatedDirective, blockedURI: event.blockedURI }); });`,
  })
  // Minimal synthetic desktop bridge: the production UI reads only isDesktop
  // and a single-use getSetupGrant; neither value is written to evidence.
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      let grant = ${q(setupGrant)};
      const bridge = Object.freeze({
        isDesktop: true,
        getSetupGrant: () => { const value = grant; grant = null; return Promise.resolve(value); },
      });
      Object.defineProperty(window, 'amosDesktop', { value: bridge, writable: false, configurable: false, enumerable: true });
    })();`,
  })
  // The console follows the system language until a language is chosen in
  // settings. Pin the synthetic system language so the Chinese assertions are
  // deterministic on any host locale.
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `Object.defineProperty(Navigator.prototype, 'languages', { get: () => ['zh-CN', 'zh'], configurable: true }); Object.defineProperty(Navigator.prototype, 'language', { get: () => 'zh-CN', configurable: true });`,
  })
  await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir, eventsEnabled: true }, null)
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
  await send('Page.navigate', { url: `${server.url}/` })
  await waitFor(`document.readyState === 'complete' && ${visible('input[type=password]')}`)

  const password = 'e2e-password-enrollment-0123456789'
  const projectOne = 'E2E Governance Alpha'
  const projectTwo = 'E2E Governance Beta'
  const workspace = path.join(runDir, 'amos-e2e-workspace')
  let exportedYaml = ''

  const harnesses = ['pi', 'opencode']
  const activationPath = path.join(workspace, '.pi', 'activation.json')
  const projectionPath = path.join(workspace, '.pi', 'amos.managed.json')
  const legacyReportPath = path.join(workspace, '.pi', 'runtime.json')
  const harnessReportPath = (harness) => path.join(workspace, '.pi', `runtime.${harness}.json`)

  /** Read the real published projection and cross-check it with the activation artifact. */
  async function readProjection() {
    const artifact = JSON.parse(await readFile(activationPath, 'utf8'))
    const projection = JSON.parse(await readFile(projectionPath, 'utf8'))
    assert.equal(artifact.format, 'amos-unified-rule-catalog')
    assert.equal(artifact.project.workspace, workspace)
    assert.equal(projection.format, 'amos-managed-host-projection')
    assert.equal(projection.version, 2)
    assert.equal(projection.workspace, workspace)
    assert.equal(projection.projectId, artifact.project.projectId)
    assert.equal(projection.activationDigest, artifact.activationDigest)
    assert.equal(projection.epoch, artifact.project.epoch)
    assert.equal(projection.policyVersion, artifact.project.projectConfigVersion)
    assert.match(projection.configDigest, /^sha256:[a-f0-9]{64}$/)
    return projection
  }

  /** The report mode a host actually loads from this projection. */
  function projectionReportMode(projection) {
    if (projection.managed?.enabled === true) return 'enforcing'
    return projection.harness?.enabled === true ? 'log-only' : 'disabled'
  }

  function loadedCardLabel(mode) {
    return mode === 'enforcing' ? '管理模式已生效' : mode === 'log-only' ? '仅记录模式已生效' : '停用模式已生效'
  }

  /**
   * Write protocol-shaped reports through the production writer. These are
   * receipts for the published projection, not a real Agent/harness run.
   */
  async function writeHarnessReports() {
    const projection = await readProjection()
    const mode = projectionReportMode(projection)
    for (const harness of harnesses) {
      const written = writeHarnessRuntimeReport({
        directory: workspace,
        projectId: projection.projectId,
        activationDigest: projection.activationDigest,
        epoch: projection.epoch,
        policyVersion: projection.policyVersion,
        loadedAt: new Date().toISOString(),
        harness,
        mode,
        configDigest: projection.configDigest,
      })
      assert.equal(written, true, `runtime report write failed for ${harness}`)
    }
    return { projection, mode }
  }

  async function clearHarnessReports() {
    await rm(legacyReportPath, { force: true })
    for (const harness of harnesses) await rm(harnessReportPath(harness), { force: true })
  }

  const runtimeStatusApi = (projectId) =>
    evaluate(`fetch(${q(`/api/projects/${encodeURIComponent(projectId)}/runtime`)}).then(r => r.json())`)

  const harnessCardText = (name) =>
    `(Array.from(document.querySelectorAll('article')).find(e => e.querySelector('h3')?.textContent.trim() === ${q(name)})?.innerText ?? '')`

  await check('first launch offers token sign-in, then password setup through the one-time grant', async () => {
    await waitFor(`document.querySelector('h1')?.textContent.includes('设置登录密码')`)
    await waitFor(`document.querySelectorAll('input[autocomplete="new-password"]').length === 2`)
    assert.equal(await evaluate(`!!document.querySelector('input[autocomplete="current-password"]')`), false)
    assert.equal(await evaluate(`!!document.querySelector('input[autocomplete="off"]')`), false)
    const bodyText = await evaluate('document.body.innerText')
    assert.equal(/人类令牌/.test(bodyText), true, 'setup page no longer offers human token sign-in')
    assert.equal(/token\s*恢复/i.test(bodyText), false, 'setup page still mentions token recovery')
    await screenshot('desktop-setup-choice')
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true)
    await screenshot('mobile-setup-choice')
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })

    // Skip password setup and sign in with the human token.
    await click('button', '使用人类令牌')
    await waitFor(`document.querySelector('h1')?.textContent.includes('登录控制台')`)
    await waitFor(`document.querySelectorAll('input[autocomplete="off"]').length === 1`)
    assert.equal(await evaluate(`document.querySelectorAll('input[autocomplete="new-password"]').length`), 0)
    assert.equal(await evaluate(`document.querySelectorAll('input[autocomplete="current-password"]').length`), 0)
    await screenshot('desktop-token-login')
    await setByLabel('人类令牌', token)
    await click('button[type="submit"]')
    await waitFor(`!document.querySelector('.login-shell') && ${visible('nav[aria-label="主导航"]')} && document.body.innerText.includes('全局规则')`)
    const selectedGlobal = await evaluate(`Array.from(document.querySelectorAll('#project-select option')).find(o => o.selected)?.textContent.trim() === '全局'`)
    assert.equal(selectedGlobal, true, 'global project is not selected by default after token sign-in')

    // Logging out brings the choice back because no password exists yet.
    await click('[aria-label="退出登录"]')
    await waitFor(visible('input[type=password]'))
    const sessionAfterLogout = await evaluate(`fetch('/api/session', { credentials: 'same-origin' }).then(r => r.json()).then(s => s.authenticated)`)
    assert.equal(sessionAfterLogout, false, 'server session remained authenticated after logout')

    // Set a password by enrolling with the human token (the one-time desktop
    // grant was already consumed during the first bootstrap).
    await waitFor(`document.querySelectorAll('input[autocomplete="new-password"]').length === 2`)
    await setBySelector('input[autocomplete="new-password"]', password)
    await setByLabel('确认密码', password + '-mismatch')
    await setByLabel('人类令牌', token)
    await click('button[type="submit"]')
    await waitFor(`document.querySelector('[role="alert"]')?.textContent.includes('不一致')`)
    await setByLabel('确认密码', password)
    await click('button[type="submit"]')
    await waitFor(`!document.querySelector('.login-shell') && ${visible('nav[aria-label="主导航"]')} && document.body.innerText.includes('全局规则')`)
    const selectedGlobalAfterSetup = await evaluate(`Array.from(document.querySelectorAll('#project-select option')).find(o => o.selected)?.textContent.trim() === '全局'`)
    assert.equal(selectedGlobalAfterSetup, true, 'global project is not selected by default after password setup')
    const stored = await readFile(path.join(dataDir, 'human-password.json'), 'utf8')
    assert.equal(stored.includes(password), false)
    assert.equal((await stat(path.join(dataDir, 'human-password.json'))).mode & 0o777, 0o600)
    assert.equal(await evaluate(`JSON.stringify(localStorage).includes(${q(password)}) || JSON.stringify(sessionStorage).includes(${q(password)})`), false)
  })

  await mkdir(workspace, { recursive: true })
  const guidance = '修改项目前先说明影响范围。'
  const guidanceInput = 'textarea[aria-labelledby="rule-editor-purpose"]'
  const hitSelect = 'select:has(option[value="deny"])'

  await check('switch a draft between match actions and editable context guidance', async () => {
    await nav('编辑草稿')
    await click('button', '内置示例')
    await waitFor(`document.body.innerText.includes('规则字段') && ${visible('button')}`)
    await click('button', '添加')
    await waitFor(`document.body.innerText.includes('new-rule-1')`)
    await setByLabel('规则 ID', 'global-smoke-rule')
    await setByLabel('处理方式', 'deny')
    await setByLabel('规则类型', 'advisory_only')
    await waitFor(visible(guidanceInput))
    assert.equal(await evaluate(`!!document.querySelector(${q(`.condition-grid, ${hitSelect}, select:has(option[value="runtime"])`)})`), false, 'guidance exposes a match or execution control')
    await setBySelector(guidanceInput, guidance)
    await evaluate(`document.querySelector(${q(guidanceInput)}).closest('section').scrollIntoView({ block: 'center' })`)
    await screenshot('desktop-rule-editor-guidance')
    await setByLabel('规则类型', 'deterministic')
    await waitFor(visible('.condition-grid'))
    assert.equal(await evaluate(`document.querySelector(${q(hitSelect)}).value`), 'deny')
    assert.equal(await evaluate(`document.querySelector('textarea').value`), guidance)
    await setByLabel('规则类型', 'advisory_only')
    await click('button', '检查草稿')
    await waitFor(`document.body.innerText.includes('检查通过')`)
  })

  await check('submit and approve a global baseline proposal', async () => {
    await click('button', '提交审批')
    await waitFor(`location.hash.startsWith('#/proposals/') && document.body.innerText.includes('申请详情')`)
    await waitFor(`document.body.innerText.includes('待审批')`)
    await click('button', '批准并发布')
    await waitFor(visible('[role="alertdialog"]'))
    await click('[role="alertdialog"] button', '确认')
    await waitFor(`document.body.innerText.includes('已批准')`)
  })

  await check('global baseline version is visible in version history', async () => {
    await nav('版本')
    await waitFor(`document.body.innerText.includes('版本 1')`)
    await click('a', '版本 1')
    await waitFor(`Array.from(document.querySelectorAll('details summary')).some(e => e.textContent.includes('global-smoke-rule') && e.textContent.includes('仅建议'))`)
    await click('[role="tab"]', '原始 JSON')
    await waitFor(visible('[role="tabpanel"] pre'))
    const saved = await evaluate(`JSON.parse(document.querySelector('[role="tabpanel"] pre').textContent).rules.find(r => r.id === 'global-smoke-rule')`)
    assert.deepEqual([saved.expressivity, saved.enforcement, saved.predicate, saved.on_hit, saved.narrative], ['advisory_only', 'advisory', null, 'deny', guidance])
    await nav('规则库')
    await waitFor(`document.querySelector('h1')?.textContent.includes('全局规则')`)
    await screenshot('desktop-global-rules')
    await nav('首页')
    await waitFor(`document.body.innerText.includes('全局基线')`)
    await screenshot('desktop-global-home')
  })

  await check('create project through the shell dialog', async () => {
    await createProject(projectOne, workspace)
    await waitFor(`document.body.innerText.includes(${q(projectOne)})`)
  })

  await check('a workspace with no local version inherits, simulates and validates the global baseline', async () => {
    assert.equal((await readProjection()).policyVersion, 'policy-v0+global-v1')
    await nav('规则库')
    await waitFor(`document.body.innerText.includes('继承全局规则 v1')`)
    await nav('模拟测试')
    await waitFor(visible('form select'))
    await setByLabel('工具', 'read')
    await setByLabel('操作', 'file_read')
    await setByLabel('对象', `${workspace}/example.pem`)
    await click('button', '开始模拟')
    await waitFor(`document.body.innerText.includes('评估依据 · 全局版本 1') && document.body.innerText.includes('credential-0-1') && document.body.innerText.includes('deny')`)
    await nav('编辑草稿')
    await click('button', '当前规则')
    await waitFor(`document.body.innerText.includes('规则 · 0')`)
    await click('button', '检查草稿')
    await waitFor(`document.body.innerText.includes('检查通过')`)
    await nav('首页')
  })

  await check('global project is selectable once and its home mode switch round-trips', async () => {
    const projects = await evaluate(`fetch('/api/projects').then(response => response.json())`)
    const globals = projects.filter((project) => project.kind === 'global')
    assert.equal(globals.length, 1, 'expected exactly one global project')
    const globalId = globals[0].id
    assert.ok(globalId, 'global project id missing')

    const projectId = await evaluate(`document.querySelector('#project-select')?.value`)
    assert.ok(projectId && projectId !== globalId, 'active project missing')
    await waitFor(`document.querySelector('#project-select')?.value === ${q(projectId)} && ${visible('#home-mode-switch')} && document.querySelector('#home-mode-switch')?.hasAttribute('aria-checked') && document.querySelector('#home-mode-title')?.textContent.trim().length > 0 && !document.querySelector('#home-mode-title')?.textContent.includes('未知')`)
    const projectState = await evaluate(`({ checked: document.querySelector('#home-mode-switch')?.getAttribute('aria-checked'), title: document.querySelector('#home-mode-title')?.textContent.trim() })`)

    const options = await evaluate(`Array.from(document.querySelectorAll('#project-select option')).map(option => ({ value: option.value, text: option.textContent.trim() }))`)
    assert.equal(options[0]?.value, globalId, 'first option is not the global project')
    assert.equal(options[0]?.text, '全局', 'first option is not labelled 全局')
    assert.equal(options.filter(option => option.value === globalId).length, 1, 'global project option is duplicated')
    assert.ok(options.every(option => option.value !== ''), 'empty placeholder option is still present')
    assert.ok(options.every(option => !option.text.includes('请选择项目')), 'placeholder option text is still present')

    const globalConfig = () => evaluate(`fetch('/api/config').then(response => response.json())`)

    await setBySelector('#project-select', globalId)
    await waitFor(`document.querySelector('#project-select')?.value === ${q(globalId)} && document.body.innerText.includes('全局基线') && document.querySelector('#home-mode-switch')?.getAttribute('aria-checked') === 'false'`)
    await screenshot('desktop-global-home-switch')

    await click('#home-mode-switch')
    await waitFor(`document.querySelector('#project-select')?.value === ${q(globalId)} && document.querySelector('#home-mode-switch')?.getAttribute('aria-checked') === 'true' && document.querySelector('#home-mode-title')?.textContent.includes('正在管理') && document.body.innerText.includes('已切换为正在管理')`)
    let config = await globalConfig()
    assert.equal(config.enabled, true)
    assert.equal(config.mode, 'managed')
    assert.equal(config.advisoryInjection, false)

    await click('#home-mode-switch')
    await waitFor(`document.querySelector('#project-select')?.value === ${q(globalId)} && document.querySelector('#home-mode-switch')?.getAttribute('aria-checked') === 'false' && document.querySelector('#home-mode-title')?.textContent.includes('仅记录') && document.body.innerText.includes('已切换为仅记录')`)
    config = await globalConfig()
    assert.equal(config.mode, 'log-only')
    assert.equal(config.advisoryInjection, false)

    await setBySelector('#project-select', projectId)
    await waitFor(`document.querySelector('#project-select')?.value === ${q(projectId)} && document.querySelector('#home-mode-switch')?.getAttribute('aria-checked') === ${q(projectState.checked)} && document.querySelector('#home-mode-title')?.textContent.includes(${q(projectState.title)}) && Array.from(document.querySelectorAll('.home-mode .panel-title')).some(element => element.textContent.includes(${q(projectOne)}))`)
  })

  await check('global harness switches are visible, clickable and persistent', async () => {
    await nav('设置')
    await waitFor(visible('#pref-harness'))
    const initial = await evaluate(`['global-harness-enabled', 'global-advisory-injection'].map(id => {
      const track = document.getElementById(id)
      const thumb = track.querySelector('[data-slot="switch-thumb"]')
      const trackRect = track.getBoundingClientRect()
      const thumbRect = thumb.getBoundingClientRect()
      return { state: track.getAttribute('data-state'), background: getComputedStyle(track).backgroundColor, thumbOffset: thumbRect.left - trackRect.left }
    })`)
    assert.deepEqual(initial.map(item => item.state), ['checked', 'unchecked'])
    for (const item of initial) assert.notEqual(item.background, 'rgba(0, 0, 0, 0)', 'switch track is transparent')
    assert.ok(initial[0].thumbOffset > initial[1].thumbOffset, 'checked thumb did not move to the on position')

    await click('#global-harness-enabled')
    await click('#global-advisory-injection')
    await waitFor(`document.querySelector('#global-harness-enabled')?.getAttribute('aria-checked') === 'false' && document.querySelector('#global-advisory-injection')?.getAttribute('aria-checked') === 'true'`)
    await click('#pref-harness button[type="submit"]')
    await waitFor(`document.body.innerText.includes('默认设置已保存；助手要重新加载才生效。') && document.querySelector('#pref-harness button[type="submit"]')?.disabled`)

    await send('Page.reload', { ignoreCache: true })
    await waitFor(`${visible('#pref-harness')} && document.querySelector('#global-harness-enabled')?.getAttribute('aria-checked') === 'false' && document.querySelector('#global-advisory-injection')?.getAttribute('aria-checked') === 'true'`)

    await click('#global-harness-enabled')
    await click('#global-advisory-injection')
    await click('#pref-harness button[type="submit"]')
    await waitFor(`document.querySelector('#global-harness-enabled')?.getAttribute('aria-checked') === 'true' && document.querySelector('#global-advisory-injection')?.getAttribute('aria-checked') === 'false' && document.querySelector('#pref-harness button[type="submit"]')?.disabled`)
  })

  await check('Jev settings are global: save, reload and test through the browser', async () => {
    await nav('设置')
    await click('nav[aria-label="设置分区"] button', '审查服务（Jev）')
    await waitFor(`${visible('#pref-jev')}`)
    await setByLabel('Base URL', providerUrl)
    await setByLabel('默认模型', 'typesafe/jev-1.14')
    await setByLabel('API key', 'e2e-synthetic-jev-key')
    await click('button', '保存配置')
    await waitFor(`document.body.innerText.includes('Jev 配置已保存。')`)
    assert.equal(await evaluate(`document.querySelector('input[type=password]')?.value`), '')

    const projectId = await evaluate(`document.querySelector('#project-select')?.value`)
    assert.ok(projectId, 'active project missing')
    const configPath = path.join(dataDir, 'jev', 'jev.local.json')
    const saved = JSON.parse(await readFile(configPath, 'utf8'))
    assert.equal(saved.apiKey, 'e2e-synthetic-jev-key')
    if (process.platform !== 'win32') assert.equal((await stat(configPath)).mode & 0o777, 0o600)

    await nav('项目概况')
    await nav('设置')
    await click('nav[aria-label="设置分区"] button', '审查服务（Jev）')
    await waitFor(`${visible('#pref-jev')} && document.body.innerText.includes('已保存 API key；留空将保留现有密钥。')`)
    await click('button', '测试已保存配置')
    await waitFor(`document.body.innerText.includes('Jev 连接成功，模型：typesafe/jev-1.14。')`)
    assert.deepEqual(providerRequests, [{ authorized: true, connectionTest: true }])
    assert.equal(await evaluate(`document.body.innerText.includes('e2e-synthetic-jev-key')`), false)
    await screenshot('desktop-jev-settings')

    // The Jev configuration is one global service: it stays identical while
    // the built-in Global Project is the active project.
    await setBySelector('#project-select', 'global')
    await waitFor(`document.querySelector('#project-select')?.value === 'global'`)
    await click('nav[aria-label="设置分区"] button', '审查服务（Jev）')
    await waitFor(`${visible('#pref-jev')} && document.body.innerText.includes('typesafe/jev-1.14') && document.body.innerText.includes('已保存')`)
    await setBySelector('#project-select', projectId)
    await waitFor(`document.querySelector('#project-select')?.value === ${q(projectId)} && document.body.innerText.includes(${q(projectOne)})`)
    await evaluate(`document.querySelector('main.workspace').scrollTop = 0`)
    await click('nav[aria-label="设置分区"] button', '助手默认设置')
    await waitFor(`${visible('#pref-harness')}`)
    await screenshot('desktop-settings-top')
    await click('nav[aria-label="设置分区"] button', '关于')
    await waitFor(`${visible('#pref-about')}`)
    const aboutText = await evaluate(`document.querySelector('#pref-about').textContent`)
    assert.match(aboutText, /v\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?/i)
    assert.match(aboutText, /预览版\s*·\s*[0-9a-f]{7}/i)
    assert.ok(aboutText.includes('Apache License 2.0'))
    assert.ok(aboutText.includes('github.com/g2nnyS/project-amos'))
    await screenshot('desktop-settings-about')
    await key('Home')
    await waitFor(`${visible('#pref-harness')}`)
  })

  await check('seed candidate, add a project rule and validate on the server', async () => {
    await nav('编辑草稿')
    await click('button', '内置示例')
    await waitFor(`document.body.innerText.includes('规则字段') && ${visible('button')}`)
    // Repository rules are the global catalog. A project adds its own rule ID
    // instead of silently redefining the global deny table.
    await click('button', '添加')
    await waitFor(`document.body.innerText.includes('new-rule-1')`)
    await setByLabel('规则 ID', 'project-smoke-rule')
    await setByLabel('说明', 'E2E project-specific smoke rule; never an execution authorization.')

    const entry = '.condition-grid .value-entry'
    const chipValues = `Array.from(document.querySelectorAll('.condition-grid .value-chip input'), input => input.value)`
    await waitFor(visible(entry))
    assert.deepEqual(await evaluate(chipValues), ['file_read'])
    await click('.value-chip button')
    assert.deepEqual(await evaluate(chipValues), [])
    await click(entry)
    for (const value of ['file_read', 'file_stat', 'file_search', 'file_stat']) {
      await send('Input.insertText', { text: value })
      await key('Enter')
    }
    assert.deepEqual(await evaluate(chipValues), ['file_read', 'file_stat', 'file_search', 'file_stat'])

    const conditionBuilderGeometry = `function () {
      const section = document.querySelector('.condition-grid')?.closest('section.panel')
      const rect = (e) => { const r = e.getBoundingClientRect(); return { top: r.top, left: r.left, right: r.right, bottom: r.bottom, width: r.width, height: r.height } }
      const grid = section?.querySelector('.condition-grid') ?? null
      const selects = grid ? Array.from(grid.querySelectorAll('select')) : []
      const box = grid?.querySelector('.condition-values')
      const strip = box?.querySelector('.value-chips')
      const entry = box?.querySelector('.value-entry')
      const iconButtons = grid ? Array.from(grid.querySelectorAll('button[aria-label]')).map(b => ({ label: b.getAttribute('aria-label').trim(), svg: !!b.querySelector('svg') })) : []
      const main = document.querySelector('main.workspace')
      return {
        visible: !!section && section.getClientRects().length > 0,
        field: selects[0] ? rect(selects[0]) : null,
        operator: selects[1] ? rect(selects[1]) : null,
        value: box ? rect(box) : null,
        entry: entry ? rect(entry) : null,
        chipRows: strip ? new Set(Array.from(strip.children, chip => rect(chip).top)).size : 0,
        scrollsInsideField: !!strip && strip.scrollWidth > strip.clientWidth,
        iconButtons,
        doc: { scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth },
        main: main ? { scroll: main.scrollWidth, client: main.clientWidth } : null,
      }
    }`
    const conditionBuilderScroll = `function () {
      const section = document.querySelector('.condition-grid')?.closest('section.panel')
      if (!section) return false
      section.scrollIntoView({ block: 'center', behavior: 'instant' })
      return true
    }`

    assert.equal(await callInPage(conditionBuilderScroll), true, 'condition builder section missing')
    await sleep(150)
    const builder = await callInPage(conditionBuilderGeometry)
    assert.equal(builder.visible, true, 'condition builder is not visible')
    assert.ok(builder.field && builder.field.width >= 120 && builder.field.height >= 30, `field control is too small: ${JSON.stringify(builder.field)}`)
    assert.ok(builder.operator && builder.operator.width >= 110 && builder.operator.height >= 30, `operator control is too small: ${JSON.stringify(builder.operator)}`)
    assert.ok(builder.value && builder.value.width >= 140 && builder.value.height >= 30, `value control is too small: ${JSON.stringify(builder.value)}`)
    assert.equal(builder.chipRows, 1, 'values wrap onto multiple lines')
    assert.ok(builder.iconButtons.length >= 2, 'condition builder icon buttons are missing')
    for (const button of builder.iconButtons) {
      assert.ok(button.label.length > 0, 'condition builder icon button has no aria-label')
      assert.equal(button.svg, true, `condition builder icon button "${button.label}" has no svg glyph`)
    }
    assert.ok(builder.doc.scroll <= builder.doc.client, `rule editor overflows horizontally: ${JSON.stringify(builder.doc)}`)
    assert.ok(!builder.main || builder.main.scroll <= builder.main.client, `rule editor main area overflows: ${JSON.stringify(builder.main)}`)
    await screenshot('desktop-rule-editor-condition-builder')

    // Mobile layout: single-column conditions with every control inside the viewport.
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
    try {
      await waitForCall(`function () {
        const selects = Array.from(document.querySelectorAll('.condition-grid select'))
        if (selects.length < 2) return false
        return selects[1].getBoundingClientRect().top >= selects[0].getBoundingClientRect().bottom - 1
      }`, [], 5000)
      assert.equal(await callInPage(conditionBuilderScroll), true, 'condition builder section missing at 390px')
      await sleep(150)
      const mobileBuilder = await callInPage(conditionBuilderGeometry)
      assert.ok(mobileBuilder.doc.scroll <= mobileBuilder.doc.client, `mobile rule editor overflows horizontally: ${JSON.stringify(mobileBuilder.doc)}`)
      assert.ok(!mobileBuilder.main || mobileBuilder.main.scroll <= mobileBuilder.main.client, `mobile rule editor main area overflows: ${JSON.stringify(mobileBuilder.main)}`)
      for (const [name, control] of Object.entries({ field: mobileBuilder.field, operator: mobileBuilder.operator, value: mobileBuilder.value, entry: mobileBuilder.entry })) {
        assert.ok(control && control.width > 0 && control.left >= 0 && control.right <= mobileBuilder.doc.client + 1, `mobile ${name} control is outside the viewport: ${JSON.stringify(control)}`)
      }
      assert.equal(mobileBuilder.chipRows, 1, 'mobile values wrap onto multiple lines')
      assert.equal(mobileBuilder.scrollsInsideField, true, 'long value lists must scroll inside the field')
      await screenshot('mobile-rule-editor-condition-builder')
      await click('.value-chip:nth-child(2) button')
      assert.deepEqual(await evaluate(chipValues), ['file_read', 'file_search', 'file_stat'], 'remove only the selected occurrence')
      await click('.value-chip button[aria-label="移除 file_search"]')
      assert.deepEqual(await evaluate(chipValues), ['file_read', 'file_stat'])
    } finally {
      await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    }

    await click(entry)
    await send('Input.insertText', { text: 'file_list' })
    await click('button', '检查草稿')
    await waitFor(`document.body.innerText.includes('检查通过')`)
    assert.deepEqual(await evaluate(chipValues), ['file_read', 'file_stat', 'file_list'], 'validation lost the last typed value')
  })

  await check('simulate draft before submission and assert editor has no request fields', async () => {
    await click('button', '模拟草稿')
    await waitFor(`${visible('section.panel')} && document.body.innerText.includes('工具') && document.body.innerText.includes('操作') && document.body.innerText.includes('对象')`)
    assert.equal(await evaluate(`document.body.innerText.includes('申请信息')`), false, 'editor still shows request information section')
    assert.equal(await evaluate(`document.querySelector('input[type="datetime-local"]')`), null, 'editor still has expiry field')

    await click('button', '读取源码文件')
    await sleep(200)
    const presetValues = await evaluate(`(() => {
      const labels = Array.from(document.querySelectorAll('label'))
      const value = (text) => labels.find(l => l.textContent.trim().includes(text))?.querySelector('input,select')?.value ?? ''
      return { tool: value('工具'), operation: value('操作'), target: value('对象') }
    })()`)
    assert.equal(presetValues.tool, 'fs', 'preset did not fill tool')
    assert.equal(presetValues.operation, 'file_read', 'preset did not fill operation')
    assert.ok(presetValues.target.startsWith(workspace) && presetValues.target.endsWith('/src/main.ts'), `preset target is not workspace-relative: ${presetValues.target}`)

    await click('button', '读取 SSH 私钥')
    await sleep(200)
    const denyPresetValues = await evaluate(`(() => {
      const labels = Array.from(document.querySelectorAll('label'))
      const value = (text) => labels.find(l => l.textContent.trim().includes(text))?.querySelector('input,select')?.value ?? ''
      return { tool: value('工具'), operation: value('操作'), target: value('对象') }
    })()`)
    assert.equal(denyPresetValues.tool, 'fs', 'deny preset did not fill tool')
    assert.equal(denyPresetValues.operation, 'file_read', 'deny preset did not fill operation')
    assert.ok(denyPresetValues.target.startsWith(workspace) && denyPresetValues.target.endsWith('/.ssh/id_ed25519'), `deny preset target is not workspace-relative: ${denyPresetValues.target}`)
    await click('button', '开始模拟')
    await waitForCall(`function () {
      const panel = Array.from(document.querySelectorAll('section.panel')).find(s => s.querySelector('.panel-title')?.textContent.trim() === '模拟草稿')
      return !!panel && panel.textContent.includes('credential-0-1') && /处理结果\s*deny/i.test(panel.textContent)
    }`)

    await setByLabel('工具', 'shell')
    await setByLabel('操作', 'file_read')
    await setByLabel('对象', workspace)
    await click('button', '开始模拟')
    await waitForCall(`function () {
      const panel = Array.from(document.querySelectorAll('section.panel')).find(s => s.querySelector('.panel-title')?.textContent.trim() === '模拟草稿')
      return !!panel && panel.textContent.includes('project-smoke-rule') && /处理结果\s*log/i.test(panel.textContent)
    }`)

    await setBySelector('.condition-grid .value-chip input', 'execute')
    await setByLabel('处理方式', 'deny')

    await setByLabel('操作', 'execute')
    await click('button', '开始模拟')
    await waitForCall(`function () {
      const panel = Array.from(document.querySelectorAll('section.panel')).find(s => s.querySelector('.panel-title')?.textContent.trim() === '模拟草稿')
      return !!panel && panel.textContent.includes('project-smoke-rule') && /处理结果\s*deny/i.test(panel.textContent)
    }`)
    const draftNote = await evaluate(`document.body.innerText.includes('模拟会计入项目继承的全局规则，不会发布新版本')`)
    assert.equal(draftNote, true, 'draft simulation does not show unpublished disclaimer')
  })

  await check('submit immutable proposal from the editor', async () => {
    await click('button', '提交审批')
    await waitFor(`location.hash.startsWith('#/proposals/') && document.body.innerText.includes('申请详情')`)
    await waitFor(`document.body.innerText.includes('待审批')`)
  })

  await check('draft changes topbar spans the panel and raw JSON stays usable on desktop and mobile', async () => {
    const draftPanelScroll = `function () {
      const panel = Array.from(document.querySelectorAll('section.panel')).find(s => s.querySelector('.panel-title')?.textContent.trim() === '草稿改动')
      if (!panel) return false
      panel.scrollIntoView({ block: 'start', behavior: 'instant' })
      return true
    }`
    const draftPanelGeometry = `function () {
      const panel = Array.from(document.querySelectorAll('section.panel')).find(s => s.querySelector('.panel-title')?.textContent.trim() === '草稿改动')
      const rect = (e) => { const r = e.getBoundingClientRect(); return { top: r.top, left: r.left, right: r.right, bottom: r.bottom, width: r.width, height: r.height } }
      const list = panel?.querySelector('[role="tablist"]') ?? null
      const tabs = list ? Array.from(list.querySelectorAll('[role="tab"]')).map(t => ({ text: t.textContent.trim(), selected: t.getAttribute('aria-selected') === 'true', rect: rect(t) })) : []
      const tabpanel = panel ? Array.from(panel.querySelectorAll('[role="tabpanel"]')).find(p => p.getClientRects().length) ?? null : null
      const grid = tabpanel ? Array.from(tabpanel.children).find(c => c.classList.contains('grid')) ?? null : null
      const main = document.querySelector('main.workspace')
      return {
        panel: panel ? rect(panel) : null,
        panelScroll: panel ? { scroll: panel.scrollWidth, client: panel.clientWidth } : null,
        list: list ? rect(list) : null,
        tabs,
        tabpanel: tabpanel ? rect(tabpanel) : null,
        blocks: grid ? Array.from(grid.children).map(rect) : [],
        doc: { scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth },
        main: main ? { scroll: main.scrollWidth, client: main.clientWidth } : null,
      }
    }`

    await waitForCall(`function () {
      const panel = Array.from(document.querySelectorAll('section.panel')).find(s => s.querySelector('.panel-title')?.textContent.trim() === '草稿改动')
      return !!panel && !!panel.querySelector('[role="tablist"]') && panel.querySelectorAll('[role="tab"]').length === 3 && Array.from(panel.querySelectorAll('[role="tabpanel"]')).some(p => p.getClientRects().length)
    }`)
    assert.equal(await callInPage(draftPanelScroll), true, 'draft changes panel missing')
    await sleep(150)

    const assertTopbar = (layout, label) => {
      assert.ok(layout.panel && layout.list && layout.tabpanel, `${label}: draft changes panel, tablist or tab content missing`)
      assert.deepEqual(layout.tabs.map(tab => tab.text), ['内容改动', '选用范围', '原始 JSON'], `${label}: tab labels changed`)
      const top = layout.tabs[0].rect.top
      for (const tab of layout.tabs) assert.ok(Math.abs(tab.rect.top - top) <= 2, `${label}: tab "${tab.text}" is not on the same row`)
      for (let i = 1; i < layout.tabs.length; i += 1) assert.ok(layout.tabs[i].rect.left > layout.tabs[i - 1].rect.left, `${label}: tab "${layout.tabs[i].text}" is not to the right of its neighbour`)
      assert.ok(layout.list.bottom <= layout.tabpanel.top + 1, `${label}: tablist is not above the tab content`)
      assert.ok(layout.list.width >= layout.panel.width - 8, `${label}: tablist does not span the panel (${layout.list.width} of ${layout.panel.width})`)
      assert.ok(layout.list.left - layout.panel.left <= 8, `${label}: tablist is inset from the panel`)
      for (const tab of layout.tabs) assert.ok(tab.rect.right <= layout.panel.right + 1 && tab.rect.left >= layout.panel.left - 1, `${label}: tab "${tab.text}" escapes the panel`)
    }

    const topbar = await callInPage(draftPanelGeometry)
    assertTopbar(topbar, 'desktop')
    assert.ok(topbar.tabs.find(tab => tab.text === '内容改动')?.selected, 'desktop: semantic tab is not selected')
    assert.ok(topbar.doc.scroll <= topbar.doc.client, `desktop: draft changes page overflows: ${JSON.stringify(topbar.doc)}`)
    assert.ok(!topbar.main || topbar.main.scroll <= topbar.main.client, `desktop: main area overflows: ${JSON.stringify(topbar.main)}`)

    await click('[role="tab"]', '原始 JSON')
    await waitForCall(`function () {
      const panel = Array.from(document.querySelectorAll('section.panel')).find(s => s.querySelector('.panel-title')?.textContent.trim() === '草稿改动')
      const tabpanel = panel ? Array.from(panel.querySelectorAll('[role="tabpanel"]')).find(p => p.getClientRects().length) : null
      return !!tabpanel && tabpanel.textContent.includes('草稿 JSON') && tabpanel.textContent.includes('当前已发布 JSON')
    }`)
    const raw = await callInPage(draftPanelGeometry)
    assertTopbar(raw, 'desktop raw')
    assert.equal(raw.blocks.length, 2, 'desktop raw tab does not show both JSON documents')
    const [leftJson, rightJson] = raw.blocks
    assert.ok(leftJson.right <= rightJson.left, `desktop JSON blocks overlap: ${JSON.stringify(raw.blocks)}`)
    assert.ok(Math.abs(leftJson.top - rightJson.top) <= 2, 'desktop JSON blocks are not side by side')
    assert.ok(leftJson.width >= 200 && rightJson.width >= 200, `desktop JSON blocks are too narrow: ${JSON.stringify(raw.blocks)}`)
    assert.ok(leftJson.left >= raw.panel.left - 1 && rightJson.right <= raw.panel.right + 1, 'desktop JSON blocks escape the panel')
    assert.ok(raw.doc.scroll <= raw.doc.client, `desktop raw JSON overflows the page: ${JSON.stringify(raw.doc)}`)
    assert.ok(!raw.main || raw.main.scroll <= raw.main.client, `desktop raw JSON overflows main: ${JSON.stringify(raw.main)}`)
    await screenshot('desktop-candidate-raw-topbar')

    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
    try {
      await waitForCall(`function () {
        const panel = Array.from(document.querySelectorAll('section.panel')).find(s => s.querySelector('.panel-title')?.textContent.trim() === '草稿改动')
        const tabpanel = panel ? Array.from(panel.querySelectorAll('[role="tabpanel"]')).find(p => p.getClientRects().length) : null
        const grid = tabpanel ? Array.from(tabpanel.children).find(c => c.classList.contains('grid')) : null
        if (!grid || grid.children.length < 2) return false
        return grid.children[1].getBoundingClientRect().top >= grid.children[0].getBoundingClientRect().bottom
      }`, [], 5000)
      assert.equal(await callInPage(draftPanelScroll), true, 'draft changes panel missing at 390px')
      await sleep(150)
      const mobileRaw = await callInPage(draftPanelGeometry)
      assertTopbar(mobileRaw, 'mobile raw')
      assert.ok(mobileRaw.tabs.find(tab => tab.text === '原始 JSON')?.selected, 'mobile: raw tab is not selected')
      assert.ok(mobileRaw.doc.scroll <= mobileRaw.doc.client, `mobile raw JSON overflows the page: ${JSON.stringify(mobileRaw.doc)}`)
      assert.ok(!mobileRaw.main || mobileRaw.main.scroll <= mobileRaw.main.client, `mobile raw JSON overflows main: ${JSON.stringify(mobileRaw.main)}`)
      assert.ok(mobileRaw.panelScroll.scroll <= mobileRaw.panelScroll.client, `mobile draft changes panel content overflows: ${JSON.stringify(mobileRaw.panelScroll)}`)
      assert.equal(mobileRaw.blocks.length, 2, 'mobile raw tab does not show both JSON documents')
      const [mobileTop, mobileBottom] = mobileRaw.blocks
      assert.ok(mobileBottom.top >= mobileTop.bottom, `mobile JSON blocks are not single-column: ${JSON.stringify(mobileRaw.blocks)}`)
      await screenshot('mobile-candidate-raw-topbar')
    } finally {
      await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    }

    await click('[role="tab"]', '内容改动')
    await waitForCall(`function () {
      const tab = Array.from(document.querySelectorAll('[role="tab"]')).find(t => t.textContent.trim() === '内容改动')
      return !!tab && tab.getAttribute('aria-selected') === 'true' && Array.from(document.querySelectorAll('[role="tabpanel"]')).some(p => p.getClientRects().length)
    }`)
  })

  await check('new proposal is immediately visible in the shared proposal list', async () => {
    await click('a', '返回申请列表')
    await waitFor(`location.hash === '#/proposals' && document.body.innerText.includes('规则变更')`)
    await click('table tbody tr:first-child td:first-child a')
    await waitFor(`location.hash.startsWith('#/proposals/') && document.body.innerText.includes('待审批')`)
  })

  await check('approve and publish the proposal', async () => {
    await click('button', '批准并发布')
    await waitFor(visible('[role="alertdialog"]'))
    await click('[role="alertdialog"] button', '确认')
    await waitFor(`document.body.innerText.includes('已批准')`)
  })

  await check('overview reflects the newly published current version', async () => {
    await nav('项目概况')
    await waitFor(`Array.from(document.querySelectorAll('article')).some(e => e.querySelector('.eyebrow')?.textContent.trim() === '当前版本' && e.textContent.includes('v1') && !e.textContent.includes('尚未发布'))`)
  })

  /** Fetch the published policy once; every rule-table expectation derives from it. */
  const projectId = await evaluate(`document.querySelector('#project-select')?.value`)
  assert.ok(projectId, 'active project missing')
  const policy = await evaluate(`fetch(${q(`/api/projects/${encodeURIComponent(projectId)}/policy`)}).then((response) => response.json())`)
  assert.ok(policy && Array.isArray(policy.candidate?.rules) && policy.candidate.rules.length > 0, 'published policy rules missing')
  const publishedRules = policy.candidate.rules
  assert.deepEqual(publishedRules.find(rule => rule.id === 'project-smoke-rule')?.predicate[0].args.operations,
    ['execute', 'file_stat', 'file_list'], 'published values differ from the edited chips')
  const groupsFor = (rules) => [
    { policyClass: 'security', ids: rules.filter((rule) => rule.policy_class === 'security').map((rule) => rule.id).sort() },
    { policyClass: 'engineering', ids: rules.filter((rule) => rule.policy_class === 'engineering').map((rule) => rule.id).sort() },
  ].filter((group) => group.ids.length)
  const unfilteredGroups = groupsFor(publishedRules)
  const readGroups = `(() => {
    const groups = { security: [], engineering: [] }
    for (const section of document.querySelectorAll('.rules-category')) {
      const title = section.querySelector('h3')?.textContent || ''
      const policyClass = title.includes('安全') ? 'security' : title.includes('工程') ? 'engineering' : null
      if (policyClass) groups[policyClass] = Array.from(section.querySelectorAll('.rules-category-link')).map((button) => button.textContent.trim()).sort()
    }
    return groups
  })()`

  async function assertGroups(expected, label) {
    const expectedIds = { security: [], engineering: [] }
    for (const group of expected) expectedIds[group.policyClass] = group.ids
    await waitFor(`JSON.stringify(${readGroups}) === ${q(JSON.stringify(expectedIds))}`)
    assert.deepEqual(await evaluate(readGroups), expectedIds, `${label}: grouped rule IDs`)
  }

  async function markRuleRow(ruleId) {
    const marked = await evaluate(`(() => {
      const target = Array.from(document.querySelectorAll('.rules-category-link')).find((button) => button.textContent.trim() === ${q(ruleId)})
      if (!target) return false
      document.querySelectorAll('[data-e2e-rule-row]').forEach((element) => element.removeAttribute('data-e2e-rule-row'))
      target.setAttribute('data-e2e-rule-row', '')
      target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
      return true
    })()`)
    assert.ok(marked, `rule row link not found: ${ruleId}`)
    await sleep(100)
  }

  const advancedFiltersVisible = `(${visible('select[aria-label="筛选领域"]')}) && (${visible('select[aria-label="筛选应用方式"]')}) && (${visible('select[aria-label="筛选类型"]')})`
  async function ensureMoreFilters() {
    if (await evaluate(advancedFiltersVisible)) return
    await click('button, [role="button"], summary', '更多筛选')
    await waitFor(advancedFiltersVisible)
  }

  const securityDenyRules = publishedRules.filter((rule) => rule.policy_class === 'security' && rule.expressivity === 'deterministic' && rule.on_hit === 'deny')
  assert.ok(securityDenyRules.length > 0, 'published policy has no security deny rules')

  await check('rule library renders grouped security and engineering tables from the published policy', async () => {
    await nav('规则库')
    await assertGroups(unfilteredGroups, 'unfiltered')
    await screenshot('desktop-rules-groups')
  })

  await check('dark desktop rules preview is captured and the prior theme preference is restored', async () => {
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    const priorTheme = await evaluate(`(() => {
      try {
        const stored = JSON.parse(localStorage.getItem('amos:console:preferences') || '{}')
        return ['light', 'dark', 'system'].includes(stored.theme) ? stored.theme : 'light'
      } catch { return 'light' }
    })()`)
    const priorLabel = { light: '浅色', dark: '深色', system: '跟随系统' }[priorTheme]
    const priorDark = await evaluate(`document.documentElement.classList.contains('dark')`)
    try {
      await nav('设置')
      await click('nav[aria-label="设置分区"] button', '外观与语言')
      await waitFor(visible('#pref-appearance'))
      await click('#pref-appearance button', '深色')
      await waitFor(`document.documentElement.classList.contains('dark')`)
      await nav('规则库')
      await assertGroups(unfilteredGroups, 'dark desktop')
      await evaluate(`document.querySelector('main.workspace')?.scrollTo(0, 0)`)
      await screenshot('desktop-rules-groups-dark')
    } finally {
      await nav('设置')
      await click('nav[aria-label="设置分区"] button', '外观与语言')
      await waitFor(visible('#pref-appearance'))
      await click('#pref-appearance button', priorLabel)
      await waitForCall(`function (label) {
        return Array.from(document.querySelectorAll('#pref-appearance button[aria-pressed="true"]')).some((button) => button.textContent.includes(label))
      }`, [priorLabel])
      await waitForCall(`function (theme) {
        try { return JSON.parse(localStorage.getItem('amos:console:preferences') || '{}').theme === theme } catch { return false }
      }`, [priorTheme])
      await waitForCall(`function (dark) {
        return document.documentElement.classList.contains('dark') === dark
      }`, [priorDark])
      assert.equal(await evaluate(`document.documentElement.classList.contains('dark')`), priorDark, 'resolved theme was not restored')
      await nav('规则库')
      await assertGroups(unfilteredGroups, 'after theme restore')
    }
  })

  await check('390px rules preview shows the populated grouped list without horizontal overflow', async () => {
    await nav('规则库')
    await assertGroups(unfilteredGroups, 'before 390px')
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
    try {
      await sleep(300)
      await assertGroups(unfilteredGroups, '390px')
      const layout = await evaluate(`(() => {
        const main = document.querySelector('main.workspace')
        return { scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth, mainScroll: main?.scrollWidth ?? 0, mainClient: main?.clientWidth ?? 0 }
      })()`)
      assert.ok(layout.scroll <= layout.client, `390px rules preview overflows horizontally: ${JSON.stringify(layout)}`)
      assert.ok(layout.mainScroll <= layout.mainClient, `390px rules preview main area overflows: ${JSON.stringify(layout)}`)
      await evaluate(`document.querySelector('main.workspace')?.scrollTo(0, 0)`)
      await screenshot('mobile-rules-groups')
    } finally {
      await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    }
  })

  await check('combined rule filters narrow both groups and persist in the URL across reload', async () => {
    // advisory_only + advisory keeps rules from both security and engineering
    // visible, so both group tables must react to the same combined filter.
    const sharedRules = publishedRules.filter((rule) => rule.expressivity === 'advisory_only' && rule.enforcement === 'advisory')
    const searchRule = sharedRules
      .filter((rule) => rule.policy_class === 'engineering')
      .sort((a, b) => b.id.length - a.id.length)[0]
    assert.ok(searchRule, 'no engineering advisory rule for the search filter')

    await ensureMoreFilters()
    await setBySelector('[aria-label="筛选类型"]', 'advisory_only')
    await setBySelector('[aria-label="筛选应用方式"]', 'advisory')
    await waitFor(`(() => {
      const p = new URLSearchParams(location.hash.split('?')[1] || '')
      return p.get('expressivity') === 'advisory_only' && p.get('enforcement') === 'advisory'
    })()`)
    await assertGroups(groupsFor(sharedRules), 'combined advisory filters')
    const adviceLabels = await evaluate(`Array.from(document.querySelectorAll('.rules-category-action'), cell => cell.innerText.trim())`)
    assert.ok(adviceLabels.every(label => label === '仅建议'), 'a guidance rule is labeled as a match action')

    await setBySelector('[aria-label="筛选分类"]', 'engineering')
    await setBySelector('[aria-label="筛选命中后处理"]', 'log')
    await waitFor(`new URLSearchParams(location.hash.split('?')[1]).get('onHit') === 'log'`)
    await assertGroups([], 'advice has no log action')
    await setBySelector('[aria-label="筛选命中后处理"]', '')
    await setBySelector('[aria-label="搜索规则"]', searchRule.id)
    await waitFor(`(() => {
      const p = new URLSearchParams(location.hash.split('?')[1] || '')
      return p.get('policyClass') === 'engineering' && !p.has('onHit')
        && p.get('enforcement') === 'advisory' && p.get('expressivity') === 'advisory_only'
        && p.get('search') === ${q(searchRule.id)} && !p.has('dimension')
    })()`)
    await assertGroups(groupsFor([searchRule]), 'combined engineering filters')
    const controls = await evaluate(`(() => {
      const value = (label) => document.querySelector('select[aria-label="' + label + '"], input[aria-label="' + label + '"]')?.value ?? null
      return {
        search: value('搜索规则'), policyClass: value('筛选分类'), onHit: value('筛选命中后处理'),
        enforcement: value('筛选应用方式'), expressivity: value('筛选类型'),
      }
    })()`)
    assert.deepEqual(controls, {
      search: searchRule.id, policyClass: 'engineering', onHit: '',
      enforcement: 'advisory', expressivity: 'advisory_only',
    }, 'filter controls do not reflect the combined URL state')
    await screenshot('desktop-rules-combined-filters')

    await send('Page.reload', { ignoreCache: true })
    await waitFor(`document.readyState === 'complete' && ${visible('#project-select')} && new URLSearchParams(location.hash.split('?')[1] || '').get('search') === ${q(searchRule.id)}`)
    await assertGroups(groupsFor([searchRule]), 'after reload')
    await ensureMoreFilters()
    assert.equal(await evaluate(`document.querySelector('[aria-label="筛选分类"]')?.value`), 'engineering', 'filter control did not survive reload')

    await click('button', '重置')
    await waitFor(`!location.hash.includes('?')`)
    await ensureMoreFilters()
    assert.equal(await evaluate(`document.querySelector('[aria-label="搜索规则"]')?.value`), '', 'search was not cleared')
    assert.equal(await evaluate(`document.querySelector('[aria-label="筛选分类"]')?.value`), '', 'policy class was not cleared')
    await assertGroups(unfilteredGroups, 'after reset')
  })

  await check('matrix filters, deep links and browser history keep grouped data aligned with the URL', async () => {
    await click('button, [role="button"], summary', '规则矩阵')
    await waitFor(visible('#rule-matrix-panel'))
    const advice = publishedRules.filter(rule => rule.expressivity === 'advisory_only')
    const totals = await evaluate(`Array.from(document.querySelector('#rule-matrix-panel tbody tr:last-child').cells, cell => Number(cell.textContent)).slice(1)`)
    const hardTotals = ['deny', 'confirm', 'log'].map(hit => publishedRules.filter(rule => rule.expressivity === 'deterministic' && rule.on_hit === hit).length)
    assert.deepEqual(totals, [...hardTotals, advice.length, publishedRules.length], 'advice counted as a match action')
    await click('#rule-matrix-panel th button', '仅建议')
    await waitFor(`new URLSearchParams(location.hash.split('?')[1]).get('expressivity') === 'advisory_only'`)
    await assertGroups(groupsFor(advice), 'advice matrix column')
    await click('button', '规则矩阵')
    await waitFor(visible('#rule-matrix-panel'))
    const cell = await evaluate(`(() => {
      for (const row of document.querySelectorAll('#rule-matrix-panel tbody tr')) {
        const cells = row.querySelectorAll('td')
        for (let i = 1; i <= 3; i++) {
          const button = cells[i]?.querySelector('button')
          if (!button) continue
          document.querySelectorAll('[data-e2e-matrix-cell]').forEach((element) => element.removeAttribute('data-e2e-matrix-cell'))
          button.setAttribute('data-e2e-matrix-cell', '')
          return { dimension: cells[0].innerText.trim(), hit: ['deny', 'confirm', 'log'][i - 1] }
        }
      }
      return null
    })()`)
    assert.ok(cell, 'no non-empty matrix cell')
    await click('[data-e2e-matrix-cell]')
    await waitForCall(`function (dimension, hit) {
      const p = new URLSearchParams(location.hash.split('?')[1] || '')
      return p.get('dimension') === dimension && p.get('onHit') === hit && !p.has('search') && !p.has('policyClass') && !p.has('enforcement') && !p.has('expressivity')
    }`, [cell.dimension, cell.hit])
    await ensureMoreFilters()
    assert.equal(await evaluate(`document.querySelector('[aria-label="筛选领域"]')?.value`), cell.dimension)
    assert.equal(await evaluate(`document.querySelector('[aria-label="筛选命中后处理"]')?.value`), cell.hit)
    const matrixRules = publishedRules.filter((rule) => rule.dimension === cell.dimension && rule.expressivity === 'deterministic' && rule.on_hit === cell.hit)
    assert.ok(matrixRules.length > 0, 'matrix filter has no published rules')
    await assertGroups(groupsFor(matrixRules), 'matrix filter')

    const focusRule = matrixRules.slice().sort((a, b) => b.id.length - a.id.length)[0]
    await setBySelector('[aria-label="搜索规则"]', focusRule.id)
    await waitFor(`(() => {
      const p = new URLSearchParams(location.hash.split('?')[1] || '')
      return p.get('search') === ${q(focusRule.id)} && p.get('dimension') === ${q(cell.dimension)} && p.get('onHit') === ${q(cell.hit)}
    })()`)
    await assertGroups(groupsFor([focusRule]), 'matrix filter plus search')

    await nav('项目概况')
    await waitFor(`location.hash === '#/boundary' && document.querySelector('h1')?.textContent.includes('项目概况')`)
    await evaluate('history.back()')
    await waitFor(`location.hash.startsWith('#/rules?') && document.querySelector('[aria-label="搜索规则"]')?.value === ${q(focusRule.id)}`)
    assert.equal(await evaluate(`new URLSearchParams(location.hash.split('?')[1] || '').get('dimension')`), cell.dimension)
    assert.equal(await evaluate(`new URLSearchParams(location.hash.split('?')[1] || '').get('onHit')`), cell.hit)
    await assertGroups(groupsFor([focusRule]), 'after browser back')

    const directFilters = { policyClass: 'security', onHit: 'deny' }
    await evaluate(`location.hash = ${q(`#/rules?${new URLSearchParams(directFilters).toString()}`)}`)
    await waitFor(`(() => {
      const p = new URLSearchParams(location.hash.split('?')[1] || '')
      return p.get('policyClass') === 'security' && p.get('onHit') === 'deny'
    })()`)
    await ensureMoreFilters()
    assert.equal(await evaluate(`document.querySelector('[aria-label="筛选分类"]')?.value`), 'security')
    assert.equal(await evaluate(`document.querySelector('[aria-label="筛选命中后处理"]')?.value`), 'deny')
    await assertGroups(groupsFor(securityDenyRules), 'direct deep link')
  })

  await check('rule inspector tabs, read-only raw data and Escape focus restoration', async () => {
    const target = securityDenyRules[0]
    await markRuleRow(target.id)
    const rowButton = '[data-e2e-rule-row]'
    await click(rowButton)
    const inspector = '[role="complementary"][aria-label="规则检查器"]'
    await waitFor(visible(inspector))
    await waitFor(`document.activeElement?.getAttribute('aria-label') === '关闭检查器'`)
    await screenshot('desktop-rules-inspector-semantics')
    for (const [label, expected] of [['内容', '说明'], ['执行', '命中后处理'], ['证据', '探测'], ['原始', null]]) {
      await click(`${inspector} [role="tab"]`, label)
      await waitFor(`Array.from(document.querySelectorAll(${q(inspector + ' [role="tab"]')})).some(e => e.textContent.includes(${q(label)}) && e.getAttribute('aria-selected') === 'true')`)
      if (expected) await waitFor(`document.querySelector(${q(inspector)})?.textContent.includes(${q(expected)})`)
    }
    const raw = await callInPage(`function (selector) {
      const panel = document.querySelector(selector)
      const pre = panel.querySelector('pre')
      return { text: pre?.textContent, editable: !!panel.querySelector('input,textarea,[contenteditable="true"]') }
    }`, [inspector])
    assert.ok(raw.text, 'raw rule JSON missing')
    assert.equal(JSON.parse(raw.text).id, target.id, 'raw inspector shows a different rule')
    assert.equal(raw.editable, false, 'raw inspector contains editable fields')
    await screenshot('desktop-rules-inspector')
    await key('Escape')
    await waitFor(`!${visible(inspector)} && document.activeElement === document.querySelector(${q(rowButton)})`)
    assert.equal(await evaluate(`new URLSearchParams(location.hash.split('?')[1] || '').has('id')`), false)
    assert.equal(await evaluate(`new URLSearchParams(location.hash.split('?')[1] || '').get('policyClass')`), 'security')
  })

  await check('rule inspector shows Jev reviewer guidance only for guided rules', async () => {
    const inspector = '[role="complementary"][aria-label="规则检查器"]'
    const guidanceBlock = `${inspector} [data-e2e-jev-guidance]`
    const guided = publishedRules.find((rule) => rule.id === 'credential-0-1')
    assert.ok(guided?.jevGuidance, 'published seed rule credential-0-1 lost its Jev guidance')
    await markRuleRow(guided.id)
    await click('[data-e2e-rule-row]')
    await waitFor(visible(inspector))
    await waitFor(`!!document.querySelector(${q(guidanceBlock)})`)
    const block = await callInPage(`function (selector) {
      const el = document.querySelector(selector)
      if (!el) return null
      const cells = Array.from(el.querySelectorAll('dl > div')).map((row) => ({
        label: row.querySelector('dt')?.textContent.trim() ?? '',
        value: row.querySelector('dd')?.textContent.trim() ?? '',
      }))
      return { cells, editable: !!el.querySelector('input,textarea,select,[contenteditable="true"]') }
    }`, [guidanceBlock])
    assert.ok(block, 'guided rule renders no guidance block')
    const cells = new Map(block.cells.map((cell) => [cell.label, cell.value]))
    assert.equal(cells.get('风险容忍度'), '低', 'guidance risk tolerance is not localized')
    assert.equal(cells.get('最低置信度'), '0.9')
    assert.equal(cells.get('最高风险'), '0.3')
    assert.equal(cells.get('理由'), guided.jevGuidance.rationale)
    assert.equal(block.editable, false, 'guidance block contains editable controls')
    await screenshot('desktop-rules-inspector-jev-guidance')
    await key('Escape')
    await waitFor(`!${visible(inspector)}`)
    const unguided = securityDenyRules.find((rule) => !rule.jevGuidance)
    assert.ok(unguided, 'published policy has no security deny rule without Jev guidance')
    await markRuleRow(unguided.id)
    await click('[data-e2e-rule-row]')
    await waitFor(visible(inspector))
    await waitFor(`document.querySelector(${q(inspector)})?.textContent.includes(${q(unguided.id)})`)
    assert.equal(await evaluate(`!!document.querySelector(${q(guidanceBlock)})`), false, 'unguided rule renders a guidance block')
    await key('Escape')
    await waitFor(`!${visible(inspector)}`)
  })

  await check('mobile rule inspector is accessible and does not cause global overflow', async () => {
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
    const inspector = '[role="dialog"][aria-labelledby="rule-inspector-title"]'
    const target = securityDenyRules[0]
    try {
      await sleep(400)
      assert.ok(await evaluate(`document.querySelectorAll('[aria-label^="关闭提示"]').length <= 2`), 'notifications exceed visible cap')
      while (await evaluate(`(() => {
        const button = Array.from(document.querySelectorAll('[aria-label^="关闭提示"]')).find(e => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).display !== 'none')
        if (!button) return false
        button.click()
        return true
      })()`)) await sleep(50)
      await markRuleRow(target.id)
      await click('[data-e2e-rule-row]')
      await waitFor(visible(inspector))
      const layout = await callInPage(`function (selector) {
        const e = document.querySelector(selector), r = e.getBoundingClientRect()
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: innerWidth, height: innerHeight, scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth, focused: document.activeElement?.getAttribute('aria-label') }
      }`, [inspector])
      assert.ok(layout.left >= 0 && layout.right <= layout.width && layout.top < layout.height && layout.bottom > 0, `mobile inspector outside viewport: ${JSON.stringify(layout)}`)
      assert.equal(layout.focused, '关闭检查器')
      assert.ok(layout.scroll <= layout.client, `mobile inspector causes global horizontal overflow: ${JSON.stringify(layout)}`)
      await screenshot('mobile-rules-inspector')
      await key('Escape')
      await waitFor(`!${visible(inspector)}`)
    } catch (error) {
      await screenshot('failure-mobile-inspector').catch(() => {})
      throw error
    } finally {
      if (await evaluate(visible(inspector)).catch(() => false)) await key('Escape').catch(() => {})
      await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    }
  })

  const downloads = async (suffix) => (await readdir(downloadDir)).filter((name) => name.endsWith(suffix))

  await check('version page exports verified YAML and JSON downloads', async () => {
    await nav('版本')
    await click('a', '版本 1')
    await waitFor(`document.body.innerText.includes('版本 1') && ${visible('button')}`)
    for (const [label, extension] of [['下载 YAML', '.yaml'], ['下载 JSON', '.json']]) {
      const before = new Set(await downloads(extension))
      await click('button', label)
      let file
      for (let attempt = 0; attempt < 60 && !file; attempt += 1) {
        file = (await downloads(extension)).find((name) => !before.has(name))
        if (!file) await sleep(100)
      }
      assert.ok(file, `${label} produced no file`)
      const contents = await readFile(path.join(downloadDir, file), 'utf8')
      assert.ok(contents.length > 0, `${label} was empty`)
      assert.ok(!contents.includes(token), `${label} leaked the session token`)
      if (extension === '.yaml') exportedYaml = contents
      await rm(path.join(downloadDir, file))
    }
    assert.ok(exportedYaml.includes('format: amos-project-policy'), 'YAML export is not the versioned policy document')
  })

  await check('published projection is v2 and agrees with the activation artifact', async () => {
    assert.ok(existsSync(activationPath), 'publish did not write the harness activation artifact')
    const artifact = JSON.parse(await readFile(activationPath, 'utf8'))
    assert.equal(artifact.format, 'amos-unified-rule-catalog')
    assert.equal(artifact.project.workspace, workspace)
    assert.ok(artifact.activeRules.some((rule) => rule.id === 'global-smoke-rule'), 'global rule missing from project artifact')
    assert.ok(artifact.activeRules.some((rule) => rule.id === 'project-smoke-rule'), 'project supplement missing from project artifact')
    assert.match(artifact.project.projectConfigVersion, /\+global-v1$/)
    const projection = await readProjection()
    assert.equal(typeof projection.harness?.enabled, 'boolean')
    assert.ok(projection.harness?.mode === 'log-only' || projection.harness?.mode === 'managed')
    assert.equal(projection.managed?.enabled, projection.harness.enabled && projection.harness.mode === 'managed')

    const status = await runtimeStatusApi(projection.projectId)
    assert.equal(status.status, 'never', `unexpected initial runtime status ${status.status}`)
    assert.equal(status.projection.status, 'written')
    assert.equal(status.runtime, null)
  })

  await check('v2 harness reports update the runtime API and per-harness cards', async () => {
    const { projection, mode } = await writeHarnessReports()
    for (const harness of harnesses) {
      const report = JSON.parse(await readFile(harnessReportPath(harness), 'utf8'))
      assert.equal(report.format, 'amos-harness-runtime')
      assert.equal(report.version, 2)
      assert.equal(report.harness, harness)
      assert.equal(report.mode, mode)
      assert.equal(report.projectId, projection.projectId)
      assert.equal(report.activationDigest, projection.activationDigest)
      assert.equal(report.epoch, projection.epoch)
      assert.equal(report.policyVersion, projection.policyVersion)
      assert.equal(report.configDigest, projection.configDigest)
    }

    const status = await runtimeStatusApi(projection.projectId)
    assert.equal(status.status, 'loaded')
    assert.equal(status.projection.status, 'written')
    assert.equal(status.harnesses.pi.status, 'loaded')
    assert.equal(status.harnesses.opencode.status, 'loaded')
    assert.equal(status.harnesses.pi.runtime?.version, 2)
    assert.equal(status.harnesses.opencode.runtime?.version, 2)
    assert.equal(status.harnesses.pi.runtime?.configDigest, projection.configDigest)

    await nav('项目概况')
    const label = loadedCardLabel(mode)
    await waitFor(`document.body.innerText.includes('配置已写入助手') && ${harnessCardText('Pi')}.includes(${q(label)}) && ${harnessCardText('OpenCode')}.includes(${q(label)})`)
    await waitFor(`document.body.innerText.includes(${q(projection.configDigest)})`)
    await screenshot('desktop-runtime-loaded')
  })

  await check('legacy v1 fallback is identity-matched but unverified, and mismatched identity is stale', async () => {
    const projection = await readProjection()
    const legacyReport = (activationDigest) => ({
      format: 'amos-harness-runtime',
      version: 1,
      projectId: projection.projectId,
      activationDigest,
      epoch: projection.epoch,
      policyVersion: projection.policyVersion,
      loadedAt: new Date().toISOString(),
      harness: 'pi',
      mode: 'enforcing',
      capabilities: PI_MANAGED_CAPABILITIES,
    })

    await clearHarnessReports()
    await writeFile(legacyReportPath, JSON.stringify(legacyReport(projection.activationDigest)))
    // A v1 receipt has no comparable config digest. Matching identity is
    // explicitly unverified, never fully loaded under a v2 expectation.
    let status = await runtimeStatusApi(projection.projectId)
    assert.equal(status.runtime?.version, 1, 'legacy v1 report was not readable')
    assert.equal(status.harnesses.pi.runtime?.version, 1)
    assert.equal(status.harnesses.pi.runtime?.configDigest, undefined)
    assert.equal(status.harnesses.pi.status, 'loaded-unverified')
    assert.equal(status.harnesses.opencode.status, 'never')
    assert.equal(status.status, 'loaded-unverified')

    await nav('版本')
    await nav('项目概况')
    await waitFor(`${harnessCardText('Pi')}.includes('已识别 · 配置待核对')`)

    // Identity mismatch is still stale; the v1 fallback cannot mask a different policy.
    await writeFile(legacyReportPath, JSON.stringify(legacyReport(`sha256:${'0'.repeat(64)}`)))
    status = await runtimeStatusApi(projection.projectId)
    assert.equal(status.harnesses.pi.status, 'stale')
    assert.equal(status.harnesses.opencode.status, 'never')
    assert.equal(status.status, 'stale')

    await clearHarnessReports()
    await writeHarnessReports()
    const restored = await runtimeStatusApi(projection.projectId)
    assert.equal(restored.status, 'loaded')
    assert.equal(restored.harnesses.pi.status, 'loaded')
    assert.equal(restored.harnesses.opencode.status, 'loaded')
    assert.equal(restored.harnesses.pi.runtime?.mode, projectionReportMode(projection))
  })

  await check('imports the exported YAML through the same validation pipeline', async () => {
    await nav('编辑草稿')
    await waitFor(`${visible('button')} && document.body.innerText.includes('从哪里开始')`)
    await click('button', '当前规则')
    await waitFor(`document.body.innerText.includes('规则字段')`)
    const accepted = await evaluate(`(() => {
      const input = document.querySelector('input[type=file]');
      if (!input) return false;
      const transfer = new DataTransfer();
      transfer.items.add(new File([${q(exportedYaml)}], 'policy.yaml', { type: 'application/yaml' }));
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`)
    assert.ok(accepted, 'file input missing')
    await waitFor(`document.body.innerText.includes('导入成功')`)
    await click('button', '检查草稿')
    await waitFor(`document.body.innerText.includes('检查通过')`)
  })

  await check('rollback marks the previous v2 reports stale until the latest projection is loaded', async () => {
    await nav('版本')
    await click('a', '版本 1')
    await waitFor(`document.body.innerText.includes('版本 1')`)
    await click('button', '申请回滚到此版本')
    await waitFor(visible('[role="dialog"]'))
    assert.equal(await evaluate(`document.querySelector('[role="dialog"] input[type="datetime-local"]')`), null, 'rollback still has an expiry field')
    assert.equal(await evaluate(`document.querySelector('[role="dialog"] textarea')`), null, 'rollback still has a rationale field')
    await click('[role="dialog"] button', '提交申请')
    await waitFor(`location.hash.startsWith('#/proposals/') && document.body.innerText.includes('待审批') && document.body.innerText.includes('回滚到版本 1')`)
    await click('button', '批准并发布')
    await waitFor(visible('[role="alertdialog"]'))
    await click('[role="alertdialog"] button', '确认')
    await waitFor(`document.body.innerText.includes('已批准')`)
    await nav('版本')
    await waitFor(`document.body.innerText.includes('版本 2')`)
    await nav('项目概况')

    const previous = JSON.parse(await readFile(harnessReportPath('pi'), 'utf8'))
    const projection = await readProjection()
    assert.ok(
      previous.activationDigest !== projection.activationDigest ||
      previous.epoch !== projection.epoch ||
      previous.configDigest !== projection.configDigest,
      'rollback did not change the projection the previous reports must match',
    )
    let status = await runtimeStatusApi(projection.projectId)
    assert.equal(status.harnesses.pi.status, 'stale')
    assert.equal(status.harnesses.opencode.status, 'stale')
    assert.equal(status.status, 'stale')
    await waitFor(`${harnessCardText('Pi')}.includes('配置已更新，待重新加载') && ${harnessCardText('OpenCode')}.includes('配置已更新，待重新加载')`)

    const { projection: latest, mode } = await writeHarnessReports()
    await nav('版本')
    await nav('项目概况')
    status = await runtimeStatusApi(latest.projectId)
    assert.equal(status.status, 'loaded')
    assert.equal(status.harnesses.pi.status, 'loaded')
    assert.equal(status.harnesses.opencode.status, 'loaded')
    const label = loadedCardLabel(mode)
    await waitFor(`document.body.innerText.includes('配置已写入助手') && ${harnessCardText('Pi')}.includes(${q(label)}) && ${harnessCardText('OpenCode')}.includes(${q(label)})`)
  })

  await check('home switch moves the project between log-only and managing and the host projection follows', async () => {
    const projectId = await evaluate(`document.querySelector('#project-select')?.value`)
    assert.ok(projectId, 'active project missing')
    const modeSwitch = '#home-mode-switch'
    const harnessRow = (id) => `(document.querySelector('[data-harness="${id}"]')?.innerText ?? '')`
    const projectConfig = () => evaluate(`fetch(${q(`/api/projects/${encodeURIComponent(projectId)}/config`)}).then(r => r.json())`)

    await nav('首页')
    await waitFor(`location.hash === '#/' && document.querySelector('h1')?.textContent.includes('首页') && document.querySelector(${q(modeSwitch)})?.getAttribute('aria-checked') === 'false'`)
    await waitFor(`document.querySelector('#home-mode-title')?.textContent.includes('仅记录') && ${harnessRow('pi')}.includes('仅记录模式已生效')`)
    await screenshot('desktop-home-log-only')

    await click(modeSwitch)
    await waitFor(`document.querySelector(${q(modeSwitch)})?.getAttribute('aria-checked') === 'true' && document.querySelector('#home-mode-title')?.textContent.includes('正在管理') && document.body.innerText.includes('已切换为正在管理')`)
    let config = await projectConfig()
    assert.equal(config.harness.mode, 'managed')
    assert.equal(config.effectiveHarness.enabled, true)
    assert.equal(config.effectiveHarness.mode, 'managed')
    let projection = await readProjection()
    assert.equal(projection.harness?.mode, 'managed')
    assert.equal(projection.managed?.enabled, true)
    // Receipts for the previous projection stay stale until the harnesses reload.
    await waitFor(`${harnessRow('pi')}.includes('配置已更新，待重新加载') && document.body.innerText.includes('Pi 还在用旧配置')`)
    assert.equal((await writeHarnessReports()).mode, 'enforcing')
    await click('button[aria-label="刷新状态"]')
    await waitFor(`${harnessRow('pi')}.includes('管理模式已生效') && ${harnessRow('opencode')}.includes('管理模式已生效') && document.body.innerText.includes('已加载当前配置')`)
    await screenshot('desktop-home-managed')

    await click(modeSwitch)
    await waitFor(`document.querySelector(${q(modeSwitch)})?.getAttribute('aria-checked') === 'false' && document.querySelector('#home-mode-title')?.textContent.includes('仅记录')`)
    config = await projectConfig()
    assert.equal(config.harness.mode, 'log-only')
    projection = await readProjection()
    assert.equal(projection.managed?.enabled, false)
    assert.equal((await writeHarnessReports()).mode, 'log-only')
    await click('button[aria-label="刷新状态"]')
    await waitFor(`${harnessRow('pi')}.includes('仅记录模式已生效') && ${harnessRow('opencode')}.includes('仅记录模式已生效') && document.body.innerText.includes('Pi 和 OpenCode 已加载当前配置。')`)

    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
    try {
      await sleep(400)
      const layout = await evaluate(`(() => { const main = document.querySelector('main.workspace'); return { scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth, mainScroll: main.scrollWidth, mainClient: main.clientWidth }; })()`)
      assert.ok(layout.scroll <= layout.client && layout.mainScroll <= layout.mainClient, `mobile home overflow: ${JSON.stringify(layout)}`)
      await screenshot('mobile-home')
    } finally {
      await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    }
  })

  await check('history editing binds the proposal to the current published base', async () => {
    await evaluate(`location.hash = '#/editor?baseVersion=1'`)
    await waitFor(`location.hash === '#/editor?baseVersion=1' && ${visible('button')}`)
    await click('button', '加载历史版本 1')
    await waitFor(`document.body.innerText.includes('规则字段') && Array.from(document.querySelectorAll('.panel-kicker')).some(e => e.textContent.includes('基于版本 2'))`)
  })

  await check('simulation binds historical version provenance and clears changed input', async () => {
    const projectId = await evaluate(`document.querySelector('#project-select')?.value`)
    assert.ok(projectId, 'active project missing')
    await nav('模拟测试')
    await waitFor(`document.querySelector('form select') && Array.from(document.querySelectorAll('form select option')).some(o => o.value === '1')`)
    await setByLabel('工具', 'read')
    await setByLabel('操作', 'file_read')
    await setByLabel('对象', `${workspace}/example.txt`)
    await setByLabel('已发布版本', '1')
    await click('button', '开始模拟')
    await waitFor(`document.body.textContent.includes('评估依据 · 本地版本 1')`)
    const validProvenance = await evaluate(`(() => {
      const source = Array.from(document.querySelectorAll('p')).find(p => p.textContent.includes('评估依据 · 本地版本 1'))?.parentElement;
      const text = source?.textContent ?? '';
      return text.includes(${q(projectOne)}) && text.includes(${q(projectId)}) && /本地快照指纹：\\s*(?:sha256:)?[a-f0-9]{64}/i.test(text);
    })()`)
    assert.equal(validProvenance, true, 'historical project/version/digest provenance missing')
    await setByLabel('对象', `${workspace}/other.txt`)
    await waitFor(`!document.body.textContent.includes('评估依据 · 本地版本 1') && document.body.textContent.includes('输入操作并模拟后，这里会显示预计的处理结果')`)
  })

  await check('project list and version data are fenced per project', async () => {
    await createProject(projectTwo, path.join(runDir, 'amos-e2e-workspace-2'))
    await waitFor(`document.body.innerText.includes(${q(projectTwo)})`)
    await nav('版本')
    await waitFor(`document.body.innerText.includes('尚无已发布版本')`)
    await nav('申请')
    await waitFor(`document.body.innerText.includes('尚无申请')`)
    const secondId = await evaluate(`document.querySelector('#project-select')?.value`)
    assert.ok(secondId, 'second project id missing')
    await send('Page.reload', { ignoreCache: true })
    await waitFor(`${visible('nav[aria-label="主导航"]')} && document.querySelector('#project-select')?.value === ${q(secondId)}`)
    const firstId = await evaluate(`Array.from(document.querySelectorAll('#project-select option')).find(o=>o.textContent.includes(${q(projectOne)}))?.value`)
    assert.ok(firstId, 'first project option missing')
    await setBySelector('#project-select', firstId)
    await nav('版本')
    await waitFor(`document.body.innerText.includes('版本 2')`)
  })

  await check('logout clears the session and password relogin retains server projects', async () => {
    await click('[aria-label="退出登录"]')
    await waitFor(visible('input[type=password]'))
    const sessionAfterLogout = await evaluate(`fetch('/api/session', { credentials: 'same-origin' }).then(r => r.json()).then(s => s.authenticated)`)
    assert.equal(sessionAfterLogout, false, 'server session remained authenticated after logout')
    await setBySelector('input[autocomplete="current-password"]', password)
    await click('button', '登录')
    await waitFor(`Array.from(document.querySelectorAll('#project-select option')).filter(o=>o.value).length === 3`)
    const selectedGlobal = await evaluate(`Array.from(document.querySelectorAll('#project-select option')).find(o => o.selected)?.value === 'global'`)
    assert.equal(selectedGlobal, true, 'logout preference reset did not fall back to the global project')
  })

  await check('language switch translates the console, persists across reload and switches back', async () => {
    const firstId = await evaluate(`Array.from(document.querySelectorAll('#project-select option')).find(o=>o.textContent.includes(${q(projectOne)}))?.value`)
    assert.ok(firstId, 'first project option missing after relogin')
    await setBySelector('#project-select', firstId)
    await nav('设置')
    await click('nav[aria-label="设置分区"] button', '外观与语言')
    await waitFor(visible('#pref-appearance'))
    await click('#pref-appearance button[data-locale="en-US"]')
    await waitFor(`document.documentElement.lang === 'en-US' && document.querySelector('h1')?.textContent.includes('Settings') && !!document.querySelector('nav[aria-label="Main navigation"] a[aria-label="Home"]')`)
    assert.equal(await evaluate(`document.querySelector('#pref-appearance button[data-locale="en-US"]')?.getAttribute('aria-pressed')`), 'true')
    await screenshot('desktop-settings-english')
    // A stored choice wins over the (Chinese) system language after reload.
    await send('Page.reload', { ignoreCache: true })
    await waitFor(`document.documentElement.lang === 'en-US' && ${visible('nav[aria-label="Main navigation"]')}`)
    await click('nav[aria-label="Main navigation"] a[aria-label="Home"]')
    await waitFor(`location.hash === '#/' && document.querySelector('#home-mode-title')?.textContent.includes('Log only') && document.querySelector('#home-mode-switch')?.getAttribute('aria-label') === 'Managed mode'`)
    await screenshot('desktop-home-english')
    const cjk = await evaluate(`/[\u4e00-\u9fff]/.test(document.body.innerText)`)
    assert.equal(cjk, false, 'English home page still shows Chinese text')
    await click('nav[aria-label="Main navigation"] a[aria-label="Settings"]')
    await click('nav[aria-label="Settings sections"] button', 'Appearance')
    await waitFor(visible('#pref-appearance'))
    await click('#pref-appearance button[data-locale="zh-CN"]')
    await waitFor(`document.documentElement.lang === 'zh-CN' && document.querySelector('h1')?.textContent.includes('设置') && !!document.querySelector('nav[aria-label="主导航"] a[aria-label="首页"]')`)
  })

  await check('desktop shell, theme and density persist across reload', async () => {
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    await sleep(400)
    assert.equal(await evaluate(`${visible('aside')}`), true, 'desktop sidebar hidden')
    assert.equal(await evaluate(`${visible('[aria-label="打开导航"]')}`), false, 'mobile trigger visible on desktop')
    await nav('设置')
    await click('nav[aria-label="设置分区"] button', '外观')
    await click('button', '深色')
    await waitFor(`document.documentElement.classList.contains('dark')`)
    await screenshot('desktop-dark')
    await nav('首页')
    await waitFor(visible('#home-mode-switch'))
    await screenshot('desktop-home-dark')
    await nav('设置')
    await click('nav[aria-label="设置分区"] button', '外观')
    await click('#pref-compact')
    await waitFor(`document.querySelector('.app-shell')?.dataset.density === 'compact' && document.querySelector('#pref-compact')?.getAttribute('aria-checked') === 'true'`)
    await screenshot('desktop-dark-compact')
    await send('Page.reload', { ignoreCache: true })
    await waitFor(`${visible('nav[aria-label="设置分区"]')} && document.documentElement.classList.contains('dark')`)
    await click('nav[aria-label="设置分区"] button', '外观')
    await waitFor(`document.documentElement.classList.contains('dark') && document.querySelector('.app-shell')?.dataset.density === 'compact' && document.querySelector('#pref-compact')?.getAttribute('aria-checked') === 'true'`)
    await click('button', '浅色')
    await waitFor(`document.documentElement.classList.contains('light')`)
    await click('#pref-compact')
    await waitFor(`document.querySelector('.app-shell')?.dataset.density === 'comfortable' && document.querySelector('#pref-compact')?.getAttribute('aria-checked') === 'false'`)
    await screenshot('desktop-light')
  })

  await check('390px mobile navigation, themes and density have no overflow', async () => {
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
    await sleep(500)
    assert.equal(await evaluate(`${visible('aside')}`), false, 'desktop sidebar visible at 390px')
    assert.equal(await evaluate(`${visible('[aria-label="打开导航"]')}`), true, 'mobile navigation trigger missing')
    await screenshot('mobile-light')
    await click('nav[aria-label="设置分区"] button', '外观')
    await click('button', '深色')
    await click('#pref-compact')
    await waitFor(`document.documentElement.classList.contains('dark') && document.querySelector('.app-shell')?.dataset.density === 'compact'`)
    await screenshot('mobile-dark-compact')
    const compactWidth = await evaluate(`({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })`)
    assert.ok(compactWidth.scroll <= compactWidth.client, `mobile dark compact overflow: ${JSON.stringify(compactWidth)}`)
    await click('button', '浅色')
    await click('#pref-compact')
    await waitFor(`document.documentElement.classList.contains('light') && document.querySelector('.app-shell')?.dataset.density === 'comfortable'`)
    await click('[aria-label="打开导航"]')
    await waitFor(visible('[role="dialog"]'))
    assert.equal(await evaluate(`(() => { const options = Array.from(document.querySelectorAll('#mobile-project option')); return options.length > 0 && options[0].textContent.trim() === '全局' && options[0].value.length > 0 && options.every(option => option.value.length > 0) && options.filter(option => option.textContent.trim() === '全局').length === 1 })()`), true, 'mobile global option is missing, duplicated or preceded by a placeholder')
    const widths = await evaluate(`({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })`)
    assert.ok(widths.scroll <= widths.client, `horizontal overflow: ${JSON.stringify(widths)}`)
    await key('Escape')
    const csp = await evaluate(`window.__amosCspViolations ?? []`)
    evidence.cspViolations.push(...csp)
    assert.equal(csp.length, 0, `CSP violations: ${JSON.stringify(csp)}`)
  })

  await check('first setup without a desktop grant enrolls with the human token', async () => {
    await server.close()
    tokenIndex = 0
    server = await startServe({
      rootDir: repoRoot,
      dataDir: enrollmentDataDir,
      workspace: repoRoot,
      staticDir,
      port: 0,
      tokenFactory: () => (tokenIndex++ === 0 ? synthetic.human : synthetic.agent),
    })

    const target = await send('Target.createTarget', { url: 'about:blank' }, null)
    const attached = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true }, null)
    session = attached.sessionId
    await Promise.all([send('Page.enable'), send('Runtime.enable'), send('Network.enable'), send('Log.enable')])
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `window.__amosCspViolations = []; window.addEventListener('securitypolicyviolation', (event) => { window.__amosCspViolations.push({ directive: event.violatedDirective, blockedURI: event.blockedURI }); });`,
    })
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `Object.defineProperty(Navigator.prototype, 'languages', { get: () => ['zh-CN', 'zh'], configurable: true }); Object.defineProperty(Navigator.prototype, 'language', { get: () => 'zh-CN', configurable: true });`,
    })
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    await send('Page.navigate', { url: `${server.url}/` })
    await waitFor(`document.readyState === 'complete' && document.querySelector('h1')?.textContent.includes('设置登录密码')`)
    await waitFor(`document.querySelectorAll('input[autocomplete="new-password"]').length === 2 && ${visible('input[autocomplete="off"]')}`)
    assert.equal(await evaluate(`document.body.innerText.includes('人类令牌') && document.body.innerText.includes('human.token')`), true)
    await screenshot('human-token-password-setup')

    await setBySelector('input[autocomplete="new-password"]', password)
    await setByLabel('确认密码', password)
    await setByLabel('人类令牌', token)
    await click('button[type="submit"]')
    await waitFor(`!document.querySelector('.login-shell') && ${visible('nav[aria-label="主导航"]')} && document.body.innerText.includes('新建项目')`)
    const stored = await readFile(path.join(enrollmentDataDir, 'human-password.json'), 'utf8')
    assert.equal(stored.includes(password), false)
    assert.equal((await stat(path.join(enrollmentDataDir, 'human-password.json'))).mode & 0o777, 0o600)
  })

  await check('no runtime console errors or failed same-origin responses', async () => {
    assert.deepEqual(evidence.consoleErrors, [], `console errors: ${evidence.consoleErrors.join(' | ')}`)
    assert.deepEqual(evidence.exceptions, [], `exceptions: ${evidence.exceptions.join(' | ')}`)
    assert.deepEqual(evidence.httpErrors, [], `4xx/5xx: ${JSON.stringify(evidence.httpErrors)}`)
  })

  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
  await sleep(300)
  await screenshot('desktop')
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
  await sleep(300)
  await screenshot('mobile')
} catch (error) {
  evidence.checks.push({ name: 'harness setup', status: 'fail', error: String(error.stack || error).slice(0, 1200) })
  console.error(error)
} finally {
  if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
    const exited = new Promise((resolve) => chrome.once('exit', resolve))
    try { chrome.kill('SIGTERM'); await Promise.race([exited, sleep(2000)]) } catch {}
    if (chrome.exitCode === null && chrome.signalCode === null) { try { chrome.kill('SIGKILL'); await exited } catch {} }
  }
  try { await server?.close() } catch {}
  if (provider) await new Promise((resolve) => provider.close(() => resolve())).catch(() => {})
  // Remove synthetic credentials and verified download contents from the temp run.
  await rm(dataDir, { recursive: true, force: true }).catch(() => {})
  await rm(enrollmentDataDir, { recursive: true, force: true }).catch(() => {})
  await rm(downloadDir, { recursive: true, force: true }).catch(() => {})
  await rm(profile, { recursive: true, force: true }).catch(() => {})
  evidence.temporaryRunDirectory = runDir
  evidence.unverified = [
    ...evidence.checks.filter((item) => item.status === 'fail').map((item) => item.name),
    'server restart persistence is covered by control-plane tests, not by this browser run',
    'agents, real credentials, real user state, non-Chromium browsers and external hosts are out of scope',
  ]
  const failed = evidence.checks.some((item) => item.status === 'fail') || evidence.consoleErrors.length > 0 || evidence.exceptions.length > 0 || evidence.httpErrors.length > 0 || evidence.cspViolations.length > 0
  await writeFile(path.join(runDir, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`)
  await writeFile(path.join(runDir, 'evidence.txt'), [
    ...evidence.checks.map((item) => `${item.status.toUpperCase()} ${item.name}${item.error ? `: ${item.error}` : ''}`),
    `Console errors: ${evidence.consoleErrors.length}`,
    `Runtime exceptions: ${evidence.exceptions.length}`,
    `HTTP 4xx/5xx: ${evidence.httpErrors.length}`,
    `CSP violations: ${evidence.cspViolations.length}`,
    `Evidence: ${path.join(runDir, 'evidence.txt')}`,
    `Unverified: ${evidence.unverified.join('; ')}`,
  ].join('\n') + '\n')
  console.log(`Evidence: ${path.join(runDir, 'evidence.txt')}`)
  process.exitCode = failed ? 1 : 0
}
