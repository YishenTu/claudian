import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { setTimeout } from 'node:timers';
import { inflateSync } from 'node:zlib';
import { until } from './cdp.mjs';

/** The top-left pixel of an 8-bit RGB(A) PNG; its first row's filters all reduce to the raw bytes. */
function firstPNGPixel(png) {
  const idat = [];
  let colorType = 0;
  for (let offset = 8; offset < png.length;) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    if (type === 'IHDR') colorType = png[offset + 17];
    if (type === 'IDAT') idat.push(png.subarray(offset + 8, offset + 8 + length));
    offset += length + 12;
  }
  assert.ok(colorType === 2 || colorType === 6, `Unexpected PNG color type ${colorType}`);
  const pixels = inflateSync(Buffer.concat(idat));
  return [pixels[1], pixels[2], pixels[3]];
}

export async function checkHost(cdp, { vault, artifactDir, signal, check }) {
  const main = await until(async () => {
    for (const page of cdp.pages.values()) {
      if (page.url !== 'app://obsidian.md/index.html') continue;
      const openedVault = await cdp.evaluate(page, 'window.app?.vault?.adapter?.basePath');
      if (openedVault) { assert.equal(openedVault, vault, 'Refusing a different vault'); return page; }
    }
  }, 'temporary Obsidian vault', signal);
  const evaluate = async expression => {
    assert.equal(await cdp.evaluate(main, 'app.vault.adapter.basePath'), vault, 'Refusing a different vault');
    return cdp.evaluate(main, expression);
  };
  await evaluate(`(() => {
    const state = { events: [], ids: new WeakMap(), next: 1, original: {} };
    state.identify = value => {
      if (!state.ids.has(value)) state.ids.set(value, state.next++);
      return state.ids.get(value);
    };
    state.snapshot = () => {
      const stack = app.keymap.getWindowStack(state.ownerWindow);
      return {
        window: state.identify(state.ownerWindow),
        active: activeWindow === state.ownerWindow,
        current: state.identify(stack.scope),
        previous: stack.prevScopes.map(state.identify),
        events: state.events.slice(state.start),
      };
    };
    window.__claudianSmokeScopes = state;
    for (const method of ['pushScope','popScope']) {
      state.original[method] = app.keymap[method];
      app.keymap[method] = function(scope) {
        const owner = scope.win;
        const result = state.original[method].call(this, scope);
        const win = method === 'pushScope' ? scope.win : owner;
        state.events.push({method, id: state.identify(scope), window: win ? state.identify(win) : null});
        return result;
      };
    }
  })()`);

  const ownerRun = randomUUID();
  let ownerAction = 0;
  const scopeSnapshot = () => evaluate('__claudianSmokeScopes.snapshot()');
  async function assertOwner(node, owner, marker) {
    const snapshot = await scopeSnapshot();
    assert.equal(snapshot.window, owner, 'The registry retains the captured window');
    assert.equal(snapshot.active, true, 'The captured window is the active dispatch window');
    assert.equal(await cdp.onNode(node, `function(){
      return this.ownerDocument.defaultView[${JSON.stringify(marker.key)}] === ${JSON.stringify(marker.token)};
    }`), true, 'Native control belongs to the marked captured window');
  }
  function assertStack(actual, expected, message) {
    assert.equal(actual.active, true, 'Captured owner remains the active dispatch window');
    assert.equal(actual.window, expected.window, 'Scope window identity is retained');
    assert.equal(actual.current, expected.current, message);
    assert.deepEqual(actual.previous, expected.previous, message);
  }

  async function modal(label, open, name, { field, menu, ready } = {}) {
    return check(label, async () => {
      const marker = { key: `__claudianSmokeOwner_${ownerRun}_${++ownerAction}`, token: randomUUID() };
      try {
        const baseline = await evaluate(`(() => {
          const state = __claudianSmokeScopes;
          state.ownerWindow = activeWindow;
          state.start = state.events.length;
          const key = ${JSON.stringify(marker.key)};
          if (key in state.ownerWindow) throw new Error('Scope owner marker already exists');
          Object.defineProperty(state.ownerWindow, key, { value: ${JSON.stringify(marker.token)}, configurable: true });
          return state.snapshot();
        })()`);
        let launchMenu;
        if (menu) {
          const action = await cdp.waitFor('button', 'Actions for Smoke project');
          await assertOwner(action, baseline.window, marker);
          await cdp.click('button', 'Actions for Smoke project');
          const caption = await cdp.waitFor('menuitem', menu);
          assert.equal(caption.page, action.page, 'Launch menu stays on the source button page');
          await assertOwner(caption, baseline.window, marker);
          const acquired = await until(async () => {
            const snapshot = await scopeSnapshot();
            return snapshot.events.length ? snapshot : undefined;
          }, 'launch menu Scope acquisition', signal);
          assert.equal(acquired.events.length, 1, 'Launch menu acquires one Scope');
          const event = acquired.events[0];
          assert.equal(event.method, 'pushScope');
          assert.equal(event.window, baseline.window);
          launchMenu = { id: event.id, page: caption.page };
          assert.notEqual(event.id, baseline.current);
          assert.ok(!baseline.previous.includes(event.id));
          assertStack(acquired, { ...baseline, current: event.id, previous: [...baseline.previous, baseline.current] }, 'Launch menu preserves the underlying stack');
        }
        await open();
        const dialog = await cdp.waitFor('dialog', name);
        await assertOwner(dialog, baseline.window, marker);
        const menuId = launchMenu?.id;
        if (launchMenu) assert.equal(dialog.page, launchMenu.page, 'Project modal stays on the launch menu page');
        assert.equal(await cdp.onNode(dialog, 'function(){return this.getAttribute("aria-modal");}'), 'true');
        writeFileSync(path.join(artifactDir, `${label}.ax.json`), JSON.stringify(await cdp.tree(dialog.page), null, 2));
        if (field) {
          await cdp.onNode(await cdp.waitFor('textbox', field), `function(){
            const win=this.ownerDocument.defaultView;
            win.__claudianSmokeFieldEvents=[];this.focus();
            this.addEventListener('keydown',event=>win.__claudianSmokeFieldEvents.push({key:event.key,prevented:event.defaultPrevented,connected:this.isConnected,targetSame:event.target===this}));
          }`);
        }
        if (ready) await ready();
        if (launchMenu) await until(async () => {
          const snapshot = await scopeSnapshot();
          return snapshot.events.some(event => event.method === 'popScope' && event.id === menuId)
            && !await cdp.locate('menuitem', menu, false);
        }, 'launch menu closes and releases its Scope', signal);
        const beforeEscape = await scopeSnapshot();
        const modalEvents = beforeEscape.events.filter(event => event.id !== menuId);
        assert.equal(modalEvents.length, 1, 'One modal Scope acquisition before Escape');
        const modalEvent = modalEvents[0];
        assert.equal(modalEvent.method, 'pushScope');
        const modalId = modalEvent.id;
        assert.notEqual(modalId, baseline.current);
        assert.ok(!baseline.previous.includes(modalId));
        const expectedEvents = launchMenu
          ? [{ method: 'pushScope', id: menuId, window: baseline.window }, { method: 'popScope', id: menuId, window: baseline.window }]
          : [];
        const menuEvents = beforeEscape.events.filter(event => event.id === menuId);
        assert.deepEqual(menuEvents, expectedEvents, 'The same owned launch menu Scope is acquired and released once');
        assert.equal(beforeEscape.events[0].method, 'pushScope');
        if (launchMenu) assert.equal(beforeEscape.events[0].id, menuId, 'Menu acquisition precedes modal acquisition');
        assert.equal(modalEvent.window, baseline.window, 'Modal Scope belongs to the captured window');
        assertStack(beforeEscape, { ...baseline, current: modalId, previous: [...baseline.previous, baseline.current] }, 'Only the modal remains above the exact baseline');
        await assertOwner(dialog, baseline.window, marker);
        writeFileSync(path.join(artifactDir, `${label}.scopes-before.json`), JSON.stringify({ baseline, beforeEscape }, null, 2));
        await cdp.escape(dialog.page);
        await until(async () => !await cdp.locate('dialog', name, false), `${name} closes on Escape`, signal);
        const restored = await scopeSnapshot();
        const events = restored.events;
        assert.deepEqual(events.slice(0, -1), beforeEscape.events, 'No unknown Scope transitions during Escape');
        assert.deepEqual(events.at(-1), { method: 'popScope', id: modalId, window: baseline.window }, 'Escape releases the same owned modal Scope exactly once');
        assertStack(restored, baseline, 'Escape restores the exact current and ordered previous Scope identities');
        const fieldEvents = field ? await cdp.evaluate(dialog.page, 'window.__claudianSmokeFieldEvents') : undefined;
        if (field) assert.deepEqual(fieldEvents, [{ key: 'Escape', prevented: true, connected: false, targetSame: true }], 'Host capture must close once before the original event reaches the detached field');
        return { name, baseline, beforeEscape, restored, events, ...(fieldEvents ? { fieldEvents } : {}) };
      } finally {
        await evaluate(`(() => {
          const owner = __claudianSmokeScopes.ownerWindow;
          const key = ${JSON.stringify(marker.key)};
          if (Object.hasOwn(owner, key) && owner[key] === ${JSON.stringify(marker.token)}) delete owner[key];
        })()`);
      }
    });
  }

  await check('plugin-load', async () => {
    // Bootstrap already seeded restricted-mode trust before enabling either plugin.
    assert.equal(await evaluate('app.plugins.isEnabled()'), true);
    await until(() => evaluate('!!app.plugins.plugins.realclaudian && !!window.__claudianSmokeProbe'), 'plugins enabled', signal);
    return evaluate('({hostVersion:__claudianSmokeProbe.hostVersion,pluginVersion:app.plugins.plugins.realclaudian.manifest.version})');
  });
  await check('claudian-view', async () => {
    await evaluate(`app.commands.executeCommandById('realclaudian:open-view')`);
    await cdp.waitFor('textbox', 'Message');
    assert.equal(await evaluate('app.workspace.getLeavesOfType("claudian-view").length'), 1);
  });
  await modal('project-modal', async () => {
    await cdp.click('button', 'Chat history');
    await cdp.click('button', 'New project');
  }, 'New project');

  async function ensureHistoryOpen() {
    if (!await cdp.locate('button', 'New project', false)) {
      await cdp.click('button', 'Chat history');
    }
    await cdp.waitFor('button', 'New project');
  }

  await check('project-fixture', async () => {
    await cdp.click('button', 'New project');
    await cdp.onNode(await cdp.waitFor('textbox', 'Name'), `function(){this.value='Smoke project';this.dispatchEvent(new this.ownerDocument.defaultView.Event('input',{bubbles:true}));this.dispatchEvent(new this.ownerDocument.defaultView.Event('change',{bubbles:true}));}`);
    await cdp.click('button', 'Save');
    await until(async () => !await cdp.locate('dialog', 'New project', false), 'New project closes after Save', signal);
    await ensureHistoryOpen();
    await cdp.waitFor('button', 'Actions for Smoke project');
  });
  await modal('project-memory', () => cdp.click('menuitem', 'Open project memory'), 'Project memory: Smoke project', { menu: 'Open project memory', ready: () => cdp.waitFor('button', 'Edit') });
  await ensureHistoryOpen();
  await modal('confirm-delete-project', () => cdp.click('menuitem', 'Delete project'), 'Confirm', { menu: 'Delete project' });

  await check('settings-accessibility', async () => {
    await evaluate(`app.setting.open();app.setting.openTabById('realclaudian');true`);
    const toggle = await cdp.waitFor('switch', 'Enable zen mode');
    const nodes = await cdp.tree(toggle.page);
    const switches = nodes.filter(node => !node.ignored && node.role?.value === 'switch');
    assert.ok(switches.length > 0);
    for (const node of switches) {
      assert.ok(node.name?.value, 'Every visible switch is named');
      assert.ok(node.properties?.some(property => property.name === 'checked'), 'Switch exposes checked state');
    }
    assert.ok(nodes.some(node => node.role?.value === 'heading' && node.name?.value === 'Display'));
    return { switches: switches.map(node => node.name.value) };
  });
  for (const field of ['Name', 'Description']) {
    await modal(`env-snippet-${field.toLowerCase()}`, () => cdp.click('button', 'Save current environment as a snippet'), 'Save snippet', { field });
  }
  await cdp.click('button', 'Skills');
  await cdp.click('button', 'Other providers');
  await modal('skill-create', () => cdp.click('button', 'Add'), 'Add Shared Skill');
  await modal('skill-edit', () => cdp.click('button', 'Edit'), 'Edit Shared Skill');
  await modal('skill-delete', () => cdp.click('button', 'Delete'), 'Delete Shared Skill');
  await modal('skill-sync', () => cdp.click('button', 'Sync'), 'Replace .claude/skills with a link?');
  await evaluate('app.setting.close();true');
  await cdp.waitFor('textbox', 'Message');

  await modal('image-preview', async () => {
    await cdp.onNode(await cdp.waitFor('textbox', 'Message'), `async function(){
      this.focus();const win=this.ownerDocument.defaultView;const canvas=this.ownerDocument.createElement('canvas');
      canvas.width=8;canvas.height=8;const context=canvas.getContext('2d');context.fillStyle='#3466bb';context.fillRect(0,0,8,8);
      const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
      const data=new win.DataTransfer();data.items.add(new win.File([blob],'smoke.png',{type:'image/png'}));
      this.dispatchEvent(new win.ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
    }`);
    await cdp.click('button', /^Image attachment: smoke\.png · /);
  }, 'Image preview: smoke.png');

  // These use the exported production modules in the actual host. They do not test provider execution.
  await modal('fork-module', () => evaluate('__claudianSmokeProbe.fork();true'), 'Fork conversation');
  assert.equal(await evaluate('__claudianSmokeProbe.pending.then(()=>__claudianSmokeProbe.result)'), null);
  for (const method of ['select', 'confirm', 'input', 'editor']) {
    await modal(`pi-${method}-module`, () => evaluate(`__claudianSmokeProbe.pi(${JSON.stringify(method)});true`), `Pi smoke ${method}`);
    assert.deepEqual(await evaluate('__claudianSmokeProbe.pending.then(()=>__claudianSmokeProbe.result)'), { cancelled: true });
  }
  await check('math-copy', async () => {
    const result = await evaluate('__claudianSmokeProbe.mathCopy()');
    assert.deepEqual(result, {
      typeset: 3,
      transcript: 'Question?\n\nFirst $a$.\n\nArea $x^2 < \\alpha$ here.\n\nconst a = 1;\n\n$$a % first term\n+ b$$\n\nAfter',
      partial: 'Area $x^2 < \\alpha$',
      plain: '',
    }, 'Copied formulas yield their TeX without unselectable chrome; selections without one keep native copy');
    return result;
  });
  await check('host-component-lifecycle', async () => {
    const results = await evaluate('__claudianSmokeProbe.lifecycle()');
    for (const [contract, passed] of Object.entries(results)) assert.equal(passed, true, contract);
    return results;
  });
  await check('embedded-image-render', async () => {
    const result = await evaluate('__claudianSmokeProbe.embeddedImageRender()');
    assert.deepEqual(result, { loaded: true, settled: true }, 'A hidden vault image embed must not stall the Markdown render');
    return result;
  });
  await check('streaming-markdown-parity', async () => {
    const result = await evaluate('__claudianSmokeProbe.streamingParity()');
    const mismatches = Object.entries(result).filter(([, outcome]) => outcome !== 'equal');
    assert.deepEqual(mismatches, [], 'A finished streamed reply must match its whole render');
    return result;
  });
  await check('widget-transcript', async () => {
    try {
      const { initial, resized, x, y } = await evaluate('__claudianSmokeProbe.widgetTranscript()');
      const position = () => evaluate('__claudianWidgetTranscript.position()');
      const start = await until(async () => {
        const current = await position();
        return current.top > 0 && Math.abs(current.top - current.bottom) <= 1 && current;
      }, 'widget transcript lands', signal);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, main.sessionId);
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: -100 }, main.sessionId);
      const scrolled = await until(async () => {
        const current = await position();
        return current.top < start.top - 90 && current;
      }, 'wheel over widget moves transcript', signal);
      const grown = await evaluate('__claudianWidgetTranscript.grow()');
      assert.ok(grown.bottom > scrolled.bottom, 'The reply grew');
      assert.equal(grown.top, scrolled.top, 'Scrolling up over a widget pauses follow');
      assert.ok(initial.expected > resized.expected, 'The chat scale changed');
      for (const { actual, expected } of [initial, resized]) {
        assert.ok(Math.abs(actual - expected) <= 1, `10em in the widget and reply agree (${actual} vs ${expected})`);
      }
      const prompt = await evaluate('__claudianWidgetTranscript.nextPrompt()');
      const { short, long, inset, expected, returned, later } = prompt;
      assert.ok(short.top > grown.top && Math.abs(short.top - short.bottom) <= 1, 'Sending again follows a short reply');
      assert.ok(long.bottom > long.top && Math.abs(inset - expected) <= 1, 'A long reply stops at the first prompt inset');
      assert.ok(Math.abs(returned.top - returned.bottom) <= 1, 'Bottom navigation reaches the end');
      assert.ok(later.bottom > returned.bottom && later.top === returned.top, 'Bottom navigation does not resume following');
      assert.ok(prompt.highlighted > prompt.dimmed, 'New output below the reader brightens the bottom button until caught up');
      assert.ok(Math.abs(prompt.tailInset - expected) <= 1, 'The last three lines of a tall prompt stay visible');
      assert.ok(prompt.replyInset > expected && prompt.replyInset < 210, 'The answer begins in the upper half of the pane');
      assert.ok(Math.abs(prompt.afterExpansion - prompt.replyInset) <= 1, 'Expansion above the reader keeps their place');
      return { initial, resized, start, scrolled, grown, prompt };
    } finally { await evaluate('window.__claudianWidgetTranscript?.cleanup()'); }
  });
  await check('widget-sandbox', async () => {
    const hits = [];
    const server = createServer((request, response) => { hits.push(request.url); response.end('ok'); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${server.address().port}/hit?c=`;
      const result = await evaluate(`__claudianSmokeProbe.widgetSandbox(${JSON.stringify(base)})`);
      assert.equal(result.frames, 1, 'The widget renders as one outer frame');
      assert.match(result.notice ?? '', /widget-ran:1,0,/, 'Inline scripts run in order and external scripts are removed');
      assert.match(result.notice ?? '', /,undefined,undefined,SecurityError/, 'Widget scripts run without Node or host access');
      assert.match(result.notice ?? '', /SecurityError,undefined,undefined$/, 'The widget has no WebRTC peer connection constructors');
      assert.deepEqual(hits, [], 'No widget request or navigation reaches the network');
      const [height, settled] = result.heights;
      assert.ok(height > 0 && height !== 150, `The frame takes its content's reported height, not the default (${height})`);
      assert.equal(settled, height, 'The reported height settles');
      return result;
    } finally { server.close(); }
  });
  await check('widget-transparent-backdrop', async () => {
    const results = {};
    // The last case mounts under the light theme and switches to dark, which reloads the widget in the new scheme.
    for (const [label, scheme, mountScheme] of [['dark', 'dark', 'dark'], ['light', 'light', 'light'], ['switched', 'dark', 'light']]) {
      const point = await evaluate(`__claudianSmokeProbe.widgetBackdrop(${JSON.stringify(scheme)}, ${JSON.stringify(mountScheme)})`);
      try {
        assert.equal(point.height, 60, 'The widget reported its height');
        await new Promise(resolve => setTimeout(resolve, 300));
        const pixel = async y => {
          const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', clip: { x: point.x, y, width: 1, height: 1, scale: 1 } }, main.sessionId);
          return firstPNGPixel(Buffer.from(data, 'base64'));
        };
        // Screenshots are color-managed, so compare with the backdrop as captured rather than its CSS value.
        results[label] = { frame: await pixel(point.y), backdrop: await pixel(point.referenceY) };
      } finally { await evaluate('__claudianSmokeBackdropCleanup()'); }
      const { frame, backdrop } = results[label];
      assert.equal(point.textColors.widget, point.textColors.host, `The ${label} widget text uses the host's text color`);
      assert.ok(frame.every((channel, index) => Math.abs(channel - backdrop[index]) <= 8),
        `The ${label} widget frame shows the chat background through (${frame} vs ${backdrop})`);
    }
    return results;
  });
  await check('widget-overflow', async () => {
    const notice = await evaluate('__claudianSmokeProbe.widgetOverflow()');
    assert.match(notice ?? '', /overflow:none,none:100,80$/, `Tall widgets and wide regions scroll without visible bars (${notice})`);
    return notice;
  });
  await check('widget-late-content', async () => {
    const heights = await evaluate('__claudianSmokeProbe.widgetLateContent()');
    assert.equal(heights.at(-1), 80, `A widget that starts empty still reaches its content height (${heights})`);
    return heights;
  });
  await check('widget-streaming', async () => {
    const result = await evaluate('__claudianSmokeProbe.widgetStreaming()');
    // The empty preview starts at zero, grows with the markup, then the script adds 20 px.
    assert.deepEqual(result.heights, [0, 60, 100, 120], 'A streaming widget shows its markup so far, then runs its script once');
    assert.equal(result.visible, true, 'The initial indicator fits beside the source toggle');
    assert.equal(result.ranEarly, false, 'A preview reports no error, even from an inline handler calling what the script has yet to define');
    assert.equal(result.sameFrame, true, 'A streaming widget keeps its frame through the end of the reply');
    assert.match(result.notice ?? '', /ran:1$/, 'The finished widget runs its script once');
    return result;
  });
  await check('widget-long-chat', async () => {
    const count = 14;
    const result = await evaluate(`__claudianSmokeProbe.widgetLongChat(${count})`);
    const loadedCount = list => list.filter(Boolean).length;
    assert.ok(loadedCount(result.atTop) <= 3 && result.atTop[0], `Only widgets near the viewport load (${result.atTop})`);
    assert.ok(loadedCount(result.atBottom) <= 8 && result.atBottom.at(-1), `Widgets scrolled past unload beyond the cap of 8 (${result.atBottom})`);
    assert.equal(result.atBottom[0], false, 'The first widget unloaded');
    assert.equal(result.firstRestored, true, `Scrolling back loads and runs it again (${result.firstMessages} messages)`);
    return result;
  });
  await check('widget-popout-migration', async () => {
    const result = await evaluate('__claudianSmokeProbe.widgetMigration()');
    assert.deepEqual(result, { before: true, after: true, inPopout: true }, 'A widget moved into a pop-out window reloads and is answered there');
    return result;
  });
  await check('widget-shortcuts', async () => {
    const report = await evaluate('__claudianSmokeProbe.widgetShortcuts()');
    assert.match(report.result ?? '', /revealed[|]320[|]C 32 ms, D 19 ms[|]true[|]cost$/, JSON.stringify(report));
    assert.ok(report.preview > 260 && report.preview < 400, 'The preview reserves one plot and hides the second');
    assert.match(report.malformed ?? '', /data-values/, 'Malformed values produce a visible error');
    return report;
  });
  await check('widget-chart', async () => {
    const notice = await evaluate('__claudianSmokeProbe.widgetChart()');
    const [raw, summary] = (notice ?? '').split('|');
    assert.match(raw, /chart:rgb\(10, 20, 30\):255,0,0,255$/, `Raw Chart.js still draws alongside the helper on an opaque surface (${notice})`);
    assert.deepEqual(JSON.parse(summary), {
      compact: true, precise: true, name: 'Revenue',
      bars: 'A 3%, B 5%', baseline: 0, widths: [400, 400],
    }, 'Charts fit the frame, bars start at zero and compact ticks keep close values distinct after updates');
    return notice;
  });
  await check('view-close-reopen', async () => {
    await evaluate(`window.__claudianSmokeOldView=app.workspace.getLeavesOfType('claudian-view')[0].view;app.workspace.getLeavesOfType('claudian-view')[0].detach();`);
    await until(async () => !await cdp.locate('textbox', 'Message', false), 'view closes', signal);
    assert.equal(await evaluate('app.workspace.getLeavesOfType("claudian-view").length'), 0);
    await evaluate(`app.commands.executeCommandById('realclaudian:open-view')`);
    await cdp.waitFor('textbox', 'Message');
    assert.equal(await evaluate('app.workspace.getLeavesOfType("claudian-view").length'), 1);
    assert.equal(await evaluate('app.workspace.getLeavesOfType("claudian-view")[0].view !== __claudianSmokeOldView'), true);
  });
  await check('inline-editor', async () => {
    await evaluate(`(async()=>{const leaf=app.workspace.getLeaf('tab');await leaf.openFile(app.vault.getAbstractFileByPath('Smoke.md'));app.workspace.setActiveLeaf(leaf,{focus:true});app.commands.executeCommandById('realclaudian:inline-edit');})()`);
    const input = await cdp.waitFor('textbox', 'Insert instructions');
    await cdp.escape(input.page);
    await until(async () => !await cdp.locate('textbox', 'Insert instructions', false), 'inline editor closes', signal);
  });
  await check('plugin-unload', async () => {
    await evaluate(`(async()=>{await app.plugins.disablePlugin('claudian-smoke-probe');await app.plugins.disablePlugin('realclaudian');for(const [method,original] of Object.entries(__claudianSmokeScopes.original))app.keymap[method]=original;})()`);
    assert.equal(await evaluate('!!app.plugins.plugins.realclaudian'), false);
  });
  await check('renderer-errors', () => {
    writeFileSync(path.join(artifactDir, 'renderer-errors.json'), JSON.stringify(cdp.errors, null, 2));
    assert.deepEqual(cdp.errors, [], 'Renderer console errors, exceptions and failed attachments must be empty');
  });
}
