/* global window, AbortController, setTimeout */
// Installed only in the temporary smoke vault, never bundled with Claudian.
import { apiVersion, Component, ItemView, Plugin } from 'obsidian';
import { NavigationSidebar } from '../../src/features/chat/navigation/NavigationSidebar';
import { MarkdownContentRenderer } from '../../src/features/chat/rendering/markdown/MarkdownContentRenderer';
import { registerMathCopyHandler } from '../../src/features/chat/rendering/markdown/renderedMath';
import { TranscriptFollow } from '../../src/features/chat/rendering/TranscriptFollow';
import { chooseForkTarget } from '../../src/features/chat/tabs/forking/ForkTargetModal';
import { ChatFontScale } from '../../src/features/chat/view/ChatFontScale';
import { ObsidianPiExtensionUIRenderer } from '../../src/providers/pi/ui/ObsidianPiExtensionUIRenderer';

const renderSettings = () => ({ mediaFolder: '', pluginRenderedFenceLanguages: [], enableWidgets: true });

export default class SmokeProbe extends Plugin {
  onload() {
    this.aborters = [];
    const renderer = new ObsidianPiExtensionUIRenderer(this.app);
    window.__claudianSmokeProbe = {
      hostVersion: apiVersion,
      result: undefined,
      fork: () => {
        window.__claudianSmokeProbe.pending = chooseForkTarget(this.app).then(result => { window.__claudianSmokeProbe.result = result; });
      },
      pi: method => {
        const controller = new AbortController(); this.aborters.push(controller);
        window.__claudianSmokeProbe.pending = renderer[method]({
          id: `smoke-${method}`, title: `Pi smoke ${method}`, options: ['First', 'Second'], defaultValue: 'Smoke text', prefill: 'Smoke editor',
        }, controller.signal).then(result => { window.__claudianSmokeProbe.result = result; });
      },
      // A chat reply's vault image embed rendered where it cannot be seen (a hidden tab or scrolled
      // transcript) must still settle: the host waits for each image's load or error event.
      embeddedImageRender: async () => {
        const name = 'smoke-embed.png';
        if (!this.app.vault.getAbstractFileByPath(name)) {
          const bytes = Uint8Array.from(window.atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'), c => c.charCodeAt(0));
          await this.app.vault.createBinary(name, bytes.buffer);
        }
        const root = window.document.body.createDiv({ attr: { style: 'display: none' } });
        const component = new Component(); component.load();
        const markdown = new MarkdownContentRenderer(this.app, component, root, renderSettings);
        const el = root.createDiv();
        try {
          const settled = await Promise.race([
            markdown.render(el, `![[${name}]]`).then(() => true),
            new Promise(resolve => setTimeout(() => resolve(false), 5000)),
          ]);
          // The 1×1 fixture's natural width proves the image loaded rather than settling on error.
          return { loaded: el.querySelector('img')?.naturalWidth === 1, settled };
        } finally { markdown.dispose(); component.unload(); root.remove(); }
      },
      // The iframe's 10em content measures its actual font against the surrounding reply. CDP wheels
      // over that same frame before the reply grows, so the browser handles cross-frame scrolling.
      widgetTranscript: async () => {
        const body = window.document.body;
        const root = body.createDiv({ cls: 'claudian-container', attr: { style: 'position: fixed; left: 0; top: 0; width: 450px; height: 420px; z-index: 1000' } });
        const messages = root.createDiv({ cls: 'claudian-messages' });
        const component = new Component(); component.load();
        const markdown = new MarkdownContentRenderer(this.app, component, messages, renderSettings);
        const follow = new TranscriptFollow(messages, () => true);
        const sidebar = new NavigationSidebar(root, messages);
        sidebar.setOnNavigateAway(() => follow.pause());
        const original = body.style.getPropertyValue('--claudian-font-scale');
        let percent = 120;
        const scale = new ChatFontScale({ workspace: this.app.workspace, getPercent: () => percent });
        scale.start();
        const reply = messages.createDiv({ cls: 'claudian-message claudian-message-assistant' });
        const content = reply.createDiv({ cls: 'claudian-message-content' });
        content.createDiv({ attr: { style: 'height: 1200px' } });
        const target = content.createDiv({ cls: 'claudian-text-block' });
        const tail = content.createDiv({ attr: { style: 'height: 60px' } });
        const position = () => ({ top: messages.scrollTop, bottom: messages.scrollHeight - messages.clientHeight });
        const grow = (row, height) => new Promise(resolve => {
          const observer = new window.ResizeObserver(() => {
            observer.disconnect();
            window.requestAnimationFrame(() => resolve(position()));
          });
          observer.observe(row);
          row.style.height = height;
        });
        window.__claudianWidgetTranscript = {
          position,
          grow: () => grow(tail, '100px'),
          nextPrompt: async () => {
            const prompt = messages.createDiv({ cls: 'claudian-message claudian-message-user', text: 'Next question' });
            follow.reveal({ start: prompt, end: prompt });
            const answer = messages.createDiv({ cls: 'claudian-message claudian-message-assistant' });
            const short = await grow(answer, '80px');
            const long = await grow(answer, '900px');
            const inset = prompt.getBoundingClientRect().top - messages.getBoundingClientRect().top;
            const expected = parseFloat(window.getComputedStyle(messages).paddingTop);
            const button = root.querySelector('.claudian-nav-btn-bottom');
            const opacity = async () => {
              await new Promise(resolve => window.requestAnimationFrame(resolve));
              await Promise.allSettled(button.getAnimations().map(animation => animation.finished));
              return Number(window.getComputedStyle(button).opacity);
            };
            const highlighted = await opacity();
            const settled = new Promise(resolve => messages.addEventListener('scrollend', resolve, { once: true }));
            button.click();
            await settled;
            const returned = position();
            const dimmed = await opacity();
            const later = await grow(answer, '1100px');

            const tall = messages.createDiv({ cls: 'claudian-message claudian-message-user' });
            const bubble = tall.createDiv({ cls: 'claudian-message-content' });
            const lines = Array.from({ length: 30 }, (_, i) => bubble.createDiv({ text: 'Line ' + i }));
            follow.reveal({ start: tall, end: tall });
            const response = messages.createDiv({ cls: 'claudian-message claudian-message-assistant' });
            await grow(response, '850px');
            const offset = node => node.getBoundingClientRect().top - messages.getBoundingClientRect().top;
            const tailInset = offset(lines.at(-3));
            const replyInset = offset(response);
            await grow(answer, '1300px');
            const afterExpansion = offset(response);
            return { short, long, inset, expected, returned, later, highlighted, dimmed, tailInset, replyInset, afterExpansion };
          },
          cleanup: () => {
            sidebar.destroy(); follow.dispose(); markdown.dispose(); component.unload(); root.remove();
            scale.dispose();
            body.style.setProperty('--claudian-font-scale', original);
            delete window.__claudianWidgetTranscript;
          },
        };
        await markdown.render(target, '```claudian-widget\n<div style="height: 10em">Chart</div>\n```', { widgets: true });
        follow.land();
        const measure = async () => {
          const expected = 10 * parseFloat(window.getComputedStyle(content).fontSize);
          const height = () => target.querySelector('iframe').getBoundingClientRect().height;
          for (let waited = 0; waited < 5000 && Math.abs(height() - expected) > 1; waited += 50) await new Promise(resolve => setTimeout(resolve, 50));
          return { actual: height(), expected };
        };
        const initial = await measure();
        percent = 110;
        scale.reconcile();
        const resized = await measure();
        const frame = target.querySelector('iframe');
        const rect = frame.getBoundingClientRect();
        const x = rect.x + rect.width / 2;
        const y = rect.y + rect.height / 2;
        if (window.document.elementFromPoint(x, y) !== frame) throw new Error('Wheel target is outside the widget');
        return { initial, resized, x, y };
      },
      // A hostile widget rendered through the real renderer: every request and its own navigation must stay
      // inside the sandbox, while its scripts still run without Node or host access.
      widgetSandbox: async base => {
        // In the viewport: Chromium pauses rendering, and so height reports, in off-screen cross-origin frames.
        const root = window.document.body.createDiv({ cls: 'claudian-container', attr: { style: 'position: fixed; left: 0; top: 0; width: 600px; z-index: 1000' } });
        const component = new Component(); component.load();
        const markdown = new MarkdownContentRenderer(this.app, component, root, renderSettings);
        const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
        const body = [
          `<img src="${base}img"><div style="background: url(${base}css-background)">x</div>`,
          `<script src="${base}script"></script>`,
          '<script>window.inlineRuns = (window.inlineRuns ?? 0) + 1;</script>',
          '<script>',
          'const runs = window.inlineRuns;',
          `fetch('${base}fetch').catch(() => {}); new Image().src = '${base}image-script'; navigator.sendBeacon('${base}beacon', 'x');`,
          `try { new WebSocket('${base.replace('http', 'ws')}websocket'); } catch { /* Blocked. */ }`,
          `try { const xhr = new XMLHttpRequest(); xhr.open('GET', '${base}xhr'); xhr.send(); } catch { /* Blocked. */ }`,
          // The marker comes from the navigation's own callback, so it shows the navigation was attempted.
          'setTimeout(() => {',
          `  location.href = '${base}navigation';`,
          "  const access = (() => { try { return typeof parent.document; } catch (error) { return error.name; } })();",
          "  const external = document.querySelectorAll('script[src]').length;",
          "  throw new Error(`widget-ran:${runs},${external},${typeof require},${typeof process},${access},${typeof RTCPeerConnection},${typeof webkitRTCPeerConnection}`);",
          '}, 100);',
          '</script>',
        ].join('\n');
        const el = root.createDiv();
        try {
          await markdown.render(el, `\`\`\`claudian-widget title="Smoke widget"\n${body}\n\`\`\``, { widgets: true });
          const notice = () => el.querySelector('.claudian-widget-error');
          for (let waited = 0; waited < 10000 && (notice()?.hidden ?? true); waited += 50) await wait(50);
          // Leave the delayed navigation and any request time to arrive.
          await wait(1500);
          const frameHeight = () => el.querySelector('iframe')?.getBoundingClientRect().height ?? null;
          const height = frameHeight();
          await wait(500);
          return {
            frames: el.querySelectorAll('iframe').length,
            notice: notice()?.hidden === false ? notice().textContent : null,
            heights: [height, frameHeight()],
          };
        } finally { markdown.dispose(); component.unload(); root.remove(); }
      },
      // Mounts an empty widget over a magenta backdrop under the given theme; the frame must not paint over it.
      // With `mountScheme`, the widget mounts under that scheme and Obsidian then switches to `scheme`.
      widgetBackdrop: async (scheme, mountScheme = scheme) => {
        const body = window.document.body;
        const themes = ['theme-dark', 'theme-light'].filter(name => body.hasClass(name));
        body.removeClass('theme-dark', 'theme-light');
        body.addClass(`theme-${mountScheme}`);
        const root = body.createDiv({ cls: 'claudian-container claudian-smoke-widget-backdrop', attr: { style: 'position: fixed; left: 0; top: 0; width: 300px; z-index: 1000; background: rgb(255, 0, 255)' } });
        const component = new Component(); component.load();
        const markdown = new MarkdownContentRenderer(this.app, component, root, renderSettings);
        // The widget reports its resolved text color through the error notice, the one channel it has to the host.
        const widget = '<div style="height: 60px"></div>\n<script>throw new Error(`color:${getComputedStyle(document.body).color}`)</script>';
        await markdown.render(root.createDiv(), `\`\`\`claudian-widget title="Backdrop"\n${widget}\n\`\`\``, { widgets: true });
        const frame = root.querySelector('iframe');
        for (let waited = 0; waited < 5000 && frame.getBoundingClientRect().height !== 60; waited += 50) {
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        const notice = root.querySelector('.claudian-widget-error');
        for (let waited = 0; waited < 5000 && notice.hidden; waited += 50) await new Promise(resolve => setTimeout(resolve, 50));
        if (mountScheme !== scheme) {
          const before = notice.textContent;
          body.removeClass('theme-dark', 'theme-light');
          body.addClass(`theme-${scheme}`);
          this.app.workspace.trigger('css-change');
          for (let waited = 0; waited < 5000 && (notice.hidden || notice.textContent === before); waited += 50) {
            await new Promise(resolve => setTimeout(resolve, 50));
          }
        }
        // A theme switch replaces the frame element.
        const rect = root.querySelector('iframe').getBoundingClientRect();
        const hostText = root.createSpan({ attr: { style: 'color: var(--text-normal)' } });
        const textColors = { widget: notice.textContent.match(/color:(.*)$/)?.[1] ?? null, host: window.getComputedStyle(hostText).color };
        window.__claudianSmokeBackdropCleanup = () => {
          markdown.dispose(); component.unload(); root.remove();
          body.removeClass('theme-dark', 'theme-light');
          body.addClass(...themes);
        };
        // The reference point is the backdrop itself, in the widget's top padding above the frame.
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, referenceY: rect.y - 10, height: rect.height, textColors };
      },
      // Many widgets in a scrolled transcript: only those near the viewport load, those scrolled past beyond the cap
      // unload, and an unloaded one loads again when scrolled back to.
      widgetLongChat: async count => {
        const root = window.document.body.createDiv({ cls: 'claudian-container', attr: { style: 'position: fixed; left: 0; top: 0; width: 300px; height: 300px; overflow: auto; z-index: 1000' } });
        const component = new Component(); component.load();
        const markdown = new MarkdownContentRenderer(this.app, component, root, renderSettings);
        // Each widget changes its height every 50 ms, so a running one that is shown keeps posting to the host.
        const widget = '<div id="h" style="height: 200px"></div>\n<script>let i = 0; setInterval(() => { document.getElementById("h").style.height = `${200 + (i++ % 2)}px`; }, 50)</script>';
        const until = async condition => {
          for (let waited = 0; waited < 5000 && !condition(); waited += 50) await new Promise(resolve => setTimeout(resolve, 50));
          return condition();
        };
        const frames = () => Array.from(root.querySelectorAll('iframe'));
        const loaded = () => frames().map(frame => frame.hasAttribute('srcdoc'));
        let messages = 0;
        // Height reports only: a runtime that booted but never ran the widget's script sends just one.
        const onMessage = event => { if (event.source === frames()[0].contentWindow && event.data?.type === 'height') messages++; };
        window.addEventListener('message', onMessage);
        try {
          for (let index = 0; index < count; index++) {
            await markdown.render(root.createDiv(), `\`\`\`claudian-widget title="W${index}"\n${widget}\n\`\`\``, { widgets: true });
          }
          await until(() => loaded()[0]);
          const atTop = loaded();
          for (let top = 0; top <= root.scrollHeight; top += 150) {
            root.scrollTop = top;
            await new Promise(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve)));
          }
          await until(() => loaded().at(-1) && !loaded()[0]);
          const atBottom = loaded();
          root.scrollTop = 0;
          messages = 0;
          const firstRestored = await until(() => loaded()[0] && messages > 3);
          return { atTop, atBottom, firstRestored, firstMessages: messages };
        } finally { window.removeEventListener('message', onMessage); markdown.dispose(); component.unload(); root.remove(); }
      },
      // A transcript moved into a pop-out window, as Obsidian moves chat nodes: its widgets reload there and are answered.
      widgetMigration: async () => {
        const leaf = this.app.workspace.openPopoutLeaf();
        const popout = leaf.view.containerEl.win;
        for (let waited = 0; waited < 5000 && popout.document.readyState !== 'complete'; waited += 50) await new Promise(resolve => setTimeout(resolve, 50));
        const root = window.document.body.createDiv({ cls: 'claudian-container', attr: { style: 'position: fixed; left: 0; top: 0; width: 300px; z-index: 1000' } });
        const component = new Component(); component.load();
        const markdown = new MarkdownContentRenderer(this.app, component, root, renderSettings);
        const widget = '<div style="height: 60px"></div>\n<script>throw new Error(`window:${parent === top ? "?" : "ok"}`)</script>';
        const reported = async notice => {
          for (let waited = 0; waited < 5000 && notice.hidden; waited += 50) await new Promise(resolve => setTimeout(resolve, 50));
          return !notice.hidden;
        };
        try {
          await markdown.render(root.createDiv(), `\`\`\`claudian-widget title="Moved"\n${widget}\n\`\`\``, { widgets: true });
          const notice = root.querySelector('.claudian-widget-error');
          const before = await reported(notice);
          notice.hidden = true;
          root.setAttribute('style', 'position: fixed; left: 0; top: 0; width: 300px; z-index: 1000');
          popout.document.body.append(root);
          const after = await reported(notice);
          return { before, after, inPopout: root.ownerDocument === popout.document };
        } finally { markdown.dispose(); component.unload(); root.remove(); leaf.detach(); }
      },
      // Check both the capped document and a wide region inside it in the real sandbox.
      widgetOverflow: async () => {
        const root = window.document.body.createDiv({ cls: 'claudian-container', attr: { style: 'position: fixed; left: 0; top: 0; width: 320px; z-index: 1000' } });
        const component = new Component(); component.load();
        const markdown = new MarkdownContentRenderer(this.app, component, root, renderSettings);
        const widget = [
          '<div id="wide" style="overflow-x: auto"><div style="width: 640px; height: 40px"></div></div>',
          '<div style="height: 2400px"></div>',
          '<script>',
          'const page = document.scrollingElement, wide = document.getElementById("wide");',
          'function measure() {',
          '  if (page.clientHeight !== 2000) return;',
          '  page.scrollTop = 100; wide.scrollLeft = 80;',
          '  const bars = [page, wide].map(el => getComputedStyle(el).scrollbarWidth);',
          '  throw new Error(`overflow:${bars.join(",")}:${page.scrollTop},${wide.scrollLeft}`);',
          '}',
          'addEventListener("resize", measure); measure();',
          '</script>',
        ].join('\n');
        try {
          await markdown.render(root.createDiv(), `\`\`\`claudian-widget title="Overflow"\n${widget}\n\`\`\``, { widgets: true });
          const notice = root.querySelector('.claudian-widget-error');
          for (let waited = 0; waited < 5000 && notice.hidden; waited += 50) await new Promise(resolve => setTimeout(resolve, 50));
          return notice.hidden ? null : notice.textContent;
        } finally { markdown.dispose(); component.unload(); root.remove(); }
      },
      // A widget whose body starts empty reports height 0, then grows: the frame must still reach its content height.
      widgetLateContent: async () => {
        const root = window.document.body.createDiv({ cls: 'claudian-container', attr: { style: 'position: fixed; left: 0; top: 0; width: 300px; z-index: 1000' } });
        const component = new Component(); component.load();
        const markdown = new MarkdownContentRenderer(this.app, component, root, renderSettings);
        const widget = '<div id="late"></div>\n<script>setTimeout(() => { document.getElementById("late").style.height = "80px"; }, 500)</script>';
        try {
          await markdown.render(root.createDiv(), `\`\`\`claudian-widget title="Late"\n${widget}\n\`\`\``, { widgets: true });
          const frame = root.querySelector('iframe');
          const heights = [];
          for (let waited = 0; waited < 5000 && frame.getBoundingClientRect().height !== 80; waited += 50) {
            const height = frame.getBoundingClientRect().height;
            if (heights.at(-1) !== height) heights.push(height);
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          heights.push(frame.getBoundingClientRect().height);
          return heights;
        } finally { markdown.dispose(); component.unload(); root.remove(); }
      },
      // A widget streamed in pieces: its frame shows the markup so far without running it, then runs the
      // finished body once, in the same frame.
      widgetStreaming: async () => {
        const root = window.document.body.createDiv({ cls: 'claudian-container', attr: { style: 'position: fixed; left: 0; top: 0; width: 300px; z-index: 1000' } });
        const component = new Component(); component.load();
        const markdown = new MarkdownContentRenderer(this.app, component, root, renderSettings);
        const el = root.createDiv();
        const opener = '```claudian-widget title="Streaming"\n';
        // The image's handler calls a function only the finished script defines; it fails while previewing.
        const image = '<img src="x" alt="" style="display: none" onerror="init()">';
        // The built-in row must already lay out both blocks side by side during preview.
        const row = '<div class="w-row"><div style="height: 60px">A</div><div style="height: 60px">B</div></div>';
        const first = `${image}${row}\n<div style="height:`;
        // Each run adds 20 px and counts itself, so a script that ran early or twice shows in both.
        const body = `${image}${row}\n<div style="height: 40px"></div>\n<script>function init() {}\n`
          + 'window.runs = (window.runs ?? 0) + 1; const grown = document.createElement("div"); grown.style.height = "20px"; document.body.append(grown);\n'
          + 'throw new Error(`ran:${window.runs}`)</script>';
        const options = { deferMath: true, deferDiagrams: true, widgets: true };
        const heightReaches = async (frame, value) => {
          for (let waited = 0; waited < 5000 && frame.getBoundingClientRect().height !== value; waited += 50) await new Promise(resolve => setTimeout(resolve, 50));
          const height = frame.getBoundingClientRect().height;
          if (height !== value) throw new Error(`Expected streaming height ${value}, got ${height}`);
          return height;
        };
        try {
          await markdown.renderStreaming(el, opener + '<img', options);
          const frame = root.querySelector('iframe');
          const heights = [frame.getBoundingClientRect().height];
          const cue = root.querySelector('.claudian-widget-generating');
          const header = cue?.getBoundingClientRect();
          const toggle = root.querySelector('.claudian-widget-toggle').getBoundingClientRect();
          const visible = !!header && header.height > 0 && header.width > 0 && header.right <= toggle.left;
          await markdown.renderStreaming(el, opener + first, options);
          heights.push(await heightReaches(frame, 60));
          await markdown.renderStreaming(el, opener + body.slice(0, -4), options);
          heights.push(await heightReaches(frame, 100));
          const notice = root.querySelector('.claudian-widget-error');
          const ranEarly = !notice.hidden;
          await markdown.renderStreaming(el, `${opener}${body}\n\`\`\`\n\nDone`, options);
          await markdown.finishStreaming(el, `${opener}${body}\n\`\`\`\n\nDone.`, { widgets: true });
          for (let waited = 0; waited < 5000 && notice.hidden; waited += 50) await new Promise(resolve => setTimeout(resolve, 50));
          heights.push(await heightReaches(frame, 120));
          return { heights, visible, ranEarly, sameFrame: root.querySelector('iframe') === frame, notice: notice.hidden ? null : notice.textContent };
        } finally { markdown.dispose(); component.unload(); root.remove(); }
      },
      widgetShortcuts: async () => {
        const root = window.document.body.createDiv({ cls: 'claudian-container', attr: { style: 'position: fixed; top: 0; left: 0; width: 320px' } });
        const component = new Component(); component.load();
        const markdown = new MarkdownContentRenderer(this.app, component, root, renderSettings);
        const el = root.createDiv();
        const opener = '```claudian-widget title="Timing" libs="chartjs"\n';
        const closer = '\n```';
        const body = [
          '<div data-kpi="Latency">12 ms</div>',
          // The canvases themselves contribute almost no height. Only the preview wrapper reserves the plot.
          '<div class="w-tabs"><section data-tab="Now"><canvas height="1" data-chart="line" data-labels="A,B" data-values="12,15"></canvas></section>',
          '<section data-tab="Before"><canvas height="1" data-chart="bar" data-labels="C,D" data-values="32,19" data-unit=" ms"></canvas></section></div>',
        ].join('\n');
        const script = [
          '<template data-slot="0"></template>',
          '<div id="pricing"><script type="text/javascript" data-slot="cost">',
          'const slot = document.currentScript.dataset.slot;',
          'widget.slider({label:"Time", value:5}, n => ({label:"Price", value:widget.format(n,"USD")}));',
          'const canvas = document.querySelectorAll("canvas")[1];',
          'document.querySelectorAll("button")[1].click();',
          'function report() {',
          '  const chart = Chart.getChart(canvas);',
          '  if (!chart?.width) return requestAnimationFrame(report);',
          '  const price = document.querySelector("#pricing output.w-hero")?.textContent;',
          '  const expected = (5).toLocaleString(undefined, { style:"currency", currency:"USD", minimumFractionDigits:0 });',
          '  throw new Error(["revealed", chart.width, canvas.ariaLabel, price === expected, slot].join("|"));',
          '}',
          'requestAnimationFrame(report);',
          '</script></div>',
        ].join('\n');
        const waitFor = async read => {
          for (let i = 0; i < 100 && !read(); i++) await new Promise(resolve => setTimeout(resolve, 50));
          return read();
        };
        const error = () => el.querySelector('.claudian-widget-error:not([hidden])')?.textContent;
        try {
          await markdown.renderStreaming(el, opener + body, { widgets: true });
          const frame = el.querySelector('iframe');
          await waitFor(() => frame.getBoundingClientRect().height > 0);
          const preview = frame.getBoundingClientRect().height;
          await markdown.finishStreaming(el, opener + body + script + closer, { widgets: true });
          const result = await waitFor(error);
          await markdown.render(el, opener + '<canvas data-chart="line" data-labels="A,B" data-values="1,"></canvas>' + closer, { widgets: true });
          return { preview, result, malformed: await waitFor(error) };
        } finally { markdown.dispose(); component.unload(); root.remove(); }
      },
      // A Chart.js widget under a translucent theme: the library runs under the widget policy, and cards get an
      // opaque surface even though the primary background is transparent.
      widgetChart: async () => {
        const root = window.document.body.createDiv({ cls: 'claudian-container', attr: { style: 'position: fixed; left: 0; top: 0; width: 400px; z-index: 1000; --background-primary: rgba(0, 0, 0, 0); --background-secondary: rgb(10, 20, 30)' } });
        const component = new Component(); component.load();
        const markdown = new MarkdownContentRenderer(this.app, component, root, renderSettings);
        const widget = [
          '<div class="w-plot"><canvas id="trend" aria-label="Revenue"></canvas>',
          '<script type="application/json">[10000,15000]</script></div>',
          '<div id="bars"><canvas id="counts"></canvas>',
          '<script type="text/csv">A,B</script>',
          '<script type="application/json; charset=UTF-8">[3,5]</script></div>',
          '<div style="position: relative; height: 200px"><canvas id="c"></canvas></div>',
          '<script>',
          "const values = JSON.parse(document.querySelector('.w-plot script').textContent);",
          "const trend = widget.chart('trend', { type: 'line', labels: ['Jan', 'Feb'], values, format: 'USD' });",
          "const [labels, bars] = document.querySelectorAll('#bars script');",
          "const counts = widget.chart('counts', { type: 'bar', labels: labels.textContent.split(','), values: JSON.parse(bars.textContent), format: n => n + '%' });",
          'const axis = () => trend.scales.y.ticks.map(tick => tick.label);',
          'const usd = { style:"currency", currency:"USD", minimumFractionDigits:0, maximumFractionDigits:4 };',
          'const compact = axis().includes((10000).toLocaleString(undefined, {...usd, notation:"compact", maximumFractionDigits:1}));',
          'const precise = [[12000,12002], [0.0001,0.0002], [12000.0001,12000.0002]].every(([a,b]) => {',
          '  trend.data.datasets[0].data = [a,b]; trend.update("none");',
          '  const expected = "Jan " + a.toLocaleString(undefined, usd) + ", Feb " + b.toLocaleString(undefined, usd);',
          '  return axis().length > 1 && new Set(axis()).size === axis().length && trend.canvas.ariaDescription === expected;',
          '});',
          'const summary = { compact, precise, name: trend.canvas.ariaLabel,',
          '  bars: counts.canvas.ariaLabel, baseline: counts.scales.y.min, widths: [trend.width, counts.width] };',
          "const chart = new Chart(document.getElementById('c'), { type: 'bar', data: { labels: ['a', 'b'], datasets: [{ data: [1, 2], backgroundColor: 'rgb(255, 0, 0)' }] }, options: { animation: false, maintainAspectRatio: false } });",
          "const surface = getComputedStyle(document.documentElement).getPropertyValue('--surface').trim();",
          // The middle of the second bar, read from the canvas: drawn bars are opaque in their color.
          "const bar = chart.getDatasetMeta(0).data[1]; const ratio = chart.currentDevicePixelRatio;",
          "const pixel = chart.ctx.getImageData(Math.round(bar.x * ratio), Math.round((bar.y + bar.base) / 2 * ratio), 1, 1).data;",
          'throw new Error(`chart:${surface}:${Array.from(pixel).join(",")}|${JSON.stringify(summary)}`);',
          '</script>',
        ].join('\n');
        try {
          await markdown.render(root.createDiv(), `\`\`\`claudian-widget title="Chart" libs="chartjs"\n${widget}\n\`\`\``, { widgets: true });
          const notice = root.querySelector('.claudian-widget-error');
          for (let waited = 0; waited < 10000 && notice.hidden; waited += 50) await new Promise(resolve => setTimeout(resolve, 50));
          return notice.hidden ? null : notice.textContent;
        } finally { markdown.dispose(); component.unload(); root.remove(); }
      },
      // A finished streamed reply must match the whole attached render of the same text.
      streamingParity: async () => {
        const name = 'smoke-embed.png';
        if (!this.app.vault.getAbstractFileByPath(name)) {
          const bytes = Uint8Array.from(window.atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'), c => c.charCodeAt(0));
          await this.app.vault.createBinary(name, bytes.buffer);
        }
        const cases = {
          blocks: 'Intro **bold** and `code`.\n\n- one\n- two\n\n1. first\n\n   continued\n2. second\n\n```js\nconst a = 1;\n```\n\n> [!note] Title\n> Callout body\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n![[' + name + ']]\n\nTail [[Missing note]] text.\n',
          openFence: 'Before\n\n```ts\nconst open = true;',
          math: 'Area $x^2$.\n\n$$\ny = 1\n$$\n\n\\[\na\n\nb\n\\]\n\nAfter\n',
          references: 'See [docs][d] and note[^1].\n\n[d]: https://example.com\n\n[^1]: Footnote.\n',
          inlineFootnotes: 'First.^[one]\n\nSecond.^[two]\n',
          exposedFence: '<div>\n```\nalpha\n\nbeta\n```\n\nend\n',
          bidi: 'Mixed table:\n\n| name | שם |\n|---|---|\n| left | ימין |\n\nAfter\n',
        };
        const root = window.document.body.createDiv();
        const component = new Component(); component.load();
        const markdown = new MarkdownContentRenderer(this.app, component, root, renderSettings);
        // Waits for every image either render shows to load or fail, rather than for a guessed delay.
        const imagesSettled = (...els) => Promise.all(els.flatMap(el => Array.from(el.querySelectorAll('img'))).map(img => (
          img.complete ? null : new Promise(resolve => {
            img.addEventListener('load', resolve, { once: true });
            img.addEventListener('error', resolve, { once: true });
          })
        )));
        // The resolved direction of each table cell, as a reader sees it.
        const cellDirections = el => Array.from(el.querySelectorAll('th, td'), cell => window.getComputedStyle(cell).direction).join(',');
        const results = {};
        try {
          for (const [key, text] of Object.entries(cases)) {
            for (const deferMath of [true, false]) {
              const streamed = root.createDiv();
              for (let end = 5; end < text.length; end += 5) {
                await markdown.renderStreaming(streamed, text.slice(0, end), { deferMath, deferDiagrams: true });
              }
              await markdown.renderStreaming(streamed, text, { deferMath, deferDiagrams: true });
              await markdown.finishStreaming(streamed, text);
              const whole = root.createDiv();
              await markdown.render(whole, text);
              await imagesSettled(streamed, whole);
              // Blocks rendered detached finish their callouts once inserted; wait for the host to mark that done.
              for (let waited = 0; streamed.querySelector('.node-insert-event') && waited < 5000; waited += 16) {
                await new Promise(resolve => window.requestAnimationFrame(resolve));
              }
              const directions = [cellDirections(streamed), cellDirections(whole)];
              if (directions[0] !== directions[1]) {
                results[`${key}:${deferMath}`] = { streamedDirections: directions[0], wholeDirections: directions[1] };
                continue;
              }
              // Whitespace text between top-level blocks has no layout; block renders do not repeat it.
              const shown = el => Array.from(el.childNodes)
                .filter(node => node.nodeType !== 3 || node.textContent.trim())
                .map(node => node.nodeType === 1 ? node.outerHTML : node.textContent).join('')
                // Footnote ids are random per render.
                .replace(/(fnref|fn)-(\d+)-[0-9a-f]+/g, '$1-$2');
              const [a, b] = [shown(streamed), shown(whole)];
              let at = 0;
              while (at < a.length && a[at] === b[at]) at++;
              results[`${key}:${deferMath}`] = a === b ? 'equal'
                : { streamed: a.slice(Math.max(0, at - 120), at + 240), whole: b.slice(Math.max(0, at - 120), at + 240) };
            }
          }
          return results;
        } finally { markdown.dispose(); component.unload(); root.remove(); }
      },
      // The host typesets formulas into CHTML without their TeX, asynchronously while MathJax loads and before
      // `render` returns afterwards; copying must still yield each formula's source, without unselectable chrome.
      mathCopy: async () => {
        const root = window.document.body.createDiv({ cls: 'claudian-messages' });
        root.createDiv({ cls: 'claudian-message claudian-message-user' })
          .createDiv({ cls: 'claudian-message-content', text: 'Question?' });
        const message = root.createDiv({ cls: 'claudian-message claudian-message-assistant' });
        message.createDiv({ cls: 'claudian-message-timestamp', text: '12:00' });
        const first = message.createDiv({ cls: 'claudian-message-content' });
        message.createDiv({ cls: 'claudian-tool-call' }).createDiv({ cls: 'claudian-tool-header', text: 'Read notes.md' });
        const el = message.createDiv({ cls: 'claudian-message-content' });
        const component = new Component(); component.load();
        const markdown = new MarkdownContentRenderer(this.app, component, root, renderSettings);
        const removeCopy = registerMathCopyHandler(root);
        const selection = window.getSelection();
        const copy = (start, end) => {
          const range = window.document.createRange();
          range.setStart(...start); range.setEnd(...end);
          selection.removeAllRanges(); selection.addRange(range);
          const data = new window.DataTransfer();
          el.dispatchEvent(new window.ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }));
          return data.getData('text/plain');
        };
        try {
          await markdown.render(first, 'First $a$.');
          await markdown.render(el, 'Area $x^2 < \\alpha$ here.\n\n```js\nconst a = 1;\n```\n\n$$\na % first term\n+ b\n$$\n\nAfter');
          const inline = el.querySelector('.math');
          const after = Array.from(el.querySelectorAll('p')).at(-1).firstChild;
          return {
            typeset: root.querySelectorAll('.math.is-loaded mjx-container').length,
            transcript: copy([root, 0], [root, root.childNodes.length]),
            partial: copy([el.querySelector('p').firstChild, 0], [inline.querySelector('mjx-math'), 0]),
            plain: copy([after, 0], [after, 5]),
          };
        } finally { selection.removeAllRanges(); removeCopy(); markdown.dispose(); component.unload(); root.remove(); }
      },
      lifecycle: async () => {
        const component = new Component();
        // The host can finish loading independently of the child.
        let release; let settled = false;
        component.addChild(new Component()).onload = () => new Promise(resolve => { release = resolve; });
        const completion = component.load();
        Promise.resolve(completion).then(() => { settled = true; });
        await new Promise(resolve => setTimeout(resolve, 0));
        const result = { componentChildStarted: typeof release === 'function', componentReturnsPromise: !!completion?.then, componentWaitsForChild: !settled };
        release(); await completion; component.unload();
        const leaf = this.app.workspace.getLeaf('tab');
        class SmokeView extends ItemView { getViewType() { return 'claudian-smoke-view'; } getDisplayText() { return 'Smoke view'; } }
        const view = new SmokeView(leaf);
        let releaseView; let unloaded = false;
        const child = view.addChild(new Component());
        child.onload = () => new Promise(resolve => { releaseView = resolve; });
        child.onunload = () => { unloaded = true; };
        result.itemViewReturnsUndefined = view.load() === undefined;
        result.itemViewStartsChild = typeof releaseView === 'function';
        releaseView(); await new Promise(resolve => setTimeout(resolve, 0));
        view.unload(); result.itemViewUnloadsChild = unloaded; leaf.detach();
        return result;
      },
    };
  }
  onunload() {
    for (const controller of this.aborters) controller.abort();
    delete window.__claudianSmokeProbe;
  }
}
